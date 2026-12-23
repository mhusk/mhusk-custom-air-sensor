import { randomBytes } from "node:crypto";

import {
  Timestamp,
  type DocumentData,
  type DocumentReference,
  type DocumentSnapshot,
  type Firestore,
  type Query,
  type QuerySnapshot,
  type Transaction,
} from "firebase-admin/firestore";

import {
  DEVICE_CONFIGS_COLLECTION,
  DEVICES_COLLECTION,
  EXPERIMENTS_COLLECTION,
  EXPERIMENT_DETECTOR_STATE_COLLECTION,
  HOUSE_PLAYBOOK_COLLECTION,
  HOUSE_PLAYBOOK_SUMMARY_DOC_ID,
  MAX_HISTORY_LIMIT,
  getDb,
  getReadingsHistory,
  parseTimestampToDateOrNull,
  roundTo,
  type AirQualityReading,
} from "./firestore.js";
import { asNumber, asString } from "./firestore/db.js";
import {
  computeDewPointF,
  computeVentilationEnergyTax,
  getLatestOutdoorReading,
  getOutdoorReadingsHistory,
  type EnergyTaxTier,
  type OutdoorReading,
} from "./outdoor.js";

export const PRE_BASELINE_WINDOW_MINUTES = 15;
export const POST_SETTLE_WINDOW_MINUTES = 20;
export const DEFAULT_LIST_EXPERIMENTS_LIMIT = 50;
export const MAX_LIST_EXPERIMENTS_LIMIT = 200;
export const MAX_PLAYBOOK_EXPERIMENTS_LIMIT = 500;
export const MAX_PENDING_EVALUATION_SCAN_LIMIT = 100;
export const MAX_FINALIZE_PER_INVOCATION = 25;
export const PENDING_EVALUATIONS_INDEX_DOC_ID = "pending_evaluations";

const NEARBY_OUTDOOR_MAX_DELTA_MS = 90 * 60_000;
const RECENT_START_TOLERANCE_MS = 60 * 60_000;
const AUTO_DETECT_OVERLAP_QUERY_LIMIT = 20;
const AUTO_DETECT_OVERLAP_LOOKBACK_MS = 48 * 60 * 60_000;

export const EXPERIMENT_ACTION_TYPES = [
  "crack_window",
  "cross_ventilate",
  "open_door",
  "hepa_purifier",
  "range_hood",
  "hvac_fan",
  "cooking",
  "custom",
] as const;

export type ExperimentActionType = (typeof EXPERIMENT_ACTION_TYPES)[number];

export const EXPERIMENT_STATUSES = [
  "active",
  "pending_evaluation",
  "evaluated",
  "unlabeled",
  "dismissed",
] as const;

export type ExperimentStatus = (typeof EXPERIMENT_STATUSES)[number];

export const EXPERIMENT_SOURCES = [
  "dashboard",
  "mcp",
  "auto_detected",
] as const;

export type ExperimentSource = (typeof EXPERIMENT_SOURCES)[number];

export type PlaybookConfidence = "low" | "medium" | "high";

export type PlaybookPrimaryGoal = "lower_co2" | "lower_pm2_5" | "balanced";

export interface ExperimentOutdoorSnapshot {
  timestamp: string;
  temperature_f: number;
  humidity_percent: number;
  dew_point_f: number;
  pm2_5_ug_m3: number | null;
  us_aqi: number | null;
  weather_description: string;
}

export interface ExperimentMetricSnapshot {
  sample_count: number;
  co2_ppm: number;
  pm2_5_ug_m3: number | null;
  temperature_f: number;
  humidity_percent: number;
}

export interface CrossRoomExperimentDelta {
  device_id: string;
  location: string;
  baseline_sample_count: number;
  post_sample_count: number;
  co2_delta_ppm: number;
  pm2_5_delta_ug_m3: number | null;
  temp_delta_f: number;
  humidity_delta_percent: number;
}

export interface ExperimentEvaluation {
  baseline: ExperimentMetricSnapshot;
  post_settle: ExperimentMetricSnapshot;
  co2_delta_ppm: number;
  co2_rate_ppm_per_min: number | null;
  pm2_5_delta_ug_m3: number | null;
  temp_delta_f: number;
  humidity_delta_percent: number;
  cross_room_deltas: CrossRoomExperimentDelta[];
  evaluated_at: string;
  insufficient_data?: boolean;
  note?: string;
}

export interface ExperimentRecord {
  id: string;
  action_type: ExperimentActionType;
  custom_label: string | null;
  device_id: string;
  location: string;
  started_at: string;
  ended_at: string | null;
  duration_minutes: number | null;
  notes: string | null;
  status: ExperimentStatus;
  source: ExperimentSource;
  outdoor_snapshot: ExperimentOutdoorSnapshot | null;
  energy_tax_tier: EnergyTaxTier | null;
  evaluation: ExperimentEvaluation | null;
  created_at: string;
  created_by: string;
  updated_at: string;
}

export interface PlaybookEntry {
  key: string;
  location: string;
  action_type: ExperimentActionType;
  energy_tax_tier: EnergyTaxTier | "unknown";
  sample_count: number;
  co2_delta_ppm: number;
  co2_delta_mean_ppm: number;
  co2_rate_ppm_per_min: number | null;
  pm2_5_delta_ug_m3: number | null;
  temp_delta_f: number;
  humidity_delta_percent: number;
  avg_duration_minutes: number | null;
  confidence: PlaybookConfidence;
  last_observed_at: string;
}

export interface HousePlaybookSummary {
  updated_at: string;
  evaluated_experiment_count: number;
  entries: PlaybookEntry[];
}

export interface PlaybookRecommendation {
  entry: PlaybookEntry;
  match_quality: "exact_tier" | "same_location" | "other_location";
  score: number;
  rationale: string;
}

export interface CreateExperimentInput {
  action_type: ExperimentActionType;
  custom_label?: string | null;
  device_id: string;
  location?: string | null;
  started_at?: string;
  ended_at?: string | null;
  duration_minutes?: number | null;
  notes?: string | null;
  status?: Extract<ExperimentStatus, "active" | "pending_evaluation" | "unlabeled">;
  source?: ExperimentSource;
  outdoor_snapshot?: ExperimentOutdoorSnapshot | null;
  energy_tax_tier?: EnergyTaxTier | null;
  created_by?: string;
  evaluate_if_ready?: boolean;
  now?: Date;
}

export interface UpdateExperimentInput {
  action_type?: ExperimentActionType;
  custom_label?: string | null;
  notes?: string | null;
  started_at?: string;
  ended_at?: string | null;
  duration_minutes?: number | null;
  status?: ExperimentStatus;
  evaluate_if_ready?: boolean;
  now?: Date;
}

export interface ListExperimentsOptions {
  status?: ExperimentStatus | ExperimentStatus[];
  device_id?: string;
  location?: string;
  action_type?: ExperimentActionType;
  limit?: number;
}

export interface EvaluateExperimentOptions {
  db?: Firestore;
  now?: Date;
  force?: boolean;
  rebuildPlaybook?: boolean;
}

export interface RankPlaybookContext {
  location?: string;
  energy_tax_tier?: EnergyTaxTier | null;
  primary_goal?: PlaybookPrimaryGoal;
}

const VALID_ACTION_TYPE_SET = new Set<string>(EXPERIMENT_ACTION_TYPES);
const VALID_STATUS_SET = new Set<string>(EXPERIMENT_STATUSES);
const VALID_SOURCE_SET = new Set<string>(EXPERIMENT_SOURCES);
const VALID_ENERGY_TIERS = new Set<string>(["free", "low", "moderate", "high"]);

const EMPTY_METRIC_SNAPSHOT: ExperimentMetricSnapshot = {
  sample_count: 0,
  co2_ppm: 0,
  pm2_5_ug_m3: null,
  temperature_f: 0,
  humidity_percent: 0,
};

function parseValidDate(value: string, fieldName: string): Date {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid ISO-8601 timestamp for '${fieldName}': ${value}`);
  }
  return parsed;
}

function normalizeOptionalString(value: string | null | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function computeDurationMinutesBetween(startedAt: Date, endedAt: Date): number {
  const diffMs = endedAt.getTime() - startedAt.getTime();
  if (diffMs < 0) {
    throw new Error("'ended_at' must be greater than or equal to 'started_at'.");
  }
  return roundTo(diffMs / 60_000, 1);
}

function toFiniteNumberOrNull(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return null;
}

export function generateExperimentId(startedAt: Date): string {
  return `exp_${startedAt.getTime()}_${randomBytes(4).toString("hex")}`;
}

export function computeMedian(values: number[]): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid];
  }
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

function subtractNullable(
  post: number | null,
  pre: number | null,
  decimals: number
): number | null {
  if (post === null || pre === null) {
    return null;
  }
  return roundTo(post - pre, decimals);
}

export function computeMean(values: number[]): number {
  if (values.length === 0) {
    return 0;
  }
  const sum = values.reduce((acc, value) => acc + value, 0);
  return sum / values.length;
}

export function computeMetricSnapshot(
  readings: AirQualityReading[]
): ExperimentMetricSnapshot | null {
  if (readings.length === 0) {
    return null;
  }

  const co2Values = readings.map((r) => r.co2_ppm);
  const pm25Values = readings
    .map((r) => r.pm2_5_ug_m3)
    .filter((value): value is number => value !== null);
  const tempValues = readings.map((r) => r.temperature_f);
  const rhValues = readings.map((r) => r.humidity_percent);

  return {
    sample_count: readings.length,
    co2_ppm: roundTo(computeMean(co2Values), 1),
    pm2_5_ug_m3: pm25Values.length > 0 ? roundTo(computeMean(pm25Values), 1) : null,
    temperature_f: roundTo(computeMean(tempValues), 2),
    humidity_percent: roundTo(computeMean(rhValues), 1),
  };
}

export function buildOutdoorSnapshot(
  reading: OutdoorReading
): ExperimentOutdoorSnapshot {
  return {
    timestamp: reading.timestamp,
    temperature_f: roundTo(reading.temperature_f, 1),
    humidity_percent: roundTo(reading.humidity_percent, 1),
    dew_point_f: computeDewPointF(reading.temperature_f, reading.humidity_percent),
    pm2_5_ug_m3: reading.pm2_5_ug_m3 !== null ? roundTo(reading.pm2_5_ug_m3, 1) : null,
    us_aqi: reading.us_aqi !== null ? Math.round(reading.us_aqi) : null,
    weather_description: reading.weather_description,
  };
}

function confidenceForSampleCount(sampleCount: number): PlaybookConfidence {
  if (sampleCount >= 6) return "high";
  if (sampleCount >= 3) return "medium";
  return "low";
}

function isEvaluableForPlaybook(exp: ExperimentRecord): boolean {
  return (
    exp.status === "evaluated" &&
    exp.evaluation !== null &&
    !exp.evaluation.insufficient_data &&
    exp.evaluation.baseline.sample_count > 0 &&
    exp.evaluation.post_settle.sample_count > 0
  );
}

export function computePlaybookFromExperiments(
  experiments: ExperimentRecord[],
  now: Date = new Date()
): HousePlaybookSummary {
  const valid = experiments.filter(isEvaluableForPlaybook);
  const grouped = new Map<string, ExperimentRecord[]>();

  for (const exp of valid) {
    const tierKey = exp.energy_tax_tier ?? "unknown";
    const key = `${exp.location}|${exp.action_type}|${tierKey}`;
    const bucket = grouped.get(key);
    if (bucket) {
      bucket.push(exp);
    } else {
      grouped.set(key, [exp]);
    }
  }

  const entries: PlaybookEntry[] = [];
  for (const [key, items] of grouped.entries()) {
    const first = items[0];
    const co2Deltas = items.map((e) => e.evaluation!.co2_delta_ppm);
    const co2Rates = items
      .map((e) => e.evaluation!.co2_rate_ppm_per_min)
      .filter((v): v is number => v !== null && Number.isFinite(v));
    const pm25Deltas = items
      .map((e) => e.evaluation!.pm2_5_delta_ug_m3)
      .filter((value): value is number => value !== null && Number.isFinite(value));
    const tempDeltas = items.map((e) => e.evaluation!.temp_delta_f);
    const rhDeltas = items.map((e) => e.evaluation!.humidity_delta_percent);
    const durations = items
      .map((e) => e.duration_minutes)
      .filter((v): v is number => v !== null && Number.isFinite(v));

    let lastObservedAt = first.ended_at ?? first.started_at;
    for (const item of items) {
      const candidate = item.ended_at ?? item.started_at;
      if (candidate > lastObservedAt) {
        lastObservedAt = candidate;
      }
    }

    entries.push({
      key,
      location: first.location,
      action_type: first.action_type,
      energy_tax_tier: first.energy_tax_tier ?? "unknown",
      sample_count: items.length,
      co2_delta_ppm: roundTo(computeMedian(co2Deltas), 1),
      co2_delta_mean_ppm: roundTo(computeMean(co2Deltas), 1),
      co2_rate_ppm_per_min: co2Rates.length > 0 ? roundTo(computeMedian(co2Rates), 2) : null,
      pm2_5_delta_ug_m3:
        pm25Deltas.length > 0 ? roundTo(computeMedian(pm25Deltas), 1) : null,
      temp_delta_f: roundTo(computeMedian(tempDeltas), 2),
      humidity_delta_percent: roundTo(computeMedian(rhDeltas), 1),
      avg_duration_minutes:
        durations.length > 0 ? roundTo(computeMean(durations), 1) : null,
      confidence: confidenceForSampleCount(items.length),
      last_observed_at: lastObservedAt,
    });
  }

  entries.sort((a, b) => {
    const locCmp = a.location.localeCompare(b.location);
    if (locCmp !== 0) return locCmp;
    const actionCmp = a.action_type.localeCompare(b.action_type);
    if (actionCmp !== 0) return actionCmp;
    return a.energy_tax_tier.localeCompare(b.energy_tax_tier);
  });

  return {
    updated_at: now.toISOString(),
    evaluated_experiment_count: valid.length,
    entries,
  };
}

function formatActionLabel(actionType: ExperimentActionType): string {
  return actionType.replace(/_/g, " ");
}

function formatSigned(value: number, unit: string, decimals = 1): string {
  const fixed = value.toFixed(decimals);
  return `${value > 0 ? "+" : ""}${fixed} ${unit}`;
}

function effectivenessScoreForGoal(
  entry: PlaybookEntry,
  goal: PlaybookPrimaryGoal
): number {
  if (goal === "lower_pm2_5") {
    // Larger negative PM2.5 delta yields higher score. Unmeasured PM adds no score.
    return entry.pm2_5_delta_ug_m3 === null ? 0 : -entry.pm2_5_delta_ug_m3;
  }
  if (goal === "balanced") {
    // Normalize CO2 (~300 ppm) and PM2.5 (~10 ug/m3) drops on comparable scales.
    const pmTerm =
      entry.pm2_5_delta_ug_m3 === null ? 0 : -entry.pm2_5_delta_ug_m3 / 10;
    return -entry.co2_delta_ppm / 300 + pmTerm;
  }
  // Default: "lower_co2"
  return -entry.co2_delta_ppm;
}

export function rankPlaybookRecommendations(
  playbook: HousePlaybookSummary,
  context: RankPlaybookContext = {}
): PlaybookRecommendation[] {
  const goal: PlaybookPrimaryGoal = context.primary_goal ?? "lower_co2";
  const targetLocation = context.location?.trim() || undefined;
  const targetTier = context.energy_tax_tier ?? undefined;

  const ranked = playbook.entries.map((entry): PlaybookRecommendation => {
    const sameLocation = !targetLocation || entry.location === targetLocation;
    const sameTier =
      sameLocation &&
      (!targetTier || entry.energy_tax_tier === targetTier);

    const matchQuality: PlaybookRecommendation["match_quality"] = sameTier
      ? "exact_tier"
      : sameLocation
        ? "same_location"
        : "other_location";

    const effectiveness = effectivenessScoreForGoal(entry, goal);
    const confidenceBonus =
      entry.confidence === "high" ? 0.2 : entry.confidence === "medium" ? 0.1 : 0;
    const matchTierWeight =
      matchQuality === "exact_tier"
        ? 2_000_000
        : matchQuality === "same_location"
          ? 1_000_000
          : 0;

    // Combine match tier weight + effectiveness (scaled) + confidence/sample tie-breakers.
    const score = roundTo(
      matchTierWeight + effectiveness * 100 + confidenceBonus + Math.min(entry.sample_count, 50) * 0.01,
      2
    );

    const durationPart =
      entry.avg_duration_minutes !== null
        ? ` (~${entry.avg_duration_minutes}m avg)`
        : "";
    const tierPart =
      entry.energy_tax_tier !== "unknown"
        ? ` under ${entry.energy_tax_tier} energy tax`
        : "";
    const rationale =
      `${formatActionLabel(entry.action_type)} in ${entry.location}${tierPart}${durationPart}: ` +
      `median ${formatSigned(entry.co2_delta_ppm, "ppm CO₂", 0)}, ` +
      `${
        entry.pm2_5_delta_ug_m3 === null
          ? "PM2.5 not measured"
          : formatSigned(entry.pm2_5_delta_ug_m3, "µg/m³ PM2.5", 1)
      }, ` +
      `${formatSigned(entry.temp_delta_f, "°F", 1)}, ` +
      `${formatSigned(entry.humidity_delta_percent, "% RH", 1)} ` +
      `(n=${entry.sample_count}, ${entry.confidence} confidence).`;

    return {
      entry,
      match_quality: matchQuality,
      score,
      rationale,
    };
  });

  ranked.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return b.entry.sample_count - a.entry.sample_count;
  });

  return ranked;
}

function mapOutdoorSnapshot(raw: unknown): ExperimentOutdoorSnapshot | null {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const tempF = toFiniteNumberOrNull(obj.temperature_f);
  const rh = toFiniteNumberOrNull(obj.humidity_percent);
  const dpF = toFiniteNumberOrNull(obj.dew_point_f);
  const tsDate = parseTimestampToDateOrNull(obj.timestamp);
  if (tempF === null || rh === null || !tsDate) {
    return null;
  }
  return {
    timestamp: tsDate.toISOString(),
    temperature_f: tempF,
    humidity_percent: rh,
    dew_point_f: dpF ?? computeDewPointF(tempF, rh),
    pm2_5_ug_m3: toFiniteNumberOrNull(obj.pm2_5_ug_m3),
    us_aqi: toFiniteNumberOrNull(obj.us_aqi),
    weather_description: asString(obj.weather_description, "Unknown"),
  };
}

function mapMetricSnapshot(raw: unknown): ExperimentMetricSnapshot {
  if (!raw || typeof raw !== "object") {
    return { ...EMPTY_METRIC_SNAPSHOT };
  }
  const obj = raw as Record<string, unknown>;
  return {
    sample_count: Math.max(0, Math.round(asNumber(obj.sample_count, 0))),
    co2_ppm: asNumber(obj.co2_ppm, 0),
    pm2_5_ug_m3: toFiniteNumberOrNull(obj.pm2_5_ug_m3),
    temperature_f: asNumber(obj.temperature_f, 0),
    humidity_percent: asNumber(obj.humidity_percent, 0),
  };
}

function mapEvaluation(raw: unknown): ExperimentEvaluation | null {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const evaluatedAtDate = parseTimestampToDateOrNull(obj.evaluated_at);
  if (!evaluatedAtDate) {
    return null;
  }

  const rawCross = Array.isArray(obj.cross_room_deltas) ? obj.cross_room_deltas : [];
  const crossRoomDeltas: CrossRoomExperimentDelta[] = [];
  for (const item of rawCross) {
    if (!item || typeof item !== "object") continue;
    const c = item as Record<string, unknown>;
    crossRoomDeltas.push({
      device_id: asString(c.device_id),
      location: asString(c.location),
      baseline_sample_count: Math.max(0, Math.round(asNumber(c.baseline_sample_count, 0))),
      post_sample_count: Math.max(0, Math.round(asNumber(c.post_sample_count, 0))),
      co2_delta_ppm: asNumber(c.co2_delta_ppm, 0),
      pm2_5_delta_ug_m3: toFiniteNumberOrNull(c.pm2_5_delta_ug_m3),
      temp_delta_f: asNumber(c.temp_delta_f, 0),
      humidity_delta_percent: asNumber(c.humidity_delta_percent, 0),
    });
  }

  const insufficientData = obj.insufficient_data === true;
  const note = typeof obj.note === "string" && obj.note.trim().length > 0 ? obj.note.trim() : undefined;

  return {
    baseline: mapMetricSnapshot(obj.baseline),
    post_settle: mapMetricSnapshot(obj.post_settle),
    co2_delta_ppm: asNumber(obj.co2_delta_ppm, 0),
    co2_rate_ppm_per_min: toFiniteNumberOrNull(obj.co2_rate_ppm_per_min),
    pm2_5_delta_ug_m3: toFiniteNumberOrNull(obj.pm2_5_delta_ug_m3),
    temp_delta_f: asNumber(obj.temp_delta_f, 0),
    humidity_delta_percent: asNumber(obj.humidity_delta_percent, 0),
    cross_room_deltas: crossRoomDeltas,
    evaluated_at: evaluatedAtDate.toISOString(),
    ...(insufficientData ? { insufficient_data: true } : {}),
    ...(note ? { note } : {}),
  };
}

function mapExperimentDoc(docId: string, data: DocumentData): ExperimentRecord {
  const startedAt = parseTimestampToDateOrNull(data.started_at) ?? new Date(0);
  const endedAt = parseTimestampToDateOrNull(data.ended_at);
  const createdAt = parseTimestampToDateOrNull(data.created_at) ?? startedAt;
  const updatedAt = parseTimestampToDateOrNull(data.updated_at) ?? createdAt;

  const rawAction = asString(data.action_type, "custom");
  const actionType: ExperimentActionType = VALID_ACTION_TYPE_SET.has(rawAction)
    ? (rawAction as ExperimentActionType)
    : "custom";

  const rawStatus = asString(data.status, "active");
  const status: ExperimentStatus = VALID_STATUS_SET.has(rawStatus)
    ? (rawStatus as ExperimentStatus)
    : "active";

  const rawSource = asString(data.source, "dashboard");
  const source: ExperimentSource = VALID_SOURCE_SET.has(rawSource)
    ? (rawSource as ExperimentSource)
    : "dashboard";

  const rawTier = typeof data.energy_tax_tier === "string" ? data.energy_tax_tier : "";
  const energyTaxTier: EnergyTaxTier | null = VALID_ENERGY_TIERS.has(rawTier)
    ? (rawTier as EnergyTaxTier)
    : null;

  return {
    id: asString(data.id, docId),
    action_type: actionType,
    custom_label: normalizeOptionalString(
      typeof data.custom_label === "string" ? data.custom_label : null
    ),
    device_id: asString(data.device_id),
    location: asString(data.location, "unknown"),
    started_at: startedAt.toISOString(),
    ended_at: endedAt ? endedAt.toISOString() : null,
    duration_minutes: toFiniteNumberOrNull(data.duration_minutes),
    notes: normalizeOptionalString(typeof data.notes === "string" ? data.notes : null),
    status,
    source,
    outdoor_snapshot: mapOutdoorSnapshot(data.outdoor_snapshot),
    energy_tax_tier: energyTaxTier,
    evaluation: mapEvaluation(data.evaluation),
    created_at: createdAt.toISOString(),
    created_by: asString(data.created_by, "unknown"),
    updated_at: updatedAt.toISOString(),
  };
}

interface TransactionLike {
  get<T = DocumentData>(docRef: DocumentReference<T>): Promise<DocumentSnapshot<T>>;
  get<T = DocumentData>(query: Query<T>): Promise<QuerySnapshot<T>>;
  set<T = DocumentData>(
    docRef: DocumentReference<T>,
    data: T,
    options?: { merge?: boolean }
  ): unknown;
}

async function runFirestoreTransaction<T>(
  db: Firestore,
  updateFn: (tx: TransactionLike) => Promise<T>
): Promise<T> {
  if (typeof (db as { runTransaction?: unknown }).runTransaction === "function") {
    return db.runTransaction(async (tx: Transaction) =>
      updateFn(tx as unknown as TransactionLike)
    );
  }

  // Fallback for minimal test mocks that omit runTransaction: execute reads and
  // buffer writes until the callback resolves to preserve read-before-write order.
  const bufferedWrites: Array<() => Promise<unknown>> = [];
  const fallbackTx: TransactionLike = {
    get: (target: DocumentReference | Query) =>
      (target as { get: () => Promise<unknown> }).get() as Promise<never>,
    set: (docRef, data, options) => {
      bufferedWrites.push(() =>
        options ? docRef.set(data, options) : docRef.set(data)
      );
      return fallbackTx;
    },
  };
  const result = await updateFn(fallbackTx);
  for (const writeOp of bufferedWrites) {
    await writeOp();
  }
  return result;
}

interface ParsedPendingEvaluationsIndex {
  bootstrapped: boolean;
  pending: Record<string, number>;
  pending_count: number;
  earliest_due_at_ms: number | null;
}

function getPendingEvaluationsIndexRef(db: Firestore): DocumentReference<DocumentData> {
  return db
    .collection(HOUSE_PLAYBOOK_COLLECTION)
    .doc(PENDING_EVALUATIONS_INDEX_DOC_ID);
}

function computePendingDueAtMs(endedAtIso: string | null): number | null {
  if (!endedAtIso) {
    return null;
  }
  const endedMs = Date.parse(endedAtIso);
  if (!Number.isFinite(endedMs)) {
    return null;
  }
  return endedMs + POST_SETTLE_WINDOW_MINUTES * 60_000;
}

function parsePendingEvaluationsIndex(
  data: DocumentData | undefined
): ParsedPendingEvaluationsIndex {
  if (!data || typeof data !== "object") {
    return {
      bootstrapped: false,
      pending: {},
      pending_count: 0,
      earliest_due_at_ms: null,
    };
  }

  const pending: Record<string, number> = {};
  let earliest: number | null = null;
  const rawPending = data.pending;
  if (rawPending && typeof rawPending === "object" && !Array.isArray(rawPending)) {
    for (const [expId, rawDue] of Object.entries(rawPending as Record<string, unknown>)) {
      const dueMs = toFiniteNumberOrNull(rawDue);
      if (expId && dueMs !== null) {
        pending[expId] = dueMs;
        if (earliest === null || dueMs < earliest) {
          earliest = dueMs;
        }
      }
    }
  }

  return {
    bootstrapped: data.bootstrapped === true,
    pending,
    pending_count: Object.keys(pending).length,
    earliest_due_at_ms: earliest,
  };
}

function serializePendingEvaluationsIndex(
  pending: Record<string, number>,
  bootstrapped: boolean,
  now: Date
): Record<string, unknown> {
  const entries = Object.values(pending);
  let earliest: number | null = null;
  for (const dueMs of entries) {
    if (earliest === null || dueMs < earliest) {
      earliest = dueMs;
    }
  }

  return {
    version: 1,
    bootstrapped,
    pending,
    pending_count: entries.length,
    earliest_due_at_ms: earliest,
    updated_at: Timestamp.fromDate(now),
  };
}

async function getDocumentsByRefs(
  db: Firestore,
  refs: Array<DocumentReference<DocumentData>>
): Promise<Array<DocumentSnapshot<DocumentData>>> {
  if (refs.length === 0) {
    return [];
  }
  if (typeof (db as { getAll?: unknown }).getAll === "function") {
    return db.getAll(...refs);
  }
  return Promise.all(refs.map((ref) => ref.get()));
}

function serializeDetectorState(state: DetectorDeviceState): Record<string, unknown> {
  return {
    device_id: state.device_id,
    last_timestamp: Timestamp.fromDate(new Date(state.last_timestamp)),
    last_co2_ppm: state.last_co2_ppm,
    last_pm2_5_ug_m3: state.last_pm2_5_ug_m3,
    last_detected_at: state.last_detected_at
      ? Timestamp.fromDate(new Date(state.last_detected_at))
      : null,
  };
}

function serializeExperimentDoc(record: ExperimentRecord): Record<string, unknown> {
  return {
    id: record.id,
    action_type: record.action_type,
    custom_label: record.custom_label,
    device_id: record.device_id,
    location: record.location,
    started_at: Timestamp.fromDate(new Date(record.started_at)),
    ended_at: record.ended_at ? Timestamp.fromDate(new Date(record.ended_at)) : null,
    duration_minutes: record.duration_minutes,
    notes: record.notes,
    status: record.status,
    source: record.source,
    outdoor_snapshot: record.outdoor_snapshot,
    energy_tax_tier: record.energy_tax_tier,
    evaluation: record.evaluation,
    created_at: Timestamp.fromDate(new Date(record.created_at)),
    created_by: record.created_by,
    updated_at: Timestamp.fromDate(new Date(record.updated_at)),
  };
}

async function resolveDeviceContext(
  deviceId: string,
  db: Firestore
): Promise<{
  location: string | null;
  latestReading: { temperature_f: number; humidity_percent: number } | null;
}> {
  let location: string | null = null;
  let latestReading: { temperature_f: number; humidity_percent: number } | null = null;

  try {
    const deviceSnap = await db.collection(DEVICES_COLLECTION).doc(deviceId).get();
    if (deviceSnap.exists && deviceSnap.data()) {
      const data = deviceSnap.data()!;
      location = normalizeOptionalString(typeof data.location === "string" ? data.location : null);
      const latest = data.latest_reading;
      if (latest && typeof latest === "object") {
        const l = latest as Record<string, unknown>;
        const tempF = toFiniteNumberOrNull(l.temperature_f);
        const rh = toFiniteNumberOrNull(l.humidity_percent);
        if (tempF !== null && rh !== null) {
          latestReading = { temperature_f: tempF, humidity_percent: rh };
        }
      }
    }
  } catch {
    // Non-fatal fallback
  }

  if (!location) {
    try {
      const configSnap = await db.collection(DEVICE_CONFIGS_COLLECTION).doc(deviceId).get();
      if (configSnap.exists && configSnap.data()) {
        const data = configSnap.data()!;
        location = normalizeOptionalString(typeof data.location === "string" ? data.location : null);
      }
    } catch {
      // Non-fatal fallback
    }
  }

  return { location, latestReading };
}

async function findNearestOutdoorReading(
  targetTime: Date,
  now: Date,
  db: Firestore
): Promise<OutdoorReading | null> {
  const targetMs = targetTime.getTime();
  const isNearNow = Math.abs(now.getTime() - targetMs) <= RECENT_START_TOLERANCE_MS;

  if (isNearNow) {
    try {
      const latest = await getLatestOutdoorReading(db, now);
      if (latest) {
        const readingMs = Date.parse(latest.reading.timestamp);
        if (Math.abs(readingMs - targetMs) <= NEARBY_OUTDOOR_MAX_DELTA_MS) {
          return latest.reading;
        }
      }
    } catch {
      // Fall through to historical lookup
    }
  }

  try {
    const windowEnd = new Date(targetMs + RECENT_START_TOLERANCE_MS);
    const history = await getOutdoorReadingsHistory(2, 50, db, windowEnd);
    let best: OutdoorReading | null = null;
    let bestDeltaMs = Number.POSITIVE_INFINITY;
    for (const candidate of history) {
      const deltaMs = Math.abs(Date.parse(candidate.timestamp) - targetMs);
      if (deltaMs <= NEARBY_OUTDOOR_MAX_DELTA_MS && deltaMs < bestDeltaMs) {
        best = candidate;
        bestDeltaMs = deltaMs;
      }
    }
    if (best) {
      return best;
    }
  } catch {
    // Non-fatal
  }

  if (isNearNow) {
    try {
      const latest = await getLatestOutdoorReading(db, now);
      return latest?.reading ?? null;
    } catch {
      return null;
    }
  }

  return null;
}

export async function getExperiment(
  id: string,
  db: Firestore = getDb()
): Promise<ExperimentRecord | null> {
  const trimmedId = id.trim();
  if (!trimmedId) {
    return null;
  }
  const snap = await db.collection(EXPERIMENTS_COLLECTION).doc(trimmedId).get();
  if (!snap.exists || !snap.data()) {
    return null;
  }
  return mapExperimentDoc(snap.id, snap.data()!);
}

export async function listExperiments(
  options: ListExperimentsOptions = {},
  db: Firestore = getDb()
): Promise<ExperimentRecord[]> {
  const requestedLimit = options.limit ?? DEFAULT_LIST_EXPERIMENTS_LIMIT;
  const limit = Math.min(Math.max(Math.floor(requestedLimit), 1), MAX_LIST_EXPERIMENTS_LIMIT);
  const hasFilter = Boolean(
    options.status || options.device_id || options.location || options.action_type
  );
  const scanLimit = hasFilter ? Math.min(Math.max(limit * 4, 25), 400) : limit;

  const snap = await db
    .collection(EXPERIMENTS_COLLECTION)
    .orderBy("started_at", "desc")
    .limit(scanLimit)
    .get();

  const statusSet = options.status
    ? new Set(Array.isArray(options.status) ? options.status : [options.status])
    : null;

  const results: ExperimentRecord[] = [];
  for (const doc of snap.docs) {
    const mapped = mapExperimentDoc(doc.id, doc.data());
    if (statusSet && !statusSet.has(mapped.status)) continue;
    if (options.device_id && mapped.device_id !== options.device_id) continue;
    if (options.location && mapped.location !== options.location) continue;
    if (options.action_type && mapped.action_type !== options.action_type) continue;
    results.push(mapped);
    if (results.length >= limit) {
      break;
    }
  }

  return results;
}

export async function createExperiment(
  input: CreateExperimentInput,
  db: Firestore = getDb()
): Promise<ExperimentRecord> {
  const deviceId = input.device_id.trim();
  if (!deviceId) {
    throw new Error("'device_id' is required.");
  }
  if (!VALID_ACTION_TYPE_SET.has(input.action_type)) {
    throw new Error(`Unsupported 'action_type': ${String(input.action_type)}`);
  }

  const now = input.now ?? new Date();
  const startedAt = input.started_at
    ? parseValidDate(input.started_at, "started_at")
    : now;

  let endedAt: Date | null = null;
  let durationMinutes: number | null = null;

  if (input.ended_at !== undefined && input.ended_at !== null) {
    endedAt = parseValidDate(input.ended_at, "ended_at");
    durationMinutes = computeDurationMinutesBetween(startedAt, endedAt);
  } else if (input.duration_minutes !== undefined && input.duration_minutes !== null) {
    if (!Number.isFinite(input.duration_minutes) || input.duration_minutes <= 0) {
      throw new Error("'duration_minutes' must be a positive number.");
    }
    durationMinutes = roundTo(input.duration_minutes, 1);
    endedAt = new Date(startedAt.getTime() + durationMinutes * 60_000);
  }

  const deviceCtx = await resolveDeviceContext(deviceId, db);
  const location =
    normalizeOptionalString(input.location) ?? deviceCtx.location ?? "unknown";

  const status: ExperimentStatus =
    input.status === "unlabeled"
      ? "unlabeled"
      : endedAt
        ? "pending_evaluation"
        : (input.status ?? "active");

  let outdoorSnapshot: ExperimentOutdoorSnapshot | null = input.outdoor_snapshot ?? null;
  let energyTaxTier: EnergyTaxTier | null = input.energy_tax_tier ?? null;

  if (!outdoorSnapshot) {
    const nearbyOutdoor = await findNearestOutdoorReading(startedAt, now, db);
    if (nearbyOutdoor) {
      outdoorSnapshot = buildOutdoorSnapshot(nearbyOutdoor);
    }
  }

  if (!energyTaxTier && outdoorSnapshot) {
    const isNearNow = Math.abs(now.getTime() - startedAt.getTime()) <= RECENT_START_TOLERANCE_MS;
    if (isNearNow && deviceCtx.latestReading) {
      energyTaxTier = computeVentilationEnergyTax(deviceCtx.latestReading, {
        temperature_f: outdoorSnapshot.temperature_f,
        humidity_percent: outdoorSnapshot.humidity_percent,
      }).tier;
    }
  }

  const id = generateExperimentId(startedAt);
  const record: ExperimentRecord = {
    id,
    action_type: input.action_type,
    custom_label: normalizeOptionalString(input.custom_label),
    device_id: deviceId,
    location,
    started_at: startedAt.toISOString(),
    ended_at: endedAt ? endedAt.toISOString() : null,
    duration_minutes: durationMinutes,
    notes: normalizeOptionalString(input.notes),
    status,
    source: input.source ?? "dashboard",
    outdoor_snapshot: outdoorSnapshot,
    energy_tax_tier: energyTaxTier,
    evaluation: null,
    created_at: now.toISOString(),
    created_by: normalizeOptionalString(input.created_by) ?? "owner",
    updated_at: now.toISOString(),
  };

  const expRef = db.collection(EXPERIMENTS_COLLECTION).doc(id);
  const pendingDueAtMs =
    record.status === "pending_evaluation" ? computePendingDueAtMs(record.ended_at) : null;

  if (pendingDueAtMs !== null) {
    const pendingIndexRef = getPendingEvaluationsIndexRef(db);
    await runFirestoreTransaction(db, async (tx) => {
      const indexSnap = await tx.get(pendingIndexRef);
      const parsed = parsePendingEvaluationsIndex(
        indexSnap.exists ? indexSnap.data() : undefined
      );
      parsed.pending[id] = pendingDueAtMs;
      tx.set(expRef, serializeExperimentDoc(record));
      tx.set(
        pendingIndexRef,
        serializePendingEvaluationsIndex(parsed.pending, parsed.bootstrapped, now)
      );
    });
  } else {
    await expRef.set(serializeExperimentDoc(record));
  }

  const readyToEvaluate =
    record.status === "pending_evaluation" &&
    input.evaluate_if_ready !== false &&
    endedAt !== null &&
    endedAt.getTime() + POST_SETTLE_WINDOW_MINUTES * 60_000 <= now.getTime();

  if (readyToEvaluate) {
    const { record: evaluated } = await evaluateExperimentOutcomeInternal(id, {
      db,
      now,
      prefetched: record,
    });
    if (evaluated) {
      return evaluated;
    }
  }

  return record;
}

export async function updateExperiment(
  id: string,
  input: UpdateExperimentInput,
  db: Firestore = getDb()
): Promise<ExperimentRecord | null> {
  const trimmedId = id.trim();
  if (!trimmedId) {
    return null;
  }

  if (input.action_type !== undefined && !VALID_ACTION_TYPE_SET.has(input.action_type)) {
    throw new Error(`Unsupported 'action_type': ${String(input.action_type)}`);
  }
  if (input.status !== undefined && !VALID_STATUS_SET.has(input.status)) {
    throw new Error(`Unsupported 'status': ${String(input.status)}`);
  }

  const parsedInputStartedAt =
    input.started_at !== undefined
      ? parseValidDate(input.started_at, "started_at")
      : undefined;
  const parsedInputEndedAt =
    input.ended_at !== undefined && input.ended_at !== null
      ? parseValidDate(input.ended_at, "ended_at")
      : undefined;
  if (
    input.ended_at === undefined &&
    input.duration_minutes !== undefined &&
    input.duration_minutes !== null &&
    (!Number.isFinite(input.duration_minutes) || input.duration_minutes <= 0)
  ) {
    throw new Error("'duration_minutes' must be a positive number.");
  }

  const now = input.now ?? new Date();
  const expRef = db.collection(EXPERIMENTS_COLLECTION).doc(trimmedId);
  const pendingIndexRef = getPendingEvaluationsIndexRef(db);

  const txResult = await runFirestoreTransaction(db, async (tx) => {
    const [snap, indexSnap] = await Promise.all([
      tx.get(expRef),
      tx.get(pendingIndexRef),
    ]);
    if (!snap.exists || !snap.data()) {
      return { found: false as const };
    }

    const existing = mapExperimentDoc(snap.id, snap.data()!);
    const startedAt = parsedInputStartedAt ?? new Date(existing.started_at);

    let endedAt: Date | null = existing.ended_at ? new Date(existing.ended_at) : null;
    let durationMinutes: number | null = existing.duration_minutes;

    if (input.ended_at === null) {
      endedAt = null;
      durationMinutes = null;
    } else if (parsedInputEndedAt !== undefined) {
      endedAt = parsedInputEndedAt;
      durationMinutes = computeDurationMinutesBetween(startedAt, endedAt);
    } else if (input.duration_minutes !== undefined && input.duration_minutes !== null) {
      durationMinutes = roundTo(input.duration_minutes, 1);
      endedAt = new Date(startedAt.getTime() + durationMinutes * 60_000);
    } else if (endedAt !== null) {
      durationMinutes = computeDurationMinutesBetween(startedAt, endedAt);
    }

    const nextActionType = input.action_type ?? existing.action_type;
    let nextStatus: ExperimentStatus = existing.status;

    if (input.status !== undefined) {
      nextStatus = input.status;
    } else if (existing.status === "dismissed") {
      nextStatus = "dismissed";
    } else if (existing.status === "unlabeled" && input.action_type !== undefined) {
      nextStatus = endedAt ? "pending_evaluation" : "active";
    } else if (
      existing.status === "active" &&
      (input.ended_at !== undefined || input.duration_minutes !== undefined) &&
      endedAt !== null
    ) {
      nextStatus = "pending_evaluation";
    }

    const nextRecord: ExperimentRecord = {
      ...existing,
      action_type: nextActionType,
      custom_label:
        input.custom_label !== undefined
          ? normalizeOptionalString(input.custom_label)
          : existing.custom_label,
      notes:
        input.notes !== undefined
          ? normalizeOptionalString(input.notes)
          : existing.notes,
      started_at: startedAt.toISOString(),
      ended_at: endedAt ? endedAt.toISOString() : null,
      duration_minutes: durationMinutes,
      status: nextStatus,
      updated_at: now.toISOString(),
    };

    const wasPending = existing.status === "pending_evaluation" && existing.ended_at !== null;
    const nextPendingDueAtMs =
      nextRecord.status === "pending_evaluation"
        ? computePendingDueAtMs(nextRecord.ended_at)
        : null;

    tx.set(expRef, serializeExperimentDoc(nextRecord));
    if (wasPending || nextPendingDueAtMs !== null) {
      const parsedIndex = parsePendingEvaluationsIndex(
        indexSnap.exists ? indexSnap.data() : undefined
      );
      if (nextPendingDueAtMs !== null) {
        parsedIndex.pending[existing.id] = nextPendingDueAtMs;
      } else {
        delete parsedIndex.pending[existing.id];
      }
      tx.set(
        pendingIndexRef,
        serializePendingEvaluationsIndex(parsedIndex.pending, parsedIndex.bootstrapped, now)
      );
    }

    return {
      found: true as const,
      existing,
      nextRecord,
      endedAt,
    };
  });

  if (!txResult.found) {
    return null;
  }

  const { existing, nextRecord, endedAt } = txResult;

  const wasEvaluated = existing.status === "evaluated";
  const playbookImpacted =
    wasEvaluated &&
    (nextRecord.status !== "evaluated" ||
      nextRecord.action_type !== existing.action_type ||
      nextRecord.location !== existing.location);

  if (playbookImpacted) {
    await rebuildHousePlaybook(db, now);
  }

  const readyToEvaluate =
    nextRecord.status === "pending_evaluation" &&
    input.evaluate_if_ready !== false &&
    endedAt !== null &&
    endedAt.getTime() + POST_SETTLE_WINDOW_MINUTES * 60_000 <= now.getTime();

  if (readyToEvaluate) {
    const { record: evaluated } = await evaluateExperimentOutcomeInternal(existing.id, {
      db,
      now,
      prefetched: nextRecord,
    });
    if (evaluated) {
      return evaluated;
    }
  }

  return nextRecord;
}

async function evaluateExperimentOutcomeInternal(
  id: string,
  options: EvaluateExperimentOptions & { prefetched?: ExperimentRecord } = {}
): Promise<{ record: ExperimentRecord | null; committed: boolean }> {
  const db = options.db ?? getDb();
  const now = options.now ?? new Date();
  const trimmedId = id.trim();
  if (!trimmedId) {
    return { record: null, committed: false };
  }

  const expRef = db.collection(EXPERIMENTS_COLLECTION).doc(trimmedId);
  let existing: ExperimentRecord | null =
    options.prefetched ?? (await getExperiment(trimmedId, db));

  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (!existing) {
      return { record: null, committed: false };
    }

    if (!existing.ended_at) {
      throw new Error("Cannot evaluate an active experiment without an end time.");
    }

    if (
      !options.force &&
      (existing.status === "evaluated" || existing.status === "dismissed")
    ) {
      return { record: existing, committed: false };
    }

    const startedAtMs = Date.parse(existing.started_at);
    const endedAtMs = Date.parse(existing.ended_at);
    const preStart = new Date(startedAtMs - PRE_BASELINE_WINDOW_MINUTES * 60_000);
    const startedAtDate = new Date(startedAtMs);
    const endedAtDate = new Date(endedAtMs);
    const postEnd = new Date(endedAtMs + POST_SETTLE_WINDOW_MINUTES * 60_000);

    if (!options.force && now.getTime() < postEnd.getTime()) {
      return { record: existing, committed: false };
    }

    const [preHistory, postHistory] = await Promise.all([
      getReadingsHistory(
        {
          start_time: preStart.toISOString(),
          end_time: startedAtDate.toISOString(),
          limit: MAX_HISTORY_LIMIT,
          now,
          forceTailCheck: true,
        },
        db
      ),
      getReadingsHistory(
        {
          start_time: endedAtDate.toISOString(),
          end_time: postEnd.toISOString(),
          limit: MAX_HISTORY_LIMIT,
          now,
          forceTailCheck: true,
        },
        db
      ),
    ]);

    const preStartMs = preStart.getTime();
    const postEndMs = postEnd.getTime();

    const targetPre: AirQualityReading[] = [];
    const targetPost: AirQualityReading[] = [];
    const siblingsByDevice = new Map<
      string,
      { location: string; pre: AirQualityReading[]; post: AirQualityReading[] }
    >();

    const recordSibling = (
      reading: AirQualityReading,
      bucket: "pre" | "post"
    ): void => {
      if (!reading.device_id) return;
      let entry = siblingsByDevice.get(reading.device_id);
      if (!entry) {
        entry = { location: reading.location || "unknown", pre: [], post: [] };
        siblingsByDevice.set(reading.device_id, entry);
      }
      if (reading.location) {
        entry.location = reading.location;
      }
      entry[bucket].push(reading);
    };

    for (const reading of preHistory.readings) {
      const tsMs = Date.parse(reading.timestamp);
      if (!Number.isFinite(tsMs) || tsMs < preStartMs || tsMs > startedAtMs) continue;
      if (reading.device_id === existing.device_id) {
        targetPre.push(reading);
      } else {
        recordSibling(reading, "pre");
      }
    }

    for (const reading of postHistory.readings) {
      const tsMs = Date.parse(reading.timestamp);
      if (!Number.isFinite(tsMs) || tsMs < endedAtMs || tsMs > postEndMs) continue;
      if (reading.device_id === existing.device_id) {
        targetPost.push(reading);
      } else {
        recordSibling(reading, "post");
      }
    }

    const baseline = computeMetricSnapshot(targetPre);
    const postSettle = computeMetricSnapshot(targetPost);

    let outdoorSnapshot = existing.outdoor_snapshot;
    let energyTaxTier = existing.energy_tax_tier;

    if (!outdoorSnapshot) {
      const nearbyOutdoor = await findNearestOutdoorReading(new Date(startedAtMs), now, db);
      if (nearbyOutdoor) {
        outdoorSnapshot = buildOutdoorSnapshot(nearbyOutdoor);
      }
    }

    if (!energyTaxTier && outdoorSnapshot && baseline) {
      energyTaxTier = computeVentilationEnergyTax(baseline, {
        temperature_f: outdoorSnapshot.temperature_f,
        humidity_percent: outdoorSnapshot.humidity_percent,
      }).tier;
    }

    let evaluation: ExperimentEvaluation;

    if (!baseline || !postSettle) {
      const missingParts: string[] = [];
      if (!baseline) missingParts.push("pre-baseline");
      if (!postSettle) missingParts.push("post-settle");
      evaluation = {
        baseline: baseline ?? { ...EMPTY_METRIC_SNAPSHOT },
        post_settle: postSettle ?? { ...EMPTY_METRIC_SNAPSHOT },
        co2_delta_ppm: 0,
        co2_rate_ppm_per_min: null,
        pm2_5_delta_ug_m3: null,
        temp_delta_f: 0,
        humidity_delta_percent: 0,
        cross_room_deltas: [],
        evaluated_at: now.toISOString(),
        insufficient_data: true,
        note: `Insufficient ${missingParts.join(" and ")} telemetry samples for ${existing.device_id}.`,
      };
    } else {
      const co2Delta = roundTo(postSettle.co2_ppm - baseline.co2_ppm, 1);
      const durationMinutes =
        existing.duration_minutes && existing.duration_minutes > 0
          ? existing.duration_minutes
          : roundTo(Math.max(0, endedAtMs - startedAtMs) / 60_000, 1);
      const co2Rate =
        durationMinutes > 0 ? roundTo(co2Delta / durationMinutes, 2) : null;

      const crossRoomDeltas: CrossRoomExperimentDelta[] = [];
      for (const [siblingId, group] of siblingsByDevice.entries()) {
        const sibPre = computeMetricSnapshot(group.pre);
        const sibPost = computeMetricSnapshot(group.post);
        if (!sibPre || !sibPost) continue;
        crossRoomDeltas.push({
          device_id: siblingId,
          location: group.location,
          baseline_sample_count: sibPre.sample_count,
          post_sample_count: sibPost.sample_count,
          co2_delta_ppm: roundTo(sibPost.co2_ppm - sibPre.co2_ppm, 1),
          pm2_5_delta_ug_m3: subtractNullable(sibPost.pm2_5_ug_m3, sibPre.pm2_5_ug_m3, 1),
          temp_delta_f: roundTo(sibPost.temperature_f - sibPre.temperature_f, 2),
          humidity_delta_percent: roundTo(
            sibPost.humidity_percent - sibPre.humidity_percent,
            1
          ),
        });
      }
      crossRoomDeltas.sort((a, b) => a.device_id.localeCompare(b.device_id));

      evaluation = {
        baseline,
        post_settle: postSettle,
        co2_delta_ppm: co2Delta,
        co2_rate_ppm_per_min: co2Rate,
        pm2_5_delta_ug_m3: subtractNullable(postSettle.pm2_5_ug_m3, baseline.pm2_5_ug_m3, 1),
        temp_delta_f: roundTo(postSettle.temperature_f - baseline.temperature_f, 2),
        humidity_delta_percent: roundTo(
          postSettle.humidity_percent - baseline.humidity_percent,
          1
        ),
        cross_room_deltas: crossRoomDeltas,
        evaluated_at: now.toISOString(),
      };
    }

    const expectedStartedAt = existing.started_at;
    const expectedEndedAt = existing.ended_at;
    const pendingIndexRef = getPendingEvaluationsIndexRef(db);

    const commitRes = await runFirestoreTransaction(db, async (tx) => {
      const [latestSnap, indexSnap] = await Promise.all([
        tx.get(expRef),
        tx.get(pendingIndexRef),
      ]);
      if (!latestSnap.exists || !latestSnap.data()) {
        if (indexSnap.exists) {
          const parsed = parsePendingEvaluationsIndex(indexSnap.data());
          if (trimmedId in parsed.pending) {
            delete parsed.pending[trimmedId];
            tx.set(
              pendingIndexRef,
              serializePendingEvaluationsIndex(parsed.pending, parsed.bootstrapped, now)
            );
          }
        }
        return { outcome: "missing" as const };
      }

      const latest = mapExperimentDoc(latestSnap.id, latestSnap.data()!);
      if (!latest.ended_at) {
        throw new Error("Cannot evaluate an active experiment without an end time.");
      }

      if (
        !options.force &&
        (latest.status === "evaluated" || latest.status === "dismissed")
      ) {
        if (indexSnap.exists) {
          const parsed = parsePendingEvaluationsIndex(indexSnap.data());
          if (latest.id in parsed.pending) {
            delete parsed.pending[latest.id];
            tx.set(
              pendingIndexRef,
              serializePendingEvaluationsIndex(parsed.pending, parsed.bootstrapped, now)
            );
          }
        }
        return { outcome: "already_final" as const, record: latest };
      }

      if (
        latest.started_at !== expectedStartedAt ||
        latest.ended_at !== expectedEndedAt
      ) {
        return { outcome: "retry" as const, record: latest };
      }

      const updated: ExperimentRecord = {
        ...latest,
        status: "evaluated",
        outdoor_snapshot: latest.outdoor_snapshot ?? outdoorSnapshot,
        energy_tax_tier: latest.energy_tax_tier ?? energyTaxTier,
        evaluation,
        updated_at: now.toISOString(),
      };

      tx.set(expRef, serializeExperimentDoc(updated));
      if (indexSnap.exists) {
        const parsed = parsePendingEvaluationsIndex(indexSnap.data());
        if (latest.id in parsed.pending) {
          delete parsed.pending[latest.id];
          tx.set(
            pendingIndexRef,
            serializePendingEvaluationsIndex(parsed.pending, parsed.bootstrapped, now)
          );
        }
      }
      return { outcome: "committed" as const, record: updated };
    });

    if (commitRes.outcome === "missing") {
      return { record: null, committed: false };
    }
    if (commitRes.outcome === "already_final") {
      return { record: commitRes.record, committed: false };
    }
    if (commitRes.outcome === "retry") {
      existing = commitRes.record;
      continue;
    }

    if (options.rebuildPlaybook !== false) {
      await rebuildHousePlaybook(db, now);
    }

    return { record: commitRes.record, committed: true };
  }

  return { record: existing, committed: false };
}

export async function evaluateExperimentOutcome(
  id: string,
  options: EvaluateExperimentOptions = {}
): Promise<ExperimentRecord | null> {
  const { record } = await evaluateExperimentOutcomeInternal(id, options);
  return record;
}

export async function rebuildHousePlaybook(
  db: Firestore = getDb(),
  now: Date = new Date()
): Promise<HousePlaybookSummary> {
  const evaluatedQuery = db
    .collection(EXPERIMENTS_COLLECTION)
    .where("status", "==", "evaluated")
    .limit(MAX_PLAYBOOK_EXPERIMENTS_LIMIT);
  const playbookRef = db
    .collection(HOUSE_PLAYBOOK_COLLECTION)
    .doc(HOUSE_PLAYBOOK_SUMMARY_DOC_ID);

  return runFirestoreTransaction(db, async (tx) => {
    const [snap, playbookSnap] = await Promise.all([
      tx.get(evaluatedQuery),
      tx.get(playbookRef),
    ]);

    const existingUpdatedAt =
      playbookSnap.exists && playbookSnap.data()
        ? parseTimestampToDateOrNull(playbookSnap.data()!.updated_at)
        : null;
    const effectiveNow =
      existingUpdatedAt && existingUpdatedAt.getTime() > now.getTime()
        ? existingUpdatedAt
        : now;

    const evaluated = snap.docs.map((doc) => mapExperimentDoc(doc.id, doc.data()));
    const summary = computePlaybookFromExperiments(evaluated, effectiveNow);

    tx.set(playbookRef, {
      ...summary,
      updated_at: Timestamp.fromDate(effectiveNow),
    });

    return summary;
  });
}

export async function getHousePlaybook(
  db: Firestore = getDb(),
  now: Date = new Date()
): Promise<HousePlaybookSummary> {
  const snap = await db
    .collection(HOUSE_PLAYBOOK_COLLECTION)
    .doc(HOUSE_PLAYBOOK_SUMMARY_DOC_ID)
    .get();

  if (!snap.exists || !snap.data()) {
    return {
      updated_at: now.toISOString(),
      evaluated_experiment_count: 0,
      entries: [],
    };
  }

  const data = snap.data()!;
  const updatedAt = parseTimestampToDateOrNull(data.updated_at) ?? now;
  const rawEntries = Array.isArray(data.entries) ? data.entries : [];

  const entries: PlaybookEntry[] = [];
  for (const item of rawEntries) {
    if (!item || typeof item !== "object") continue;
    const e = item as Record<string, unknown>;
    const rawAction = asString(e.action_type, "custom");
    const actionType: ExperimentActionType = VALID_ACTION_TYPE_SET.has(rawAction)
      ? (rawAction as ExperimentActionType)
      : "custom";
    const rawTier = asString(e.energy_tax_tier, "unknown");
    const energyTaxTier: EnergyTaxTier | "unknown" = VALID_ENERGY_TIERS.has(rawTier)
      ? (rawTier as EnergyTaxTier)
      : "unknown";
    const rawConf = asString(e.confidence, "low");
    const confidence: PlaybookConfidence =
      rawConf === "high" || rawConf === "medium" ? rawConf : "low";

    entries.push({
      key: asString(e.key),
      location: asString(e.location, "unknown"),
      action_type: actionType,
      energy_tax_tier: energyTaxTier,
      sample_count: Math.max(0, Math.round(asNumber(e.sample_count, 0))),
      co2_delta_ppm: asNumber(e.co2_delta_ppm, 0),
      co2_delta_mean_ppm: asNumber(e.co2_delta_mean_ppm, 0),
      co2_rate_ppm_per_min: toFiniteNumberOrNull(e.co2_rate_ppm_per_min),
      pm2_5_delta_ug_m3: toFiniteNumberOrNull(e.pm2_5_delta_ug_m3),
      temp_delta_f: asNumber(e.temp_delta_f, 0),
      humidity_delta_percent: asNumber(e.humidity_delta_percent, 0),
      avg_duration_minutes: toFiniteNumberOrNull(e.avg_duration_minutes),
      confidence,
      last_observed_at: asString(e.last_observed_at, updatedAt.toISOString()),
    });
  }

  return {
    updated_at: updatedAt.toISOString(),
    evaluated_experiment_count: Math.max(
      0,
      Math.round(asNumber(data.evaluated_experiment_count, entries.length))
    ),
    entries,
  };
}

export const AUTO_DETECT_CO2_DELTA_PPM = 150;
export const AUTO_DETECT_PM2_5_DELTA_UG_M3 = 15;
export const AUTO_DETECT_MAX_WINDOW_MINUTES = 15;
export const AUTO_DETECT_COOLDOWN_MINUTES = 30;
export const AUTO_DETECT_OVERLAP_BUFFER_MINUTES = 15;

export interface ReadingStepInput {
  device_id: string;
  location: string;
  timestamp: string;
  co2_ppm: number;
  pm2_5_ug_m3: number | null;
}

export interface DetectorDeviceState {
  device_id: string;
  last_timestamp: string;
  last_co2_ppm: number;
  last_pm2_5_ug_m3: number | null;
  last_detected_at: string | null;
}

export interface StepChangeEvaluation {
  triggered: boolean;
  reason: string;
  co2_delta_ppm?: number;
  pm2_5_delta_ug_m3?: number | null;
  note?: string;
}

export interface StepDetectionResult {
  detected: boolean;
  reason: string;
  experiment?: ExperimentRecord | null;
  co2_delta_ppm?: number;
  pm2_5_delta_ug_m3?: number | null;
}

export interface ProcessReadingForExperimentsResult {
  detection: StepDetectionResult;
  finalized_ids: string[];
}

export function evaluateStepChange(
  prior: DetectorDeviceState,
  current: ReadingStepInput
): StepChangeEvaluation {
  const priorMs = Date.parse(prior.last_timestamp);
  const currentMs = Date.parse(current.timestamp);
  if (!Number.isFinite(priorMs) || !Number.isFinite(currentMs)) {
    return { triggered: false, reason: "out_of_order_or_duplicate" };
  }

  const elapsedMin = (currentMs - priorMs) / 60_000;
  if (elapsedMin <= 0) {
    return { triggered: false, reason: "out_of_order_or_duplicate" };
  }
  if (elapsedMin > AUTO_DETECT_MAX_WINDOW_MINUTES) {
    return { triggered: false, reason: "gap_too_large" };
  }

  const co2Delta = roundTo(current.co2_ppm - prior.last_co2_ppm, 1);
  const pm25Delta = subtractNullable(current.pm2_5_ug_m3, prior.last_pm2_5_ug_m3, 1);

  const co2Triggered = Math.abs(co2Delta) >= AUTO_DETECT_CO2_DELTA_PPM;
  const pm25Triggered =
    pm25Delta !== null && Math.abs(pm25Delta) >= AUTO_DETECT_PM2_5_DELTA_UG_M3;

  if (!co2Triggered && !pm25Triggered) {
    return {
      triggered: false,
      reason: "below_threshold",
      co2_delta_ppm: co2Delta,
      pm2_5_delta_ug_m3: pm25Delta,
    };
  }

  const elapsedLabel = `${Math.max(1, Math.round(elapsedMin))} min`;
  const parts: string[] = [];
  if (co2Triggered) {
    const dir = co2Delta < 0 ? "drop" : "spike";
    const signed = `${co2Delta > 0 ? "+" : ""}${Math.round(co2Delta)} ppm`;
    parts.push(
      `CO₂ ${dir} of ${signed} (${Math.round(prior.last_co2_ppm)} → ${Math.round(current.co2_ppm)} ppm)`
    );
  }
  if (pm25Triggered && pm25Delta !== null && prior.last_pm2_5_ug_m3 !== null && current.pm2_5_ug_m3 !== null) {
    const dir = pm25Delta < 0 ? "drop" : "spike";
    const signed = `${pm25Delta > 0 ? "+" : ""}${pm25Delta.toFixed(1)} µg/m³`;
    parts.push(
      `PM2.5 ${dir} of ${signed} (${prior.last_pm2_5_ug_m3.toFixed(1)} → ${current.pm2_5_ug_m3.toFixed(1)} µg/m³)`
    );
  }

  return {
    triggered: true,
    reason: "threshold_exceeded",
    co2_delta_ppm: co2Delta,
    pm2_5_delta_ug_m3: pm25Delta,
    note: `Auto-detected ${parts.join(" and ")} over ${elapsedLabel}.`,
  };
}

function mapDetectorState(docId: string, data: DocumentData): DetectorDeviceState | null {
  const lastTs = parseTimestampToDateOrNull(data.last_timestamp);
  const co2 = toFiniteNumberOrNull(data.last_co2_ppm);
  const pm25 = toFiniteNumberOrNull(data.last_pm2_5_ug_m3);
  if (!lastTs || co2 === null) {
    return null;
  }
  const lastDetected = parseTimestampToDateOrNull(data.last_detected_at);
  return {
    device_id: asString(data.device_id, docId),
    last_timestamp: lastTs.toISOString(),
    last_co2_ppm: co2,
    last_pm2_5_ug_m3: pm25,
    last_detected_at: lastDetected ? lastDetected.toISOString() : null,
  };
}

function isDetectorCooldownActive(
  lastDetectedAt: string | null,
  currentMs: number
): boolean {
  if (!lastDetectedAt) {
    return false;
  }
  const lastDetectedMs = Date.parse(lastDetectedAt);
  return (
    Number.isFinite(lastDetectedMs) &&
    currentMs - lastDetectedMs < AUTO_DETECT_COOLDOWN_MINUTES * 60_000
  );
}

async function hasOverlappingExperimentForDevice(
  deviceId: string,
  windowStartMs: number,
  windowEndMs: number,
  db: Firestore
): Promise<boolean> {
  // Single-field equality query on `status` (no composite index required):
  // catches any currently active experiment for this device regardless of age.
  const activeSnap = await db
    .collection(EXPERIMENTS_COLLECTION)
    .where("status", "==", "active")
    .limit(AUTO_DETECT_OVERLAP_QUERY_LIMIT)
    .get();

  if (activeSnap.docs.some((doc) => asString(doc.data().device_id) === deviceId)) {
    return true;
  }

  // Single-field range + orderBy on `started_at` (no composite index required):
  // bounds scan strictly to recent experiments instead of scanning >=100 historical docs.
  const lookbackStart = Timestamp.fromMillis(
    Math.max(0, windowStartMs - AUTO_DETECT_OVERLAP_LOOKBACK_MS)
  );
  const windowEndTs = Timestamp.fromMillis(windowEndMs);
  const recentSnap = await db
    .collection(EXPERIMENTS_COLLECTION)
    .where("started_at", ">=", lookbackStart)
    .where("started_at", "<=", windowEndTs)
    .orderBy("started_at", "desc")
    .limit(AUTO_DETECT_OVERLAP_QUERY_LIMIT)
    .get();

  for (const doc of recentSnap.docs) {
    const exp = mapExperimentDoc(doc.id, doc.data());
    if (exp.device_id !== deviceId || exp.status === "dismissed") {
      continue;
    }
    if (exp.status === "active") {
      return true;
    }
    const expStartMs = Date.parse(exp.started_at);
    const expEndMs = exp.ended_at ? Date.parse(exp.ended_at) : expStartMs;
    if (!Number.isFinite(expStartMs) || !Number.isFinite(expEndMs)) {
      continue;
    }
    if (expStartMs <= windowEndMs && expEndMs >= windowStartMs) {
      return true;
    }
  }

  return false;
}

export async function detectUnlabeledEventCandidate(
  reading: ReadingStepInput,
  options: { db?: Firestore; now?: Date } = {}
): Promise<StepDetectionResult> {
  const db = options.db ?? getDb();
  const now = options.now ?? new Date();
  const deviceId = reading.device_id.trim();
  const currentMs = Date.parse(reading.timestamp);
  if (!deviceId || !Number.isFinite(currentMs)) {
    return { detected: false, reason: "invalid_reading_payload" };
  }

  const normalizedCurrent: ReadingStepInput = {
    ...reading,
    device_id: deviceId,
    timestamp: new Date(currentMs).toISOString(),
  };

  const stateRef = db
    .collection(EXPERIMENT_DETECTOR_STATE_COLLECTION)
    .doc(deviceId);

  // Phase A: Atomic read-modify-write for steady-state readings (baseline init,
  // out-of-order rejection, below-threshold drift, gap-too-large, or cooldown).
  // Only sharp step changes with clear cooldown proceed to overlap/enrichment.
  const phaseA = await runFirestoreTransaction(db, async (tx) => {
    const stateSnap = await tx.get(stateRef);
    const priorState =
      stateSnap.exists && stateSnap.data()
        ? mapDetectorState(stateSnap.id, stateSnap.data()!)
        : null;

    if (!priorState) {
      tx.set(
        stateRef,
        serializeDetectorState({
          device_id: deviceId,
          last_timestamp: normalizedCurrent.timestamp,
          last_co2_ppm: normalizedCurrent.co2_ppm,
          last_pm2_5_ug_m3: normalizedCurrent.pm2_5_ug_m3,
          last_detected_at: null,
        })
      );
      return {
        phase: "done" as const,
        result: { detected: false, reason: "initialized_baseline" } satisfies StepDetectionResult,
      };
    }

    const stepEval = evaluateStepChange(priorState, normalizedCurrent);
    if (stepEval.reason === "out_of_order_or_duplicate") {
      // Keep the newer stored state intact; never regress last_timestamp.
      return {
        phase: "done" as const,
        result: {
          detected: false,
          reason: "out_of_order_or_duplicate",
        } satisfies StepDetectionResult,
      };
    }

    const nextBaseState: DetectorDeviceState = {
      device_id: deviceId,
      last_timestamp: normalizedCurrent.timestamp,
      last_co2_ppm: normalizedCurrent.co2_ppm,
      last_pm2_5_ug_m3: normalizedCurrent.pm2_5_ug_m3,
      last_detected_at: priorState.last_detected_at,
    };

    if (!stepEval.triggered) {
      tx.set(stateRef, serializeDetectorState(nextBaseState));
      return {
        phase: "done" as const,
        result: {
          detected: false,
          reason: stepEval.reason,
          ...(stepEval.co2_delta_ppm !== undefined
            ? { co2_delta_ppm: stepEval.co2_delta_ppm }
            : {}),
          ...(stepEval.pm2_5_delta_ug_m3 !== undefined
            ? { pm2_5_delta_ug_m3: stepEval.pm2_5_delta_ug_m3 }
            : {}),
        } satisfies StepDetectionResult,
      };
    }

    if (isDetectorCooldownActive(priorState.last_detected_at, currentMs)) {
      tx.set(stateRef, serializeDetectorState(nextBaseState));
      return {
        phase: "done" as const,
        result: {
          detected: false,
          reason: "cooldown_active",
          co2_delta_ppm: stepEval.co2_delta_ppm,
          pm2_5_delta_ug_m3: stepEval.pm2_5_delta_ug_m3,
        } satisfies StepDetectionResult,
      };
    }

    return {
      phase: "needs_candidate" as const,
      priorState,
      stepEval,
    };
  });

  if (phaseA.phase === "done") {
    return phaseA.result;
  }

  // Phase B: Non-transactional overlap check & candidate metadata enrichment.
  const priorMs = Date.parse(phaseA.priorState.last_timestamp);
  const bufferMs = AUTO_DETECT_OVERLAP_BUFFER_MINUTES * 60_000;
  const windowStartMs = priorMs - bufferMs;
  const windowEndMs = currentMs + bufferMs;

  const hasOverlap = await hasOverlappingExperimentForDevice(
    deviceId,
    windowStartMs,
    windowEndMs,
    db
  );

  let resolvedLocation: string = normalizeOptionalString(normalizedCurrent.location) ?? "unknown";
  let outdoorSnapshot: ExperimentOutdoorSnapshot | null = null;
  let energyTaxTier: EnergyTaxTier | null = null;

  if (!hasOverlap) {
    const startedAtForEnrich = new Date(priorMs);
    const [deviceCtx, nearbyOutdoor] = await Promise.all([
      resolveDeviceContext(deviceId, db),
      findNearestOutdoorReading(startedAtForEnrich, now, db),
    ]);
    resolvedLocation =
      normalizeOptionalString(normalizedCurrent.location) ?? deviceCtx.location ?? "unknown";
    if (nearbyOutdoor) {
      outdoorSnapshot = buildOutdoorSnapshot(nearbyOutdoor);
      const isNearNow =
        Math.abs(now.getTime() - startedAtForEnrich.getTime()) <= RECENT_START_TOLERANCE_MS;
      if (isNearNow && deviceCtx.latestReading) {
        energyTaxTier = computeVentilationEnergyTax(deviceCtx.latestReading, {
          temperature_f: outdoorSnapshot.temperature_f,
          humidity_percent: outdoorSnapshot.humidity_percent,
        }).tier;
      }
    }
  }

  // Phase C: Re-verify detector state transactionally and atomically commit
  // both the unlabeled candidate doc and updated detector state. This prevents
  // duplicate candidates under concurrent/replayed triggers and never regresses
  // last_timestamp.
  return runFirestoreTransaction(db, async (tx) => {
    const latestSnap = await tx.get(stateRef);
    const latestPrior =
      latestSnap.exists && latestSnap.data()
        ? mapDetectorState(latestSnap.id, latestSnap.data()!)
        : null;

    if (!latestPrior) {
      tx.set(
        stateRef,
        serializeDetectorState({
          device_id: deviceId,
          last_timestamp: normalizedCurrent.timestamp,
          last_co2_ppm: normalizedCurrent.co2_ppm,
          last_pm2_5_ug_m3: normalizedCurrent.pm2_5_ug_m3,
          last_detected_at: null,
        })
      );
      return { detected: false, reason: "initialized_baseline" };
    }

    const latestStep = evaluateStepChange(latestPrior, normalizedCurrent);
    if (latestStep.reason === "out_of_order_or_duplicate") {
      return { detected: false, reason: "out_of_order_or_duplicate" };
    }

    const nextBaseState: DetectorDeviceState = {
      device_id: deviceId,
      last_timestamp: normalizedCurrent.timestamp,
      last_co2_ppm: normalizedCurrent.co2_ppm,
      last_pm2_5_ug_m3: normalizedCurrent.pm2_5_ug_m3,
      last_detected_at: latestPrior.last_detected_at,
    };

    if (!latestStep.triggered) {
      tx.set(stateRef, serializeDetectorState(nextBaseState));
      return {
        detected: false,
        reason: latestStep.reason,
        ...(latestStep.co2_delta_ppm !== undefined
          ? { co2_delta_ppm: latestStep.co2_delta_ppm }
          : {}),
        ...(latestStep.pm2_5_delta_ug_m3 !== undefined
          ? { pm2_5_delta_ug_m3: latestStep.pm2_5_delta_ug_m3 }
          : {}),
      };
    }

    if (isDetectorCooldownActive(latestPrior.last_detected_at, currentMs)) {
      tx.set(stateRef, serializeDetectorState(nextBaseState));
      return {
        detected: false,
        reason: "cooldown_active",
        co2_delta_ppm: latestStep.co2_delta_ppm,
        pm2_5_delta_ug_m3: latestStep.pm2_5_delta_ug_m3,
      };
    }

    if (hasOverlap) {
      tx.set(stateRef, serializeDetectorState(nextBaseState));
      return {
        detected: false,
        reason: "overlapping_experiment",
        co2_delta_ppm: latestStep.co2_delta_ppm,
        pm2_5_delta_ug_m3: latestStep.pm2_5_delta_ug_m3,
      };
    }

    const startedAt = new Date(latestPrior.last_timestamp);
    const endedAt = new Date(normalizedCurrent.timestamp);
    const durationMinutes = computeDurationMinutesBetween(startedAt, endedAt);
    const candidateId = generateExperimentId(startedAt);
    const candidate: ExperimentRecord = {
      id: candidateId,
      action_type: "custom",
      custom_label: null,
      device_id: deviceId,
      location: resolvedLocation,
      started_at: startedAt.toISOString(),
      ended_at: endedAt.toISOString(),
      duration_minutes: durationMinutes,
      notes: normalizeOptionalString(latestStep.note),
      status: "unlabeled",
      source: "auto_detected",
      outdoor_snapshot: outdoorSnapshot,
      energy_tax_tier: energyTaxTier,
      evaluation: null,
      created_at: now.toISOString(),
      created_by: "auto-detector",
      updated_at: now.toISOString(),
    };

    const candidateRef = db.collection(EXPERIMENTS_COLLECTION).doc(candidateId);
    tx.set(candidateRef, serializeExperimentDoc(candidate));
    tx.set(
      stateRef,
      serializeDetectorState({
        ...nextBaseState,
        last_detected_at: normalizedCurrent.timestamp,
      })
    );

    return {
      detected: true,
      reason: "candidate_created",
      experiment: candidate,
      co2_delta_ppm: latestStep.co2_delta_ppm,
      pm2_5_delta_ug_m3: latestStep.pm2_5_delta_ug_m3,
    };
  });
}

export async function finalizeDuePendingExperiments(
  options: { db?: Firestore; now?: Date } = {}
): Promise<string[]> {
  const db = options.db ?? getDb();
  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  const pendingIndexRef = getPendingEvaluationsIndexRef(db);

  const indexSnap = await pendingIndexRef.get();
  const parsedIndex = parsePendingEvaluationsIndex(
    indexSnap.exists ? indexSnap.data() : undefined
  );

  const dueExperiments: ExperimentRecord[] = [];

  if (!indexSnap.exists || !parsedIndex.bootstrapped) {
    // One-time bounded self-healing scan for legacy pending_evaluation docs
    // (or fresh databases before the single-doc index has been bootstrapped).
    const snap = await db
      .collection(EXPERIMENTS_COLLECTION)
      .where("status", "==", "pending_evaluation")
      .limit(MAX_PENDING_EVALUATION_SCAN_LIMIT)
      .get();

    const discoveredPending: Record<string, number> = {};
    const discoveredRecords = new Map<string, ExperimentRecord>();

    for (const doc of snap.docs) {
      const exp = mapExperimentDoc(doc.id, doc.data());
      const dueAtMs = computePendingDueAtMs(exp.ended_at);
      if (dueAtMs === null) {
        continue;
      }
      discoveredPending[exp.id] = dueAtMs;
      discoveredRecords.set(exp.id, exp);
    }

    const scanComplete = snap.size < MAX_PENDING_EVALUATION_SCAN_LIMIT;

    await runFirestoreTransaction(db, async (tx) => {
      const latestIndexSnap = await tx.get(pendingIndexRef);
      const latestParsed = parsePendingEvaluationsIndex(
        latestIndexSnap.exists ? latestIndexSnap.data() : undefined
      );
      const mergedPending: Record<string, number> = {
        ...discoveredPending,
        ...latestParsed.pending,
      };
      tx.set(
        pendingIndexRef,
        serializePendingEvaluationsIndex(
          mergedPending,
          latestParsed.bootstrapped || scanComplete,
          now
        )
      );
    });

    const sortedDue = Array.from(discoveredRecords.values())
      .map((exp) => ({ exp, dueAtMs: discoveredPending[exp.id] }))
      .filter((item) => item.dueAtMs <= nowMs)
      .sort((a, b) => a.dueAtMs - b.dueAtMs)
      .slice(0, MAX_FINALIZE_PER_INVOCATION);

    for (const item of sortedDue) {
      dueExperiments.push(item.exp);
    }
  } else {
    // Zero-scan fast path: 0 queries against `experiments` when no experiments
    // are pending or none have reached the post-settle due timestamp.
    if (
      parsedIndex.pending_count === 0 ||
      parsedIndex.earliest_due_at_ms === null ||
      parsedIndex.earliest_due_at_ms > nowMs
    ) {
      return [];
    }

    const dueIds = Object.entries(parsedIndex.pending)
      .filter(([, dueAtMs]) => dueAtMs <= nowMs)
      .sort((a, b) => a[1] - b[1])
      .slice(0, MAX_FINALIZE_PER_INVOCATION)
      .map(([id]) => id);

    if (dueIds.length === 0) {
      return [];
    }

    const dueRefs = dueIds.map((id) => db.collection(EXPERIMENTS_COLLECTION).doc(id));
    const docSnaps = await getDocumentsByRefs(db, dueRefs);

    const staleIds: string[] = [];
    const resyncDueMs: Record<string, number> = {};

    for (let i = 0; i < dueIds.length; i += 1) {
      const expId = dueIds[i];
      const snap = docSnaps[i];
      if (!snap || !snap.exists || !snap.data()) {
        staleIds.push(expId);
        continue;
      }
      const exp = mapExperimentDoc(snap.id, snap.data()!);
      if (exp.status !== "pending_evaluation") {
        staleIds.push(expId);
        continue;
      }
      const actualDueAtMs = computePendingDueAtMs(exp.ended_at);
      if (actualDueAtMs === null) {
        staleIds.push(expId);
        continue;
      }
      if (actualDueAtMs > nowMs) {
        resyncDueMs[expId] = actualDueAtMs;
        continue;
      }
      dueExperiments.push(exp);
    }

    if (staleIds.length > 0 || Object.keys(resyncDueMs).length > 0) {
      await runFirestoreTransaction(db, async (tx) => {
        const latestIndexSnap = await tx.get(pendingIndexRef);
        const latestParsed = parsePendingEvaluationsIndex(
          latestIndexSnap.exists ? latestIndexSnap.data() : undefined
        );
        let changed = false;
        for (const staleId of staleIds) {
          if (
            staleId in latestParsed.pending &&
            latestParsed.pending[staleId] === parsedIndex.pending[staleId]
          ) {
            delete latestParsed.pending[staleId];
            changed = true;
          }
        }
        for (const [expId, actualDueMs] of Object.entries(resyncDueMs)) {
          if (
            expId in latestParsed.pending &&
            latestParsed.pending[expId] === parsedIndex.pending[expId] &&
            latestParsed.pending[expId] !== actualDueMs
          ) {
            latestParsed.pending[expId] = actualDueMs;
            changed = true;
          }
        }
        if (changed) {
          tx.set(
            pendingIndexRef,
            serializePendingEvaluationsIndex(
              latestParsed.pending,
              latestParsed.bootstrapped,
              now
            )
          );
        }
      });
    }
  }

  const finalizedIds: string[] = [];
  for (const exp of dueExperiments) {
    const { record: updated, committed } = await evaluateExperimentOutcomeInternal(exp.id, {
      db,
      now,
      rebuildPlaybook: false,
      prefetched: exp,
    });
    if (committed && updated && updated.status === "evaluated") {
      finalizedIds.push(updated.id);
    }
  }

  if (finalizedIds.length > 0) {
    await rebuildHousePlaybook(db, now);
  }

  return finalizedIds;
}

export async function processReadingForExperiments(
  rawData: DocumentData,
  options: { db?: Firestore; now?: Date } = {}
): Promise<ProcessReadingForExperimentsResult> {
  const db = options.db ?? getDb();
  const now = options.now ?? new Date();

  const deviceId =
    typeof rawData.device_id === "string" ? rawData.device_id.trim() : "";
  const tsDate = parseTimestampToDateOrNull(rawData.timestamp);
  const co2 = toFiniteNumberOrNull(rawData.co2_ppm);
  const pm25 = toFiniteNumberOrNull(rawData.pm2_5_ug_m3);

  if (!deviceId || !tsDate || co2 === null) {
    const finalizedIds = await finalizeDuePendingExperiments({ db, now });
    return {
      detection: { detected: false, reason: "invalid_reading_payload" },
      finalized_ids: finalizedIds,
    };
  }

  const location =
    typeof rawData.location === "string" && rawData.location.trim().length > 0
      ? rawData.location.trim()
      : "unknown";

  const [finalizedIds, detection] = await Promise.all([
    finalizeDuePendingExperiments({ db, now }),
    detectUnlabeledEventCandidate(
      {
        device_id: deviceId,
        location,
        timestamp: tsDate.toISOString(),
        co2_ppm: co2,
        pm2_5_ug_m3: pm25,
      },
      { db, now }
    ),
  ]);

  return {
    detection,
    finalized_ids: finalizedIds,
  };
}
