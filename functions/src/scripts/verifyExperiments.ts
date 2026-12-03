/**
 * Offline unit & mock-Firestore verification for experiments & House Physics Playbook
 * (`experiments` and `house_playbook/summary`).
 *
 * Run via: npm --prefix functions run verify:experiments
 */
import assert from "node:assert/strict";

import { Timestamp, type DocumentData, type Firestore } from "firebase-admin/firestore";

import {
  DEVICES_COLLECTION,
  EXPERIMENTS_COLLECTION,
  EXPERIMENT_DETECTOR_STATE_COLLECTION,
  HOUSE_PLAYBOOK_COLLECTION,
  HOUSE_PLAYBOOK_SUMMARY_DOC_ID,
  appendIndoorRollupSample,
  appendOutdoorRollupSample,
  type AirQualityReading,
} from "../services/firestore.js";
import {
  OUTDOOR_READINGS_COLLECTION,
  type OutdoorReading,
} from "../services/outdoor.js";
import {
  PENDING_EVALUATIONS_INDEX_DOC_ID,
  computeMean,
  computeMedian,
  computeMetricSnapshot,
  computePlaybookFromExperiments,
  createExperiment,
  detectUnlabeledEventCandidate,
  evaluateExperimentOutcome,
  evaluateStepChange,
  finalizeDuePendingExperiments,
  getExperiment,
  getHousePlaybook,
  listExperiments,
  processReadingForExperiments,
  rankPlaybookRecommendations,
  rebuildHousePlaybook,
  updateExperiment,
  type ExperimentRecord,
} from "../services/experiments.js";

function deepMergeMaps(
  target: Record<string, unknown>,
  source: Record<string, unknown>
): Record<string, unknown> {
  const out = { ...target };
  for (const [key, value] of Object.entries(source)) {
    if (
      typeof value === "object" &&
      value !== null &&
      !Array.isArray(value) &&
      !(value instanceof Timestamp) &&
      !(value instanceof Date) &&
      typeof out[key] === "object" &&
      out[key] !== null &&
      !Array.isArray(out[key])
    ) {
      out[key] = deepMergeMaps(
        out[key] as Record<string, unknown>,
        value as Record<string, unknown>
      );
    } else {
      out[key] = value;
    }
  }
  return out;
}

interface MockFirestoreCounts {
  reads: number;
  writes: number;
  queries: number;
  transactions: number;
  transactionRetries: number;
  collectionQueries: Record<string, number>;
  collectionQueryDocs: Record<string, number>;
}

function createMockExperimentsFirestore(): {
  db: Firestore;
  store: Map<string, Map<string, DocumentData>>;
  counts: MockFirestoreCounts;
  resetCounts: () => void;
} {
  const store = new Map<string, Map<string, DocumentData>>();
  const docVersions = new Map<string, number>();
  const colVersions = new Map<string, number>();
  const counts: MockFirestoreCounts = {
    reads: 0,
    writes: 0,
    queries: 0,
    transactions: 0,
    transactionRetries: 0,
    collectionQueries: {},
    collectionQueryDocs: {},
  };

  const resetCounts = (): void => {
    counts.reads = 0;
    counts.writes = 0;
    counts.queries = 0;
    counts.transactions = 0;
    counts.transactionRetries = 0;
    counts.collectionQueries = {};
    counts.collectionQueryDocs = {};
  };

  const docKey = (colName: string, id: string): string => `${colName}/${id}`;
  const getDocVersion = (colName: string, id: string): number =>
    docVersions.get(docKey(colName, id)) ?? 0;
  const getColVersion = (colName: string): number => colVersions.get(colName) ?? 0;
  const bumpVersions = (colName: string, id: string): void => {
    docVersions.set(docKey(colName, id), getDocVersion(colName, id) + 1);
    colVersions.set(colName, getColVersion(colName) + 1);
  };

  const getCol = (name: string): Map<string, DocumentData> => {
    let map = store.get(name);
    if (!map) {
      map = new Map();
      store.set(name, map);
    }
    return map;
  };

  const makeSnap = (colName: string, id: string) => {
    const data = getCol(colName).get(id);
    return {
      id,
      exists: data !== undefined,
      data: () => (data ? { ...data } : undefined),
    };
  };

  const applySet = (
    colName: string,
    docId: string,
    data: DocumentData,
    opts?: { merge?: boolean }
  ): void => {
    counts.writes += 1;
    const col = getCol(colName);
    if (opts?.merge && col.has(docId)) {
      col.set(docId, deepMergeMaps(col.get(docId)!, data));
    } else {
      col.set(docId, { ...data });
    }
    bumpVersions(colName, docId);
  };

  const executeQuery = (
    colName: string,
    filters: Array<{ field: string; op: string; value: unknown }>,
    orderField?: string,
    orderDir: "asc" | "desc" = "asc",
    limitNum?: number
  ) => {
    const docs: Array<{ id: string; exists: boolean; data: () => DocumentData }> = [];
    const toComparable = (val: unknown): number | string => {
      if (val instanceof Timestamp) return val.toMillis();
      if (val instanceof Date) return val.getTime();
      if (typeof val === "number" || typeof val === "string") return val;
      return String(val ?? "");
    };

    for (const [id, data] of getCol(colName).entries()) {
      let matches = true;
      for (const f of filters) {
        const actual = toComparable(data[f.field]);
        const expected = toComparable(f.value);
        if (f.op === "==" && actual !== expected) matches = false;
        if (f.op === ">=" && !(actual >= expected)) matches = false;
        if (f.op === "<=" && !(actual <= expected)) matches = false;
        if (f.op === ">" && !(actual > expected)) matches = false;
        if (f.op === "<" && !(actual < expected)) matches = false;
        if (!matches) break;
      }
      if (matches) {
        docs.push({ id, exists: true, data: () => ({ ...data }) });
      }
    }

    if (orderField) {
      docs.sort((a, b) => {
        const av = toComparable(a.data()[orderField]);
        const bv = toComparable(b.data()[orderField]);
        if (av === bv) return 0;
        const cmp = av < bv ? -1 : 1;
        return orderDir === "desc" ? -cmp : cmp;
      });
    }

    const sliced = limitNum !== undefined ? docs.slice(0, limitNum) : docs;
    counts.reads += sliced.length;
    counts.queries += 1;
    counts.collectionQueries[colName] = (counts.collectionQueries[colName] ?? 0) + 1;
    counts.collectionQueryDocs[colName] =
      (counts.collectionQueryDocs[colName] ?? 0) + sliced.length;
    return {
      empty: sliced.length === 0,
      size: sliced.length,
      docs: sliced,
    };
  };

  const buildQuery = (
    colName: string,
    filters: Array<{ field: string; op: string; value: unknown }> = [],
    orderField?: string,
    orderDir: "asc" | "desc" = "asc",
    limitNum?: number
  ) => {
    const queryObj = {
      __isQuery: true as const,
      __col: colName,
      where: (field: string, op: string, value: unknown) =>
        buildQuery(colName, [...filters, { field, op, value }], orderField, orderDir, limitNum),
      orderBy: (field: string, dir: "asc" | "desc" = "asc") =>
        buildQuery(colName, filters, field, dir, limitNum),
      limit: (n: number) => buildQuery(colName, filters, orderField, orderDir, n),
      get: async () => {
        await Promise.resolve();
        return executeQuery(colName, filters, orderField, orderDir, limitNum);
      },
    };
    return queryObj;
  };

  const db = {
    collection: (colName: string) => ({
      ...buildQuery(colName),
      doc: (docId: string) => ({
        __isDocRef: true as const,
        __col: colName,
        id: docId,
        get: async () => {
          await Promise.resolve();
          counts.reads += 1;
          return makeSnap(colName, docId);
        },
        set: async (data: DocumentData, opts?: { merge?: boolean }) => {
          await Promise.resolve();
          applySet(colName, docId, data, opts);
        },
      }),
    }),
    getAll: async (...refs: Array<{ __col: string; id: string }>) => {
      await Promise.resolve();
      counts.reads += refs.length;
      return refs.map((ref) => makeSnap(ref.__col, ref.id));
    },
    runTransaction: async <T>(
      updateFn: (tx: {
        get: (target: unknown) => Promise<unknown>;
        set: (
          ref: { __col: string; id: string },
          data: DocumentData,
          opts?: { merge?: boolean }
        ) => unknown;
      }) => Promise<T>
    ): Promise<T> => {
      counts.transactions += 1;
      const MAX_RETRIES = 10;

      for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
        const readDocVersions = new Map<string, number>();
        const readColVersions = new Map<string, number>();
        const bufferedWrites: Array<() => void> = [];
        let hasWritten = false;

        const tx = {
          get: async (target: unknown) => {
            if (hasWritten) {
              throw new Error(
                "Firestore transactions require all reads to be executed before all writes."
              );
            }
            const t = target as {
              __isDocRef?: boolean;
              __isQuery?: boolean;
              __col: string;
              id?: string;
              get: () => Promise<unknown>;
            };
            if (t.__isDocRef && typeof t.id === "string") {
              const key = docKey(t.__col, t.id);
              if (!readDocVersions.has(key)) {
                readDocVersions.set(key, getDocVersion(t.__col, t.id));
              }
              await Promise.resolve();
              counts.reads += 1;
              return makeSnap(t.__col, t.id);
            }
            if (t.__isQuery) {
              if (!readColVersions.has(t.__col)) {
                readColVersions.set(t.__col, getColVersion(t.__col));
              }
              return t.get();
            }
            throw new Error("Unsupported target passed to mock transaction.get");
          },
          set: (
            ref: { __col: string; id: string },
            data: DocumentData,
            opts?: { merge?: boolean }
          ) => {
            hasWritten = true;
            bufferedWrites.push(() => applySet(ref.__col, ref.id, data, opts));
            return tx;
          },
        };

        const result = await updateFn(tx);

        // Verify snapshot isolation before committing buffered writes
        let conflicted = false;
        for (const [key, version] of readDocVersions.entries()) {
          if ((docVersions.get(key) ?? 0) !== version) {
            conflicted = true;
            break;
          }
        }
        if (!conflicted) {
          for (const [colName, version] of readColVersions.entries()) {
            if (getColVersion(colName) !== version) {
              conflicted = true;
              break;
            }
          }
        }

        if (!conflicted) {
          for (const applyWrite of bufferedWrites) {
            applyWrite();
          }
          return result;
        }

        counts.transactionRetries += 1;
      }

      throw new Error("Mock Firestore transaction exceeded max retries due to contention.");
    },
  } as unknown as Firestore;

  return { db, store, counts, resetCounts };
}

function makeReading(
  deviceId: string,
  location: string,
  isoTime: string,
  overrides: Partial<AirQualityReading> = {}
): AirQualityReading {
  return {
    id: `${deviceId}_${Date.parse(isoTime)}`,
    device_id: deviceId,
    location,
    timestamp: isoTime,
    co2_ppm: 1000,
    temperature_c: 21.11,
    temperature_f: 70.0,
    humidity_percent: 45.0,
    pm1_0_ug_m3: 4,
    pm2_5_ug_m3: 8.0,
    pm10_0_ug_m3: 10,
    aqi_us: 33,
    aqi_category: "Good",
    particles_0_3um: 400,
    particles_0_5um: 100,
    particles_1_0um: 20,
    particles_2_5um: 3,
    particles_5_0um: 1,
    particles_10_0um: 0,
    ...overrides,
  };
}

function makeOutdoor(isoTime: string, overrides: Partial<OutdoorReading> = {}): OutdoorReading {
  return {
    id: `outdoor_${isoTime}`,
    timestamp: isoTime,
    location_label: "Home Outdoor",
    latitude: 37.7749,
    longitude: -122.4194,
    source: "open-meteo",
    temperature_c: 19.0,
    temperature_f: 66.2,
    apparent_temperature_f: 65.0,
    humidity_percent: 48.0,
    wind_speed_mph: 6.0,
    weather_code: 1,
    weather_description: "Mainly clear",
    pm2_5_ug_m3: 4.5,
    pm10_0_ug_m3: 9.0,
    us_aqi: 19,
    us_aqi_category: "Good",
    ozone_ug_m3: 32,
    nitrogen_dioxide_ug_m3: 8,
    ...overrides,
  };
}

function makeSyntheticEvaluatedExperiment(
  overrides: Partial<ExperimentRecord> = {}
): ExperimentRecord {
  return {
    id: "exp_syn_1",
    action_type: "crack_window",
    custom_label: null,
    device_id: "feather-s3-01",
    location: "master-bedroom",
    started_at: "2026-11-27T12:00:00.000Z",
    ended_at: "2026-11-27T12:10:00.000Z",
    duration_minutes: 10,
    notes: null,
    status: "evaluated",
    source: "dashboard",
    outdoor_snapshot: null,
    energy_tax_tier: "free",
    evaluation: {
      baseline: {
        sample_count: 3,
        co2_ppm: 1200,
        pm2_5_ug_m3: 10,
        temperature_f: 70,
        humidity_percent: 45,
      },
      post_settle: {
        sample_count: 3,
        co2_ppm: 900,
        pm2_5_ug_m3: 8,
        temperature_f: 68.5,
        humidity_percent: 43,
      },
      co2_delta_ppm: -300,
      co2_rate_ppm_per_min: -30,
      pm2_5_delta_ug_m3: -2,
      temp_delta_f: -1.5,
      humidity_delta_percent: -2,
      cross_room_deltas: [],
      evaluated_at: "2026-11-27T12:30:00.000Z",
    },
    created_at: "2026-11-27T12:00:00.000Z",
    created_by: "owner",
    updated_at: "2026-11-27T12:30:00.000Z",
    ...overrides,
  };
}

async function testPureHelpersAndPlaybookRanking(): Promise<void> {
  assert.equal(computeMedian([]), 0);
  assert.equal(computeMedian([10]), 10);
  assert.equal(computeMedian([30, 10, 20]), 20);
  assert.equal(computeMedian([40, 10, 30, 20]), 25);
  assert.equal(computeMean([10, 20, 30]), 20);

  assert.equal(computeMetricSnapshot([]), null);
  const snap = computeMetricSnapshot([
    makeReading("d1", "room", "2026-11-27T10:00:00.000Z", {
      co2_ppm: 1000,
      pm2_5_ug_m3: 10,
      temperature_f: 70,
      humidity_percent: 44,
    }),
    makeReading("d1", "room", "2026-11-27T10:05:00.000Z", {
      co2_ppm: 1100,
      pm2_5_ug_m3: 14,
      temperature_f: 71,
      humidity_percent: 46,
    }),
  ]);
  assert.ok(snap);
  assert.equal(snap.sample_count, 2);
  assert.equal(snap.co2_ppm, 1050);
  assert.equal(snap.pm2_5_ug_m3, 12);
  assert.equal(snap.temperature_f, 70.5);
  assert.equal(snap.humidity_percent, 45);

  // Build synthetic evaluated experiments across tiers, confidence levels, and statuses
  const exps: ExperimentRecord[] = [
    makeSyntheticEvaluatedExperiment({
      id: "e1",
      evaluation: {
        ...makeSyntheticEvaluatedExperiment().evaluation!,
        co2_delta_ppm: -200,
        co2_rate_ppm_per_min: -20,
      },
    }),
    makeSyntheticEvaluatedExperiment({
      id: "e2",
      evaluation: {
        ...makeSyntheticEvaluatedExperiment().evaluation!,
        co2_delta_ppm: -300,
        co2_rate_ppm_per_min: -30,
      },
    }),
    makeSyntheticEvaluatedExperiment({
      id: "e3",
      ended_at: "2026-11-27T14:10:00.000Z",
      evaluation: {
        ...makeSyntheticEvaluatedExperiment().evaluation!,
        co2_delta_ppm: -700, // outlier pushes mean to -400 while median stays -300
        co2_rate_ppm_per_min: -70,
      },
    }),
    // HEPA purifier (6 samples -> high confidence, strong PM2.5 reduction)
    ...Array.from({ length: 6 }, (_, i) =>
      makeSyntheticEvaluatedExperiment({
        id: `hepa_${i}`,
        action_type: "hepa_purifier",
        energy_tax_tier: "high",
        evaluation: {
          ...makeSyntheticEvaluatedExperiment().evaluation!,
          co2_delta_ppm: 0,
          co2_rate_ppm_per_min: 0,
          pm2_5_delta_ug_m3: -18,
          temp_delta_f: 0.1,
          humidity_delta_percent: 0,
        },
      })
    ),
    // Other location entry
    makeSyntheticEvaluatedExperiment({
      id: "other_loc",
      location: "kitchen-living",
      action_type: "cross_ventilate",
      energy_tax_tier: "free",
      evaluation: {
        ...makeSyntheticEvaluatedExperiment().evaluation!,
        co2_delta_ppm: -650,
        co2_rate_ppm_per_min: -65,
      },
    }),
    // Ignored: insufficient_data, dismissed, pending_evaluation
    makeSyntheticEvaluatedExperiment({
      id: "ignored_insufficient",
      evaluation: {
        ...makeSyntheticEvaluatedExperiment().evaluation!,
        insufficient_data: true,
      },
    }),
    makeSyntheticEvaluatedExperiment({
      id: "ignored_dismissed",
      status: "dismissed",
    }),
    makeSyntheticEvaluatedExperiment({
      id: "ignored_pending",
      status: "pending_evaluation",
      evaluation: null,
    }),
  ];

  const playbook = computePlaybookFromExperiments(exps, new Date("2026-11-27T15:00:00.000Z"));
  assert.equal(playbook.evaluated_experiment_count, 10);
  assert.equal(playbook.entries.length, 3);

  const crackFree = playbook.entries.find(
    (e) => e.location === "master-bedroom" && e.action_type === "crack_window"
  );
  assert.ok(crackFree);
  assert.equal(crackFree.sample_count, 3);
  assert.equal(crackFree.confidence, "medium");
  assert.equal(crackFree.co2_delta_ppm, -300);
  assert.equal(crackFree.co2_delta_mean_ppm, -400);
  assert.equal(crackFree.last_observed_at, "2026-11-27T14:10:00.000Z");

  const hepaHigh = playbook.entries.find((e) => e.action_type === "hepa_purifier");
  assert.ok(hepaHigh);
  assert.equal(hepaHigh.confidence, "high");

  const otherLoc = playbook.entries.find((e) => e.location === "kitchen-living");
  assert.ok(otherLoc);
  assert.equal(otherLoc.confidence, "low");

  const rankedCo2 = rankPlaybookRecommendations(playbook, {
    location: "master-bedroom",
    energy_tax_tier: "free",
    primary_goal: "lower_co2",
  });
  assert.equal(rankedCo2[0].entry.action_type, "crack_window");
  assert.equal(rankedCo2[0].match_quality, "exact_tier");
  assert.equal(rankedCo2[1].entry.action_type, "hepa_purifier");
  assert.equal(rankedCo2[1].match_quality, "same_location");
  assert.equal(rankedCo2[2].entry.location, "kitchen-living");
  assert.equal(rankedCo2[2].match_quality, "other_location");

  const rankedPm = rankPlaybookRecommendations(playbook, {
    location: "master-bedroom",
    primary_goal: "lower_pm2_5",
  });
  assert.equal(rankedPm[0].entry.action_type, "hepa_purifier");
}

async function testCrudEvaluationAndCrossRoomRollups(): Promise<void> {
  const { db, store } = createMockExperimentsFirestore();

  // Seed device status and outdoor baseline
  await db.collection(DEVICES_COLLECTION).doc("feather-s3-01").set({
    device_id: "feather-s3-01",
    location: "master-bedroom",
    latest_reading: {
      co2_ppm: 1250,
      temperature_f: 70.0,
      humidity_percent: 45.0,
      pm2_5_ug_m3: 8.0,
      aqi_us: 33,
      aqi_category: "Good",
    },
  });

  await db
    .collection(OUTDOOR_READINGS_COLLECTION)
    .doc("outdoor_now")
    .set({
      ...makeOutdoor("2026-11-27T15:00:00.000Z"),
      timestamp: Timestamp.fromDate(new Date("2026-11-27T15:00:00.000Z")),
    });

  const nowCreate = new Date("2026-11-27T15:05:00.000Z");

  // 1. Active experiment creation with auto-resolved location & outdoor energy tax
  const activeExp = await createExperiment(
    {
      action_type: "crack_window",
      device_id: "feather-s3-01",
      notes: "Cracked bedroom window 2 inches",
      source: "dashboard",
      created_by: "user@example.com",
      now: nowCreate,
    },
    db
  );
  assert.equal(activeExp.status, "active");
  assert.equal(activeExp.location, "master-bedroom");
  assert.equal(activeExp.ended_at, null);
  assert.ok(activeExp.outdoor_snapshot);
  assert.equal(activeExp.energy_tax_tier, "free");

  const fetched = await getExperiment(activeExp.id, db);
  assert.ok(fetched);
  assert.equal(fetched.id, activeExp.id);

  // 2. Finish active experiment before 20m settle window -> remains pending_evaluation
  const endedAtIso = "2026-11-27T15:15:00.000Z";
  const pendingExp = await updateExperiment(
    activeExp.id,
    {
      ended_at: endedAtIso,
      now: new Date("2026-11-27T15:20:00.000Z"),
    },
    db
  );
  assert.ok(pendingExp);
  assert.equal(pendingExp.status, "pending_evaluation");
  assert.equal(pendingExp.duration_minutes, 10);
  assert.equal(pendingExp.evaluation, null);

  // Pre-settle guard check on direct evaluateExperimentOutcome
  const stillPending = await evaluateExperimentOutcome(activeExp.id, {
    db,
    now: new Date("2026-11-27T15:30:00.000Z"),
  });
  assert.ok(stillPending);
  assert.equal(stillPending.status, "pending_evaluation");
  assert.equal(stillPending.evaluation, null);

  // 3. Seed daily_rollups for target (feather-s3-01) and sibling (feather-s3-02)
  const preSamples = [
    { ts: "2026-11-27T14:52:00.000Z", co2: 1200, pm: 10, tf: 70.0, rh: 46.0 },
    { ts: "2026-11-27T14:57:00.000Z", co2: 1250, pm: 10, tf: 70.0, rh: 46.0 },
    { ts: "2026-11-27T15:02:00.000Z", co2: 1300, pm: 10, tf: 70.0, rh: 46.0 },
  ];
  const postSamples = [
    { ts: "2026-11-27T15:17:00.000Z", co2: 880, pm: 6, tf: 68.0, rh: 44.0 },
    { ts: "2026-11-27T15:22:00.000Z", co2: 850, pm: 6, tf: 68.0, rh: 44.0 },
    { ts: "2026-11-27T15:27:00.000Z", co2: 820, pm: 6, tf: 68.0, rh: 44.0 },
  ];
  for (const s of [...preSamples, ...postSamples]) {
    await appendIndoorRollupSample(
      makeReading("feather-s3-01", "master-bedroom", s.ts, {
        co2_ppm: s.co2,
        pm2_5_ug_m3: s.pm,
        temperature_f: s.tf,
        humidity_percent: s.rh,
      }),
      db
    );
  }
  await appendIndoorRollupSample(
    makeReading("feather-s3-02", "kitchen-living", "2026-11-27T14:55:00.000Z", {
      co2_ppm: 800,
      pm2_5_ug_m3: 8,
      temperature_f: 71.0,
      humidity_percent: 45.0,
    }),
    db
  );
  await appendIndoorRollupSample(
    makeReading("feather-s3-02", "kitchen-living", "2026-11-27T15:25:00.000Z", {
      co2_ppm: 760,
      pm2_5_ug_m3: 7,
      temperature_f: 70.5,
      humidity_percent: 44.5,
    }),
    db
  );

  // Evaluate once 20m post-settle window has elapsed
  const evaluated = await evaluateExperimentOutcome(activeExp.id, {
    db,
    now: new Date("2026-11-27T15:36:00.000Z"),
  });
  assert.ok(evaluated);
  assert.equal(evaluated.status, "evaluated");
  assert.ok(evaluated.evaluation);
  assert.equal(evaluated.evaluation.insufficient_data, undefined);
  assert.equal(evaluated.evaluation.baseline.sample_count, 3);
  assert.equal(evaluated.evaluation.post_settle.sample_count, 3);
  assert.equal(evaluated.evaluation.co2_delta_ppm, -400);
  assert.equal(evaluated.evaluation.co2_rate_ppm_per_min, -40);
  assert.equal(evaluated.evaluation.pm2_5_delta_ug_m3, -4);
  assert.equal(evaluated.evaluation.temp_delta_f, -2);
  assert.equal(evaluated.evaluation.humidity_delta_percent, -2);
  assert.equal(evaluated.evaluation.cross_room_deltas.length, 1);
  assert.equal(evaluated.evaluation.cross_room_deltas[0].device_id, "feather-s3-02");
  assert.equal(evaluated.evaluation.cross_room_deltas[0].co2_delta_ppm, -40);

  // Confirm house_playbook/summary was automatically populated
  const playbook = await getHousePlaybook(db);
  assert.equal(playbook.evaluated_experiment_count, 1);
  assert.equal(playbook.entries.length, 1);
  assert.equal(playbook.entries[0].co2_delta_ppm, -400);
  assert.ok(store.get(HOUSE_PLAYBOOK_COLLECTION)?.has(HOUSE_PLAYBOOK_SUMMARY_DOC_ID));

  // 4. Retroactive experiment created with duration_minutes, auto-backfilling outdoor from outdoor_daily_rollups
  await appendOutdoorRollupSample(
    makeOutdoor("2026-11-26T12:00:00.000Z", {
      temperature_f: 88.0,
      humidity_percent: 72.0,
    }),
    db
  );
  await appendIndoorRollupSample(
    makeReading("feather-s3-01", "master-bedroom", "2026-11-26T11:50:00.000Z", {
      co2_ppm: 1400,
      temperature_f: 72.0,
      humidity_percent: 45.0,
    }),
    db
  );
  await appendIndoorRollupSample(
    makeReading("feather-s3-01", "master-bedroom", "2026-11-26T12:20:00.000Z", {
      co2_ppm: 1000,
      temperature_f: 74.0,
      humidity_percent: 51.0,
    }),
    db
  );

  const retroExp = await createExperiment(
    {
      action_type: "cross_ventilate",
      device_id: "feather-s3-01",
      started_at: "2026-11-26T12:00:00.000Z",
      duration_minutes: 10,
      source: "mcp",
      now: new Date("2026-11-27T15:40:00.000Z"),
    },
    db
  );
  assert.equal(retroExp.status, "evaluated");
  assert.equal(retroExp.ended_at, "2026-11-26T12:10:00.000Z");
  assert.equal(retroExp.energy_tax_tier, "high");
  assert.equal(retroExp.evaluation?.co2_delta_ppm, -400);

  // 5. Insufficient-data experiment marks insufficient_data=true and stays out of playbook
  const noDataExp = await createExperiment(
    {
      action_type: "open_door",
      device_id: "feather-s3-01",
      started_at: "2026-11-25T10:00:00.000Z",
      duration_minutes: 15,
      now: new Date("2026-11-27T15:40:00.000Z"),
    },
    db
  );
  assert.equal(noDataExp.status, "evaluated");
  assert.equal(noDataExp.evaluation?.insufficient_data, true);

  const playbookAfterNoData = await getHousePlaybook(db);
  assert.equal(playbookAfterNoData.evaluated_experiment_count, 2);

  // 6. Unlabeled experiment labeling + dismissing evaluated experiment rebuilds playbook
  const unlabeled = await createExperiment(
    {
      action_type: "custom",
      device_id: "feather-s3-01",
      started_at: "2026-11-27T15:30:00.000Z",
      ended_at: "2026-11-27T15:35:00.000Z",
      status: "unlabeled",
      source: "auto_detected",
      evaluate_if_ready: false,
      now: new Date("2026-11-27T15:35:00.000Z"),
    },
    db
  );
  assert.equal(unlabeled.status, "unlabeled");

  const labeled = await updateExperiment(
    unlabeled.id,
    {
      action_type: "hepa_purifier",
      evaluate_if_ready: false,
      now: new Date("2026-11-27T15:36:00.000Z"),
    },
    db
  );
  assert.equal(labeled?.status, "pending_evaluation");

  // Dismissing activeExp removes it from house_playbook/summary
  const dismissed = await updateExperiment(
    activeExp.id,
    { status: "dismissed", now: new Date("2026-11-27T15:45:00.000Z") },
    db
  );
  assert.equal(dismissed?.status, "dismissed");
  const playbookAfterDismiss = await getHousePlaybook(db);
  assert.equal(playbookAfterDismiss.evaluated_experiment_count, 1);
  assert.equal(playbookAfterDismiss.entries.length, 1);
  assert.equal(playbookAfterDismiss.entries[0].action_type, "cross_ventilate");

  // List & filtering checks
  const allList = await listExperiments({ limit: 10 }, db);
  assert.equal(allList.length, 4);
  assert.ok(store.get(EXPERIMENTS_COLLECTION)?.size === 4);

  const pendingOnly = await listExperiments({ status: "pending_evaluation" }, db);
  assert.equal(pendingOnly.length, 1);
  assert.equal(pendingOnly[0].id, unlabeled.id);

  // Invalid end < start rejected
  await assert.rejects(
    createExperiment(
      {
        action_type: "crack_window",
        device_id: "feather-s3-01",
        started_at: "2026-11-27T12:00:00.000Z",
        ended_at: "2026-11-27T11:55:00.000Z",
      },
      db
    ),
    /greater than or equal/
  );
}

async function testAutoDetectionAndOpportunisticFinalizer(): Promise<void> {
  const { db, store } = createMockExperimentsFirestore();

  await db.collection(DEVICES_COLLECTION).doc("feather-s3-01").set({
    device_id: "feather-s3-01",
    location: "master-bedroom",
    latest_reading: {
      co2_ppm: 1200,
      temperature_f: 70.0,
      humidity_percent: 45.0,
      pm2_5_ug_m3: 5.0,
      aqi_us: 21,
      aqi_category: "Good",
    },
  });

  // Pure evaluateStepChange checks
  const outOfOrder = evaluateStepChange(
    {
      device_id: "feather-s3-01",
      last_timestamp: "2026-11-27T10:05:00.000Z",
      last_co2_ppm: 1200,
      last_pm2_5_ug_m3: 5,
      last_detected_at: null,
    },
    {
      device_id: "feather-s3-01",
      location: "master-bedroom",
      timestamp: "2026-11-27T10:05:00.000Z",
      co2_ppm: 900,
      pm2_5_ug_m3: 5,
    }
  );
  assert.equal(outOfOrder.triggered, false);
  assert.equal(outOfOrder.reason, "out_of_order_or_duplicate");

  // 1. Baseline initialization on first reading
  const initRes = await detectUnlabeledEventCandidate(
    {
      device_id: "feather-s3-01",
      location: "master-bedroom",
      timestamp: "2026-11-27T10:00:00.000Z",
      co2_ppm: 1200,
      pm2_5_ug_m3: 5.0,
    },
    { db, now: new Date("2026-11-27T10:00:00.000Z") }
  );
  assert.equal(initRes.detected, false);
  assert.equal(initRes.reason, "initialized_baseline");
  assert.ok(store.get(EXPERIMENT_DETECTOR_STATE_COLLECTION)?.has("feather-s3-01"));

  // 2. Normal small drift (+40 ppm, +2 ug/m3) does NOT trigger
  const driftRes = await detectUnlabeledEventCandidate(
    {
      device_id: "feather-s3-01",
      location: "master-bedroom",
      timestamp: "2026-11-27T10:05:00.000Z",
      co2_ppm: 1240,
      pm2_5_ug_m3: 7.0,
    },
    { db, now: new Date("2026-11-27T10:05:00.000Z") }
  );
  assert.equal(driftRes.detected, false);
  assert.equal(driftRes.reason, "below_threshold");

  // 3. Sharp CO2 drop (-220 ppm over 5 min) creates an unlabeled candidate
  const co2DropRes = await detectUnlabeledEventCandidate(
    {
      device_id: "feather-s3-01",
      location: "master-bedroom",
      timestamp: "2026-11-27T10:10:00.000Z",
      co2_ppm: 1020,
      pm2_5_ug_m3: 7.0,
    },
    { db, now: new Date("2026-11-27T10:10:00.000Z") }
  );
  assert.equal(co2DropRes.detected, true);
  assert.equal(co2DropRes.reason, "candidate_created");
  assert.equal(co2DropRes.co2_delta_ppm, -220);
  assert.ok(co2DropRes.experiment);
  assert.equal(co2DropRes.experiment.status, "unlabeled");
  assert.equal(co2DropRes.experiment.source, "auto_detected");
  assert.equal(co2DropRes.experiment.started_at, "2026-11-27T10:05:00.000Z");
  assert.equal(co2DropRes.experiment.ended_at, "2026-11-27T10:10:00.000Z");
  assert.match(co2DropRes.experiment.notes ?? "", /CO₂ drop of -220 ppm/);

  // 4. 30-minute cooldown suppresses a second sharp jump 10 min later
  const cooldownRes = await detectUnlabeledEventCandidate(
    {
      device_id: "feather-s3-01",
      location: "master-bedroom",
      timestamp: "2026-11-27T10:20:00.000Z",
      co2_ppm: 780,
      pm2_5_ug_m3: 7.0,
    },
    { db, now: new Date("2026-11-27T10:20:00.000Z") }
  );
  assert.equal(cooldownRes.detected, false);
  assert.equal(cooldownRes.reason, "cooldown_active");

  // 5. Gap > 15 min (e.g., 25 min since 10:20) does NOT trigger
  const gapRes = await detectUnlabeledEventCandidate(
    {
      device_id: "feather-s3-01",
      location: "master-bedroom",
      timestamp: "2026-11-27T10:45:00.000Z",
      co2_ppm: 1200,
      pm2_5_ug_m3: 7.0,
    },
    { db, now: new Date("2026-11-27T10:45:00.000Z") }
  );
  assert.equal(gapRes.detected, false);
  assert.equal(gapRes.reason, "gap_too_large");

  // 6. Sharp PM2.5 spike (+25 ug/m3 over 5 min) triggers after cooldown expires
  const pmSpikeRes = await detectUnlabeledEventCandidate(
    {
      device_id: "feather-s3-01",
      location: "master-bedroom",
      timestamp: "2026-11-27T10:50:00.000Z",
      co2_ppm: 1220,
      pm2_5_ug_m3: 32.0,
    },
    { db, now: new Date("2026-11-27T10:50:00.000Z") }
  );
  assert.equal(pmSpikeRes.detected, true);
  assert.equal(pmSpikeRes.reason, "candidate_created");
  assert.equal(pmSpikeRes.pm2_5_delta_ug_m3, 25);
  assert.match(pmSpikeRes.experiment?.notes ?? "", /PM2\.5 spike of \+25\.0/);

  // 7. Overlap suppression: active experiment suppresses, dismissed does NOT
  const { db: dbOverlap } = createMockExperimentsFirestore();
  await detectUnlabeledEventCandidate(
    {
      device_id: "feather-s3-01",
      location: "master-bedroom",
      timestamp: "2026-11-27T12:00:00.000Z",
      co2_ppm: 1300,
      pm2_5_ug_m3: 5.0,
    },
    { db: dbOverlap, now: new Date("2026-11-27T12:00:00.000Z") }
  );
  const dismissedExp = await createExperiment(
    {
      action_type: "crack_window",
      device_id: "feather-s3-01",
      location: "master-bedroom",
      started_at: "2026-11-27T12:00:00.000Z",
      ended_at: "2026-11-27T12:05:00.000Z",
      evaluate_if_ready: false,
      now: new Date("2026-11-27T12:05:00.000Z"),
    },
    dbOverlap
  );
  await updateExperiment(
    dismissedExp.id,
    { status: "dismissed", now: new Date("2026-11-27T12:05:00.000Z") },
    dbOverlap
  );
  // Dismissed experiment should NOT suppress detection
  const afterDismissedRes = await detectUnlabeledEventCandidate(
    {
      device_id: "feather-s3-01",
      location: "master-bedroom",
      timestamp: "2026-11-27T12:05:00.000Z",
      co2_ppm: 1050,
      pm2_5_ug_m3: 5.0,
    },
    { db: dbOverlap, now: new Date("2026-11-27T12:05:00.000Z") }
  );
  assert.equal(afterDismissedRes.detected, true);

  // Active experiment suppresses detection once cooldown clears
  await createExperiment(
    {
      action_type: "cross_ventilate",
      device_id: "feather-s3-01",
      location: "master-bedroom",
      started_at: "2026-11-27T12:40:00.000Z",
      now: new Date("2026-11-27T12:40:00.000Z"),
    },
    dbOverlap
  );
  await detectUnlabeledEventCandidate(
    {
      device_id: "feather-s3-01",
      location: "master-bedroom",
      timestamp: "2026-11-27T12:40:00.000Z",
      co2_ppm: 1350,
      pm2_5_ug_m3: 5.0,
    },
    { db: dbOverlap, now: new Date("2026-11-27T12:40:00.000Z") }
  );
  const suppressedByActive = await detectUnlabeledEventCandidate(
    {
      device_id: "feather-s3-01",
      location: "master-bedroom",
      timestamp: "2026-11-27T12:45:00.000Z",
      co2_ppm: 950,
      pm2_5_ug_m3: 5.0,
    },
    { db: dbOverlap, now: new Date("2026-11-27T12:45:00.000Z") }
  );
  assert.equal(suppressedByActive.detected, false);
  assert.equal(suppressedByActive.reason, "overlapping_experiment");

  // 8. finalizeDuePendingExperiments & processReadingForExperiments
  const { db: dbFin } = createMockExperimentsFirestore();
  await appendIndoorRollupSample(
    makeReading("feather-s3-01", "master-bedroom", "2026-11-27T13:50:00.000Z", {
      co2_ppm: 1300,
    }),
    dbFin
  );
  await appendIndoorRollupSample(
    makeReading("feather-s3-01", "master-bedroom", "2026-11-27T14:25:00.000Z", {
      co2_ppm: 950,
    }),
    dbFin
  );

  const dueExp = await createExperiment(
    {
      action_type: "crack_window",
      device_id: "feather-s3-01",
      location: "master-bedroom",
      started_at: "2026-11-27T14:00:00.000Z",
      ended_at: "2026-11-27T14:10:00.000Z",
      evaluate_if_ready: false,
      now: new Date("2026-11-27T14:10:00.000Z"),
    },
    dbFin
  );
  const notDueExp = await createExperiment(
    {
      action_type: "open_door",
      device_id: "feather-s3-01",
      location: "master-bedroom",
      started_at: "2026-11-27T14:20:00.000Z",
      ended_at: "2026-11-27T14:25:00.000Z",
      evaluate_if_ready: false,
      now: new Date("2026-11-27T14:25:00.000Z"),
    },
    dbFin
  );

  // At 14:32: dueExp (ended 14:10 + 20m = 14:30) finalizes; notDueExp (14:25 + 20m = 14:45) stays pending
  const processRes = await processReadingForExperiments(
    {
      device_id: "feather-s3-01",
      location: "master-bedroom",
      timestamp: Timestamp.fromDate(new Date("2026-11-27T14:32:00.000Z")),
      co2_ppm: 940,
      pm2_5_ug_m3: 8,
    },
    { db: dbFin, now: new Date("2026-11-27T14:32:00.000Z") }
  );
  assert.deepEqual(processRes.finalized_ids, [dueExp.id]);
  assert.equal(processRes.detection.reason, "initialized_baseline");

  const dueAfter = await getExperiment(dueExp.id, dbFin);
  const notDueAfter = await getExperiment(notDueExp.id, dbFin);
  assert.equal(dueAfter?.status, "evaluated");
  assert.equal(dueAfter?.evaluation?.co2_delta_ppm, -350);
  assert.equal(notDueAfter?.status, "pending_evaluation");

  const playbook = await getHousePlaybook(dbFin);
  assert.equal(playbook.evaluated_experiment_count, 1);
  assert.equal(playbook.entries.length, 1);

  const noneDue = await finalizeDuePendingExperiments({
    db: dbFin,
    now: new Date("2026-11-27T14:40:00.000Z"),
  });
  assert.deepEqual(noneDue, []);
}

async function testTransactionalRmwAndConcurrency(): Promise<void> {
  // 1. Concurrent PATCHes to distinct fields on the same experiment must NOT clobber each other
  const { db, counts } = createMockExperimentsFirestore();
  const exp = await createExperiment(
    {
      action_type: "crack_window",
      device_id: "feather-s3-01",
      location: "master-bedroom",
      started_at: "2026-11-27T10:00:00.000Z",
      now: new Date("2026-11-27T10:00:00.000Z"),
    },
    db
  );

  const [patchA, patchB] = await Promise.all([
    updateExperiment(
      exp.id,
      { notes: "Cracked north window 3 inches", now: new Date("2026-11-27T10:02:00.000Z") },
      db
    ),
    updateExperiment(
      exp.id,
      { custom_label: "North window test", now: new Date("2026-11-27T10:02:01.000Z") },
      db
    ),
  ]);
  assert.ok(patchA && patchB);
  assert.ok(counts.transactionRetries >= 1, "Expected concurrent PATCHes to trigger transaction retry");
  const mergedExp = await getExperiment(exp.id, db);
  assert.equal(mergedExp?.notes, "Cracked north window 3 inches");
  assert.equal(mergedExp?.custom_label, "North window test");

  // 2. Concurrent duplicate reading delivery on sharp step change must create EXACTLY ONE unlabeled candidate
  const { db: dbDetect, store: detectStore } = createMockExperimentsFirestore();
  await detectUnlabeledEventCandidate(
    {
      device_id: "feather-s3-01",
      location: "master-bedroom",
      timestamp: "2026-11-27T11:00:00.000Z",
      co2_ppm: 1300,
      pm2_5_ug_m3: 6.0,
    },
    { db: dbDetect, now: new Date("2026-11-27T11:00:00.000Z") }
  );

  const sharpReading = {
    device_id: "feather-s3-01",
    location: "master-bedroom",
    timestamp: "2026-11-27T11:05:00.000Z",
    co2_ppm: 1000,
    pm2_5_ug_m3: 6.0,
  };
  const [det1, det2] = await Promise.all([
    detectUnlabeledEventCandidate(sharpReading, {
      db: dbDetect,
      now: new Date("2026-11-27T11:05:00.000Z"),
    }),
    detectUnlabeledEventCandidate(sharpReading, {
      db: dbDetect,
      now: new Date("2026-11-27T11:05:00.000Z"),
    }),
  ]);
  const createdCount = [det1, det2].filter((r) => r.detected).length;
  assert.equal(createdCount, 1, "Concurrent duplicate step readings must create exactly 1 candidate");
  assert.equal(
    detectStore.get(EXPERIMENTS_COLLECTION)?.size ?? 0,
    1,
    "Store must contain exactly 1 unlabeled candidate"
  );
  const loser = det1.detected ? det2 : det1;
  assert.equal(loser.reason, "out_of_order_or_duplicate");

  // 3. Concurrent out-of-order readings must NEVER regress last_timestamp
  const [newerRes, olderRes] = await Promise.all([
    detectUnlabeledEventCandidate(
      {
        device_id: "feather-s3-01",
        location: "master-bedroom",
        timestamp: "2026-11-27T11:15:00.000Z",
        co2_ppm: 980,
        pm2_5_ug_m3: 6.0,
      },
      { db: dbDetect, now: new Date("2026-11-27T11:15:00.000Z") }
    ),
    detectUnlabeledEventCandidate(
      {
        device_id: "feather-s3-01",
        location: "master-bedroom",
        timestamp: "2026-11-27T11:10:00.000Z",
        co2_ppm: 990,
        pm2_5_ug_m3: 6.0,
      },
      { db: dbDetect, now: new Date("2026-11-27T11:10:00.000Z") }
    ),
  ]);
  assert.ok(newerRes && olderRes);
  const stateDoc = detectStore.get(EXPERIMENT_DETECTOR_STATE_COLLECTION)?.get("feather-s3-01");
  assert.ok(stateDoc);
  const storedLastTs = (stateDoc.last_timestamp as Timestamp).toDate().toISOString();
  assert.equal(
    storedLastTs,
    "2026-11-27T11:15:00.000Z",
    "Detector last_timestamp must never regress to an older reading"
  );

  // 4. Concurrent evaluation + concurrent finalize + concurrent PATCH must not double-evaluate or clobber edits
  const { db: dbEval, counts: evalCounts, resetCounts: resetEvalCounts } =
    createMockExperimentsFirestore();
  await appendIndoorRollupSample(
    makeReading("feather-s3-01", "master-bedroom", "2026-11-27T13:50:00.000Z", { co2_ppm: 1300 }),
    dbEval
  );
  await appendIndoorRollupSample(
    makeReading("feather-s3-01", "master-bedroom", "2026-11-27T14:25:00.000Z", { co2_ppm: 900 }),
    dbEval
  );
  const pendingExp = await createExperiment(
    {
      action_type: "crack_window",
      device_id: "feather-s3-01",
      location: "master-bedroom",
      started_at: "2026-11-27T14:00:00.000Z",
      ended_at: "2026-11-27T14:10:00.000Z",
      evaluate_if_ready: false,
      now: new Date("2026-11-27T14:10:00.000Z"),
    },
    dbEval
  );

  const [fin1, fin2, patchNotes] = await Promise.all([
    finalizeDuePendingExperiments({ db: dbEval, now: new Date("2026-11-27T14:35:00.000Z") }),
    finalizeDuePendingExperiments({ db: dbEval, now: new Date("2026-11-27T14:35:01.000Z") }),
    updateExperiment(
      pendingExp.id,
      { notes: "Observed strong breeze", evaluate_if_ready: false, now: new Date("2026-11-27T14:35:00.000Z") },
      dbEval
    ),
  ]);
  assert.ok(patchNotes);
  const totalFinalized = fin1.length + fin2.length;
  assert.equal(
    totalFinalized,
    1,
    "Concurrent finalizeDuePendingExperiments must finalize the experiment exactly once"
  );
  const finalExp = await getExperiment(pendingExp.id, dbEval);
  assert.equal(finalExp?.status, "evaluated");
  assert.equal(finalExp?.evaluation?.co2_delta_ppm, -400);
  assert.equal(
    finalExp?.notes,
    "Observed strong breeze",
    "Concurrent PATCH notes must not be clobbered by evaluation commit"
  );

  // Re-calling evaluateExperimentOutcome without force on an already-evaluated experiment must be a no-op
  resetEvalCounts();
  const noopEval = await evaluateExperimentOutcome(pendingExp.id, {
    db: dbEval,
    now: new Date("2026-11-27T14:50:00.000Z"),
  });
  assert.equal(noopEval?.status, "evaluated");
  assert.equal(
    evalCounts.writes,
    0,
    "evaluateExperimentOutcome without force must not re-write an already-evaluated experiment"
  );

  // 5. Concurrent rebuildHousePlaybook must not regress updated_at or clobber newer data
  const [pbOlder, pbNewer] = await Promise.all([
    rebuildHousePlaybook(dbEval, new Date("2026-11-27T14:40:00.000Z")),
    rebuildHousePlaybook(dbEval, new Date("2026-11-27T15:00:00.000Z")),
  ]);
  assert.ok(pbOlder && pbNewer);
  const finalPb = await getHousePlaybook(dbEval);
  assert.equal(finalPb.evaluated_experiment_count, 1);
  assert.equal(
    finalPb.updated_at,
    "2026-11-27T15:00:00.000Z",
    "Playbook updated_at must not regress under concurrent rebuilds"
  );

  // 6. Dismissed experiment must not be overwritten by non-forced evaluateExperimentOutcome
  const toDismiss = await createExperiment(
    {
      action_type: "open_door",
      device_id: "feather-s3-01",
      location: "master-bedroom",
      started_at: "2026-11-27T15:00:00.000Z",
      ended_at: "2026-11-27T15:10:00.000Z",
      evaluate_if_ready: false,
      now: new Date("2026-11-27T15:10:00.000Z"),
    },
    dbEval
  );
  await updateExperiment(
    toDismiss.id,
    { status: "dismissed", now: new Date("2026-11-27T15:11:00.000Z") },
    dbEval
  );
  resetEvalCounts();
  const afterDismissEval = await evaluateExperimentOutcome(toDismiss.id, {
    db: dbEval,
    now: new Date("2026-11-27T16:00:00.000Z"),
  });
  assert.equal(afterDismissEval?.status, "dismissed");
  assert.equal(evalCounts.writes, 0);
}

async function testTwoWindowLongMultiRoomEvaluation(): Promise<void> {
  const { db } = createMockExperimentsFirestore();

  // 6-hour overnight experiment (00:00 -> 06:00) across 3 rooms.
  // Seed 3 exact pre-baseline samples and 4 exact post-settle samples per room,
  // PLUS 720 middle-window samples (240 per room > MAX_HISTORY_LIMIT=500) that
  // would previously trigger whole-window downsampling and drop pre/post samples.
  const devices = [
    { id: "feather-s3-01", location: "master-bedroom", preCo2: 1400, postCo2: 800, prePm: 12, postPm: 4 },
    { id: "feather-s3-02", location: "kitchen-living", preCo2: 900, postCo2: 750, prePm: 10, postPm: 6 },
    { id: "feather-s3-03", location: "home-office", preCo2: 1100, postCo2: 850, prePm: 9, postPm: 5 },
  ];

  const startMs = Date.parse("2026-11-28T00:00:00.000Z");
  const endMs = Date.parse("2026-11-28T06:00:00.000Z");

  for (const dev of devices) {
    // 3 pre-baseline samples in [23:45, 00:00]
    for (const offsetMin of [-12, -7, -2]) {
      await appendIndoorRollupSample(
        makeReading(dev.id, dev.location, new Date(startMs + offsetMin * 60_000).toISOString(), {
          co2_ppm: dev.preCo2,
          pm2_5_ug_m3: dev.prePm,
          temperature_f: 70.0,
          humidity_percent: 46.0,
        }),
        db
      );
    }

    // 240 middle-window samples per room (every 1.5 min from +1 min to +359 min => 720 total > 500 limit)
    for (let i = 0; i < 240; i += 1) {
      const tsMs = startMs + (i + 1) * 89_000;
      if (tsMs >= endMs) break;
      await appendIndoorRollupSample(
        makeReading(dev.id, dev.location, new Date(tsMs).toISOString(), {
          co2_ppm: 1050,
          pm2_5_ug_m3: 8,
          temperature_f: 69.0,
          humidity_percent: 45.0,
        }),
        db
      );
    }

    // 4 post-settle samples in [06:00, 06:20]
    for (const offsetMin of [2, 7, 12, 17]) {
      await appendIndoorRollupSample(
        makeReading(dev.id, dev.location, new Date(endMs + offsetMin * 60_000).toISOString(), {
          co2_ppm: dev.postCo2,
          pm2_5_ug_m3: dev.postPm,
          temperature_f: 67.5,
          humidity_percent: 43.0,
        }),
        db
      );
    }
  }

  const longExp = await createExperiment(
    {
      action_type: "cross_ventilate",
      device_id: "feather-s3-01",
      location: "master-bedroom",
      started_at: new Date(startMs).toISOString(),
      ended_at: new Date(endMs).toISOString(),
      now: new Date(endMs + 25 * 60_000),
    },
    db
  );

  assert.equal(longExp.status, "evaluated");
  assert.ok(longExp.evaluation);
  assert.equal(longExp.evaluation.insufficient_data, undefined);
  assert.equal(
    longExp.evaluation.baseline.sample_count,
    3,
    "All 3 pre-baseline samples must be preserved despite >500 middle-window readings"
  );
  assert.equal(
    longExp.evaluation.post_settle.sample_count,
    4,
    "All 4 post-settle samples must be preserved despite >500 middle-window readings"
  );
  assert.equal(longExp.evaluation.co2_delta_ppm, -600);
  assert.equal(longExp.evaluation.pm2_5_delta_ug_m3, -8);
  assert.equal(longExp.evaluation.cross_room_deltas.length, 2);

  const kitchenDelta = longExp.evaluation.cross_room_deltas.find(
    (d) => d.device_id === "feather-s3-02"
  );
  const officeDelta = longExp.evaluation.cross_room_deltas.find(
    (d) => d.device_id === "feather-s3-03"
  );
  assert.ok(kitchenDelta && officeDelta);
  assert.equal(kitchenDelta.baseline_sample_count, 3);
  assert.equal(kitchenDelta.post_sample_count, 4);
  assert.equal(kitchenDelta.co2_delta_ppm, -150);
  assert.equal(officeDelta.baseline_sample_count, 3);
  assert.equal(officeDelta.post_sample_count, 4);
  assert.equal(officeDelta.co2_delta_ppm, -250);

  // Instant (0-minute) experiment edge case: started_at === ended_at
  const instantMs = Date.parse("2026-11-28T12:00:00.000Z");
  await appendIndoorRollupSample(
    makeReading("feather-s3-01", "master-bedroom", new Date(instantMs - 5 * 60_000).toISOString(), {
      co2_ppm: 1200,
    }),
    db
  );
  await appendIndoorRollupSample(
    makeReading("feather-s3-01", "master-bedroom", new Date(instantMs + 5 * 60_000).toISOString(), {
      co2_ppm: 1000,
    }),
    db
  );
  const instantExp = await createExperiment(
    {
      action_type: "open_door",
      device_id: "feather-s3-01",
      location: "master-bedroom",
      started_at: new Date(instantMs).toISOString(),
      ended_at: new Date(instantMs).toISOString(),
      now: new Date(instantMs + 25 * 60_000),
    },
    db
  );
  assert.equal(instantExp.status, "evaluated");
  assert.equal(instantExp.duration_minutes, 0);
  assert.equal(instantExp.evaluation?.co2_delta_ppm, -200);
  assert.equal(instantExp.evaluation?.co2_rate_ppm_per_min, null);
}

async function testReadAmplificationAndBoundedQueries(): Promise<void> {
  // 1. Steady-state reading with 0 pending experiments & no step-change:
  //    MUST perform 0 queries against `experiments` (only 2 single-doc reads + 1 detector write).
  const { db, store, counts, resetCounts } = createMockExperimentsFirestore();

  // Warm baseline + bootstrap pending_evaluations index on reading 1
  const initRes = await processReadingForExperiments(
    {
      device_id: "feather-s3-01",
      location: "master-bedroom",
      timestamp: Timestamp.fromDate(new Date("2026-11-29T10:00:00.000Z")),
      co2_ppm: 900,
      pm2_5_ug_m3: 5.0,
    },
    { db, now: new Date("2026-11-29T10:00:00.000Z") }
  );
  assert.deepEqual(initRes.finalized_ids, []);
  assert.equal(initRes.detection.reason, "initialized_baseline");
  const indexDoc = store
    .get(HOUSE_PLAYBOOK_COLLECTION)
    ?.get(PENDING_EVALUATIONS_INDEX_DOC_ID);
  assert.ok(indexDoc, "Pending evaluations index doc should be bootstrapped");
  assert.equal(indexDoc.bootstrapped, true);
  assert.equal(indexDoc.pending_count, 0);

  // Reading 2: steady-state (+15 ppm drift, 0 pending experiments)
  resetCounts();
  const steadyRes = await processReadingForExperiments(
    {
      device_id: "feather-s3-01",
      location: "master-bedroom",
      timestamp: Timestamp.fromDate(new Date("2026-11-29T10:05:00.000Z")),
      co2_ppm: 915,
      pm2_5_ug_m3: 5.5,
    },
    { db, now: new Date("2026-11-29T10:05:00.000Z") }
  );
  assert.deepEqual(steadyRes.finalized_ids, []);
  assert.equal(steadyRes.detection.reason, "below_threshold");
  assert.equal(
    counts.queries,
    0,
    "Steady-state reading with 0 pending experiments must execute 0 collection queries"
  );
  assert.equal(
    counts.collectionQueries[EXPERIMENTS_COLLECTION] ?? 0,
    0,
    "Steady-state reading must not scan experiments collection"
  );
  assert.equal(
    counts.reads,
    2,
    "Steady-state reading must read only 2 docs (pending_evaluations index + detector state)"
  );
  assert.equal(counts.writes, 1, "Steady-state reading must write only detector state");

  // 2. Pending experiment that is NOT due yet still does 0 experiments collection scans!
  await appendIndoorRollupSample(
    makeReading("feather-s3-01", "master-bedroom", "2026-11-29T09:50:00.000Z", { co2_ppm: 1200 }),
    db
  );
  await appendIndoorRollupSample(
    makeReading("feather-s3-01", "master-bedroom", "2026-11-29T10:25:00.000Z", { co2_ppm: 850 }),
    db
  );
  const pendingExp = await createExperiment(
    {
      action_type: "crack_window",
      device_id: "feather-s3-01",
      location: "master-bedroom",
      started_at: "2026-11-29T10:00:00.000Z",
      ended_at: "2026-11-29T10:10:00.000Z",
      evaluate_if_ready: false,
      now: new Date("2026-11-29T10:10:00.000Z"),
    },
    db
  );

  resetCounts();
  const notDueReadingRes = await processReadingForExperiments(
    {
      device_id: "feather-s3-01",
      location: "master-bedroom",
      timestamp: Timestamp.fromDate(new Date("2026-11-29T10:15:00.000Z")),
      co2_ppm: 920,
      pm2_5_ug_m3: 5.5,
    },
    { db, now: new Date("2026-11-29T10:15:00.000Z") }
  );
  assert.deepEqual(notDueReadingRes.finalized_ids, []);
  assert.equal(
    counts.collectionQueries[EXPERIMENTS_COLLECTION] ?? 0,
    0,
    "Not-yet-due pending experiment must not trigger an experiments collection scan"
  );
  assert.equal(counts.reads, 2);

  // 3. Once due (10:35 >= 10:10 + 20m), finalize fetches due doc directly by ID (no pending scan!)
  resetCounts();
  const dueFinalized = await finalizeDuePendingExperiments({
    db,
    now: new Date("2026-11-29T10:35:00.000Z"),
  });
  assert.deepEqual(dueFinalized, [pendingExp.id]);
  // Only 1 query on experiments (the bounded `status == evaluated` playbook rebuild); 0 pending_evaluation scans
  assert.equal(
    counts.collectionQueries[EXPERIMENTS_COLLECTION] ?? 0,
    1,
    "Finalizing due experiment via index must not run a pending_evaluation collection scan"
  );

  // Next steady-state reading is back to 0 queries and 2 doc reads
  resetCounts();
  await processReadingForExperiments(
    {
      device_id: "feather-s3-01",
      location: "master-bedroom",
      timestamp: Timestamp.fromDate(new Date("2026-11-29T10:40:00.000Z")),
      co2_ppm: 860,
      pm2_5_ug_m3: 5.0,
    },
    { db, now: new Date("2026-11-29T10:40:00.000Z") }
  );
  assert.equal(counts.queries, 0);
  assert.equal(counts.reads, 2);

  // 4. Legacy self-healing bootstrap: direct raw pending_evaluation doc with NO pending_evaluations index doc
  const {
    db: dbLegacy,
    store: legacyStore,
    counts: legacyCounts,
    resetCounts: resetLegacyCounts,
  } = createMockExperimentsFirestore();
  await appendIndoorRollupSample(
    makeReading("feather-s3-01", "master-bedroom", "2026-11-29T11:50:00.000Z", { co2_ppm: 1300 }),
    dbLegacy
  );
  await appendIndoorRollupSample(
    makeReading("feather-s3-01", "master-bedroom", "2026-11-29T12:25:00.000Z", { co2_ppm: 900 }),
    dbLegacy
  );
  await dbLegacy
    .collection(EXPERIMENTS_COLLECTION)
    .doc("exp_legacy_pending_1")
    .set({
      id: "exp_legacy_pending_1",
      action_type: "crack_window",
      custom_label: null,
      device_id: "feather-s3-01",
      location: "master-bedroom",
      started_at: Timestamp.fromDate(new Date("2026-11-29T12:00:00.000Z")),
      ended_at: Timestamp.fromDate(new Date("2026-11-29T12:10:00.000Z")),
      duration_minutes: 10,
      notes: "Legacy pre-F9 pending doc",
      status: "pending_evaluation",
      source: "dashboard",
      outdoor_snapshot: null,
      energy_tax_tier: "free",
      evaluation: null,
      created_at: Timestamp.fromDate(new Date("2026-11-29T12:00:00.000Z")),
      created_by: "owner",
      updated_at: Timestamp.fromDate(new Date("2026-11-29T12:10:00.000Z")),
    });
  assert.equal(
    legacyStore.get(HOUSE_PLAYBOOK_COLLECTION)?.has(PENDING_EVALUATIONS_INDEX_DOC_ID) ?? false,
    false
  );

  const legacyFinalized = await finalizeDuePendingExperiments({
    db: dbLegacy,
    now: new Date("2026-11-29T12:35:00.000Z"),
  });
  assert.deepEqual(legacyFinalized, ["exp_legacy_pending_1"]);
  const legacyAfter = await getExperiment("exp_legacy_pending_1", dbLegacy);
  assert.equal(legacyAfter?.status, "evaluated");
  assert.equal(legacyAfter?.evaluation?.co2_delta_ppm, -400);

  // Subsequent finalize after legacy bootstrap hits zero-scan fast path (1 doc read, 0 queries)
  resetLegacyCounts();
  const afterBootstrap = await finalizeDuePendingExperiments({
    db: dbLegacy,
    now: new Date("2026-11-29T12:40:00.000Z"),
  });
  assert.deepEqual(afterBootstrap, []);
  assert.equal(legacyCounts.queries, 0);
  assert.equal(legacyCounts.reads, 1);

  // 5. Reduced scan on step-change overlap check & unfiltered listExperiments
  const { db: dbOld, counts: oldCounts, resetCounts: resetOldCounts } =
    createMockExperimentsFirestore();
  // Seed 120 historical evaluated experiments from 30 days ago
  const thirtyDaysAgoMs = Date.parse("2026-10-30T10:00:00.000Z");
  for (let i = 0; i < 120; i += 1) {
    const ts = new Date(thirtyDaysAgoMs + i * 60_000);
    await dbOld
      .collection(EXPERIMENTS_COLLECTION)
      .doc(`exp_old_${i}`)
      .set({
        id: `exp_old_${i}`,
        action_type: "crack_window",
        custom_label: null,
        device_id: "feather-s3-01",
        location: "master-bedroom",
        started_at: Timestamp.fromDate(ts),
        ended_at: Timestamp.fromDate(new Date(ts.getTime() + 10 * 60_000)),
        duration_minutes: 10,
        notes: null,
        status: "evaluated",
        source: "dashboard",
        outdoor_snapshot: null,
        energy_tax_tier: "free",
        evaluation: null,
        created_at: Timestamp.fromDate(ts),
        created_by: "owner",
        updated_at: Timestamp.fromDate(ts),
      });
  }

  // Unfiltered listExperiments({ limit: 5 }) scans only 5 docs (not 100!)
  resetOldCounts();
  const topFive = await listExperiments({ limit: 5 }, dbOld);
  assert.equal(topFive.length, 5);
  assert.equal(
    oldCounts.collectionQueryDocs[EXPERIMENTS_COLLECTION] ?? 0,
    5,
    "Unfiltered listExperiments must not over-scan past limit"
  );

  // Step-change overlap check today must NOT scan the 120 historical experiments from 30 days ago
  await detectUnlabeledEventCandidate(
    {
      device_id: "feather-s3-01",
      location: "master-bedroom",
      timestamp: "2026-11-29T14:00:00.000Z",
      co2_ppm: 1300,
      pm2_5_ug_m3: 6.0,
    },
    { db: dbOld, now: new Date("2026-11-29T14:00:00.000Z") }
  );
  resetOldCounts();
  const stepToday = await detectUnlabeledEventCandidate(
    {
      device_id: "feather-s3-01",
      location: "master-bedroom",
      timestamp: "2026-11-29T14:05:00.000Z",
      co2_ppm: 1000,
      pm2_5_ug_m3: 6.0,
    },
    { db: dbOld, now: new Date("2026-11-29T14:05:00.000Z") }
  );
  assert.equal(stepToday.detected, true);
  assert.equal(stepToday.reason, "candidate_created");
  assert.equal(
    oldCounts.collectionQueryDocs[EXPERIMENTS_COLLECTION] ?? 0,
    0,
    "Step-change overlap check must not scan 30-day-old historical experiments"
  );

  // 6. Stale/resync self-healing + CAS guard against resurrecting concurrently removed/updated entries
  const { db: dbCas, store: casStore } = createMockExperimentsFirestore();
  // Bootstrap empty index
  await finalizeDuePendingExperiments({ db: dbCas, now: new Date("2026-11-29T15:00:00.000Z") });

  const futurePending = await createExperiment(
    {
      action_type: "crack_window",
      device_id: "feather-s3-01",
      location: "master-bedroom",
      started_at: "2026-11-29T15:00:00.000Z",
      ended_at: "2026-11-29T15:10:00.000Z", // actual due = 15:30
      evaluate_if_ready: false,
      now: new Date("2026-11-29T15:10:00.000Z"),
    },
    dbCas
  );
  const actualFutureDueMs = Date.parse("2026-11-29T15:30:00.000Z");
  const stalePastDueMs = Date.parse("2026-11-29T15:05:00.000Z");

  // Inject a ghost stale ID and a stale-past due_at for futurePending into the index doc
  const casIndexRef = dbCas
    .collection(HOUSE_PLAYBOOK_COLLECTION)
    .doc(PENDING_EVALUATIONS_INDEX_DOC_ID);
  await casIndexRef.set({
    version: 1,
    bootstrapped: true,
    pending: {
      exp_ghost_deleted: stalePastDueMs,
      [futurePending.id]: stalePastDueMs,
    },
    pending_count: 2,
    earliest_due_at_ms: stalePastDueMs,
    updated_at: Timestamp.fromDate(new Date("2026-11-29T15:10:00.000Z")),
  });

  // Self-heal pass at 15:15: prunes exp_ghost_deleted and resyncs futurePending -> 15:30
  const healRes = await finalizeDuePendingExperiments({
    db: dbCas,
    now: new Date("2026-11-29T15:15:00.000Z"),
  });
  assert.deepEqual(healRes, []);
  const healedIndex = casStore
    .get(HOUSE_PLAYBOOK_COLLECTION)
    ?.get(PENDING_EVALUATIONS_INDEX_DOC_ID) as { pending: Record<string, number> };
  assert.equal("exp_ghost_deleted" in healedIndex.pending, false, "Ghost stale ID must be pruned");
  assert.equal(
    healedIndex.pending[futurePending.id],
    actualFutureDueMs,
    "Stale due_at must be resynced to actual ended_at + 20m"
  );

  // Now simulate concurrent dismissal of futurePending AND concurrent re-scheduling of exp_reborn
  // between getAll() and the stale/resync cleanup transaction: CAS must NOT resurrect futurePending
  // and must NOT delete exp_reborn's newly written due_at.
  const rebornDueMs = Date.parse("2026-11-29T16:00:00.000Z");
  await casIndexRef.set({
    version: 1,
    bootstrapped: true,
    pending: {
      exp_reborn: stalePastDueMs,
      [futurePending.id]: stalePastDueMs,
    },
    pending_count: 2,
    earliest_due_at_ms: stalePastDueMs,
    updated_at: Timestamp.fromDate(new Date("2026-11-29T15:15:00.000Z")),
  });

  const origGetAll = dbCas.getAll.bind(dbCas);
  let intercepted = false;
  (dbCas as unknown as { getAll: typeof dbCas.getAll }).getAll = async (...refs) => {
    const snaps = await origGetAll(...refs);
    if (!intercepted) {
      intercepted = true;
      // Concurrent dismissal removes futurePending from pending_evaluations
      await updateExperiment(
        futurePending.id,
        { status: "dismissed", now: new Date("2026-11-29T15:16:00.000Z") },
        dbCas
      );
      // Concurrent update writes a fresh due_at for exp_reborn in pending_evaluations
      const curIndex = (
        await casIndexRef.get()
      ).data() as { pending: Record<string, number> };
      await casIndexRef.set({
        version: 1,
        bootstrapped: true,
        pending: { ...curIndex.pending, exp_reborn: rebornDueMs },
        pending_count: Object.keys(curIndex.pending).length,
        earliest_due_at_ms: rebornDueMs,
        updated_at: Timestamp.fromDate(new Date("2026-11-29T15:16:01.000Z")),
      });
    }
    return snaps;
  };

  await finalizeDuePendingExperiments({
    db: dbCas,
    now: new Date("2026-11-29T15:16:02.000Z"),
  });
  const casAfter = casStore
    .get(HOUSE_PLAYBOOK_COLLECTION)
    ?.get(PENDING_EVALUATIONS_INDEX_DOC_ID) as { pending: Record<string, number> };
  assert.equal(
    futurePending.id in casAfter.pending,
    false,
    "CAS resync must NOT resurrect a concurrently dismissed/removed experiment"
  );
  assert.equal(
    casAfter.pending.exp_reborn,
    rebornDueMs,
    "CAS stale cleanup must NOT delete an entry concurrently updated with a newer due_at"
  );
}

async function main(): Promise<void> {
  await testPureHelpersAndPlaybookRanking();
  await testCrudEvaluationAndCrossRoomRollups();
  await testAutoDetectionAndOpportunisticFinalizer();
  await testTransactionalRmwAndConcurrency();
  await testTwoWindowLongMultiRoomEvaluation();
  await testReadAmplificationAndBoundedQueries();
  console.log("PASS: verifyExperiments (all experiment & house playbook assertions passed)");
}

main().catch((error) => {
  console.error("FAIL: verifyExperiments", error);
  process.exit(1);
});
