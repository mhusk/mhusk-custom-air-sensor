import type { Firestore } from "firebase-admin/firestore";

import { getDb, roundTo } from "./db.js";
import { listDeviceConfigs } from "./deviceConfigs.js";
import { getSensorStatus } from "./devices.js";
import type { AqiCategory, DeviceConfig, DeviceStatus } from "./types.js";

export const DILUTION_SOURCE_MIN_CO2_PPM = 1000;
export const DILUTION_TARGET_MAX_CO2_PPM = 850;
export const DILUTION_MIN_DELTA_PPM = 250;
export const PM_GRADIENT_MIN_SPREAD_UG_M3 = 10;

export interface RoomComparisonSnapshot {
  device_id: string;
  location: string;
  floor: string | null;
  sensors: string[];
  has_pm_sensor: boolean;
  status: "online" | "stale" | "offline";
  is_stale: boolean;
  minutes_since_last_seen: number;
  last_seen_at: string;
  co2_ppm: number | null;
  pm2_5_ug_m3: number | null;
  aqi_us: number | null;
  aqi_category: AqiCategory | null;
  temperature_f: number | null;
  humidity_percent: number | null;
  dew_point_f: number | null;
}

export interface FloorSummary {
  floor: string;
  room_count: number;
  rooms: string[];
  avg_co2_ppm: number | null;
  avg_pm2_5_ug_m3: number | null;
  avg_temperature_f: number | null;
  avg_humidity_percent: number | null;
}

export interface DilutionOpportunity {
  type: "co2_internal_dilution";
  energy_tax_tier: "free";
  source_room: {
    device_id: string;
    location: string;
    floor: string | null;
    co2_ppm: number;
  };
  target_room: {
    device_id: string;
    location: string;
    floor: string | null;
    co2_ppm: number;
  };
  co2_delta_ppm: number;
  summary: string;
}

export interface PmGradientAlert {
  type: "pm2_5_source_gradient";
  highest_room: {
    device_id: string;
    location: string;
    floor: string | null;
    pm2_5_ug_m3: number;
  };
  lowest_room: {
    device_id: string;
    location: string;
    floor: string | null;
    pm2_5_ug_m3: number;
  };
  pm2_5_spread_ug_m3: number;
  summary: string;
}

export interface WholeHouseSummary {
  room_count: number;
  reporting_room_count: number;
  fresh_room_count: number;
  pm_capable_room_count: number;
  averages: {
    co2_ppm: number | null;
    pm2_5_ug_m3: number | null;
    temperature_f: number | null;
    humidity_percent: number | null;
    dew_point_f: number | null;
  };
  worst_co2_room: {
    device_id: string;
    location: string;
    floor: string | null;
    co2_ppm: number;
  } | null;
  freshest_co2_room: {
    device_id: string;
    location: string;
    floor: string | null;
    co2_ppm: number;
  } | null;
  co2_spread_ppm: number | null;
  worst_pm2_5_room: {
    device_id: string;
    location: string;
    floor: string | null;
    pm2_5_ug_m3: number;
  } | null;
  pm2_5_spread_ug_m3: number | null;
  temperature_spread_f: number | null;
  humidity_spread_percent: number | null;
  floors: FloorSummary[];
}

export interface CompareRoomsResult {
  checked_at: string;
  room_count: number;
  rooms: RoomComparisonSnapshot[];
  whole_house: WholeHouseSummary;
  dilution_opportunities: DilutionOpportunity[];
  pm_gradients: PmGradientAlert[];
}

/**
 * Computes dew point (°F) via Magnus-Tetens locally so `multiRoom.ts` never
 * imports from `outdoor.ts` (which imports from `firestore.ts`).
 */
function computeRoomDewPointF(
  tempF: number,
  relativeHumidityPercent: number
): number {
  const tempC = ((tempF - 32) * 5) / 9;
  const rh = Math.max(1, Math.min(100, relativeHumidityPercent));
  const a = 17.625;
  const b = 243.04;
  const gamma = Math.log(rh / 100) + (a * tempC) / (b + tempC);
  const dpC = (b * gamma) / (a - gamma);
  return roundTo((dpC * 9) / 5 + 32, 1);
}

function formatRoomSlug(slug: string): string {
  return slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function averageOrNull(values: number[], decimals: number): number | null {
  if (values.length === 0) {
    return null;
  }
  const sum = values.reduce((acc, val) => acc + val, 0);
  return roundTo(sum / values.length, decimals);
}

/**
 * Pure whole-house comparison, floor aggregation, zero-energy CO2 dilution
 * detection, and PM2.5 gradient analysis across already-fetched device snapshots.
 */
export function compareRoomsFromSnapshots(
  devices: DeviceStatus[],
  configMap: Record<string, DeviceConfig> = {},
  options: { checkedAt?: string } = {}
): CompareRoomsResult {
  const checkedAt = options.checkedAt ?? new Date().toISOString();

  const rooms: RoomComparisonSnapshot[] = devices
    .map((device) => {
      const cfg = configMap[device.device_id] ?? null;
      const latest = device.latest_reading;
      const floor = cfg?.floor ?? null;
      const hasPmSensor =
        device.sensors.includes("PMSA003I") ||
        (latest !== null && latest.pm2_5_ug_m3 !== null);

      const dewPointF =
        latest !== null
          ? computeRoomDewPointF(latest.temperature_f, latest.humidity_percent)
          : null;

      return {
        device_id: device.device_id,
        location: cfg?.location ?? device.location,
        floor,
        sensors: [...device.sensors],
        has_pm_sensor: hasPmSensor,
        status: device.status,
        is_stale: device.is_stale,
        minutes_since_last_seen: device.minutes_since_last_seen,
        last_seen_at: device.last_seen_at,
        co2_ppm: latest ? Math.round(latest.co2_ppm) : null,
        pm2_5_ug_m3: latest?.pm2_5_ug_m3 ?? null,
        aqi_us: latest?.aqi_us ?? null,
        aqi_category: latest?.aqi_category ?? null,
        temperature_f: latest ? roundTo(latest.temperature_f, 1) : null,
        humidity_percent: latest ? roundTo(latest.humidity_percent, 1) : null,
        dew_point_f: dewPointF,
      };
    })
    .sort(
      (a, b) =>
        a.location.localeCompare(b.location) || a.device_id.localeCompare(b.device_id)
    );

  const reportingRooms = rooms.filter(
    (r): r is RoomComparisonSnapshot & {
      co2_ppm: number;
      temperature_f: number;
      humidity_percent: number;
      dew_point_f: number;
    } =>
      r.co2_ppm !== null &&
      r.temperature_f !== null &&
      r.humidity_percent !== null &&
      r.dew_point_f !== null
  );
  const freshReportingRooms = reportingRooms.filter((r) => !r.is_stale);

  // Exclude null PM satellites strictly so missing PMSA003I never dilutes averages.
  const pmRooms = reportingRooms.filter(
    (r): r is typeof r & { pm2_5_ug_m3: number } => r.pm2_5_ug_m3 !== null
  );
  const freshPmRooms = pmRooms.filter((r) => !r.is_stale);

  const sortedByCo2 = [...reportingRooms].sort((a, b) => a.co2_ppm - b.co2_ppm);
  const freshestCo2 = sortedByCo2[0] ?? null;
  const worstCo2 = sortedByCo2[sortedByCo2.length - 1] ?? null;

  const sortedByPm = [...pmRooms].sort((a, b) => a.pm2_5_ug_m3 - b.pm2_5_ug_m3);
  const lowestPm = sortedByPm[0] ?? null;
  const worstPm = sortedByPm[sortedByPm.length - 1] ?? null;

  const temps = reportingRooms.map((r) => r.temperature_f);
  const rhs = reportingRooms.map((r) => r.humidity_percent);

  const floorGroups = new Map<string, RoomComparisonSnapshot[]>();
  for (const room of rooms) {
    if (!room.floor) {
      continue;
    }
    const list = floorGroups.get(room.floor) ?? [];
    list.push(room);
    floorGroups.set(room.floor, list);
  }

  const floors: FloorSummary[] = Array.from(floorGroups.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([floor, group]) => {
      const groupReporting = group.filter(
        (r): r is RoomComparisonSnapshot & {
          co2_ppm: number;
          temperature_f: number;
          humidity_percent: number;
        } => r.co2_ppm !== null && r.temperature_f !== null && r.humidity_percent !== null
      );
      const groupPm = groupReporting
        .map((r) => r.pm2_5_ug_m3)
        .filter((v): v is number => v !== null);

      return {
        floor,
        room_count: group.length,
        rooms: group.map((r) => r.location),
        avg_co2_ppm: averageOrNull(
          groupReporting.map((r) => r.co2_ppm),
          0
        ),
        avg_pm2_5_ug_m3: averageOrNull(groupPm, 1),
        avg_temperature_f: averageOrNull(
          groupReporting.map((r) => r.temperature_f),
          1
        ),
        avg_humidity_percent: averageOrNull(
          groupReporting.map((r) => r.humidity_percent),
          1
        ),
      };
    });

  // Zero-energy internal CO2 dilution detector (fresh rooms only)
  const dilutionOpportunities: DilutionOpportunity[] = [];
  if (freshReportingRooms.length >= 2) {
    const freshByCo2 = [...freshReportingRooms].sort((a, b) => a.co2_ppm - b.co2_ppm);
    const cleanest = freshByCo2[0];
    if (cleanest && cleanest.co2_ppm < DILUTION_TARGET_MAX_CO2_PPM) {
      for (const room of freshByCo2) {
        if (room.device_id === cleanest.device_id) {
          continue;
        }
        const delta = Math.round(room.co2_ppm - cleanest.co2_ppm);
        if (
          room.co2_ppm > DILUTION_SOURCE_MIN_CO2_PPM &&
          delta >= DILUTION_MIN_DELTA_PPM
        ) {
          dilutionOpportunities.push({
            type: "co2_internal_dilution",
            energy_tax_tier: "free",
            source_room: {
              device_id: room.device_id,
              location: room.location,
              floor: room.floor,
              co2_ppm: room.co2_ppm,
            },
            target_room: {
              device_id: cleanest.device_id,
              location: cleanest.location,
              floor: cleanest.floor,
              co2_ppm: cleanest.co2_ppm,
            },
            co2_delta_ppm: delta,
            summary: `Open ${formatRoomSlug(room.location)} interior door to equalize with ${formatRoomSlug(cleanest.location)} (${room.co2_ppm} vs ${cleanest.co2_ppm} ppm, -${delta} ppm spread — 0 energy tax).`,
          });
        }
      }
      dilutionOpportunities.sort((a, b) => b.co2_delta_ppm - a.co2_delta_ppm);
    }
  }

  // Localized PM2.5 gradient detector (fresh PM-capable hubs only)
  const pmGradients: PmGradientAlert[] = [];
  if (freshPmRooms.length >= 2) {
    const freshByPm = [...freshPmRooms].sort((a, b) => a.pm2_5_ug_m3 - b.pm2_5_ug_m3);
    const lowPm = freshByPm[0];
    const highPm = freshByPm[freshByPm.length - 1];
    const spread = roundTo(highPm.pm2_5_ug_m3 - lowPm.pm2_5_ug_m3, 1);
    if (spread >= PM_GRADIENT_MIN_SPREAD_UG_M3) {
      pmGradients.push({
        type: "pm2_5_source_gradient",
        highest_room: {
          device_id: highPm.device_id,
          location: highPm.location,
          floor: highPm.floor,
          pm2_5_ug_m3: roundTo(highPm.pm2_5_ug_m3, 1),
        },
        lowest_room: {
          device_id: lowPm.device_id,
          location: lowPm.location,
          floor: lowPm.floor,
          pm2_5_ug_m3: roundTo(lowPm.pm2_5_ug_m3, 1),
        },
        pm2_5_spread_ug_m3: spread,
        summary: `PM2.5 is ${spread.toFixed(1)} µg/m³ higher in ${formatRoomSlug(highPm.location)} (${highPm.pm2_5_ug_m3.toFixed(1)} µg/m³) than ${formatRoomSlug(lowPm.location)} (${lowPm.pm2_5_ug_m3.toFixed(1)} µg/m³) — run local HEPA filtration or range hood before particles mix.`,
      });
    }
  }

  const wholeHouse: WholeHouseSummary = {
    room_count: rooms.length,
    reporting_room_count: reportingRooms.length,
    fresh_room_count: freshReportingRooms.length,
    pm_capable_room_count: pmRooms.length,
    averages: {
      co2_ppm: averageOrNull(
        reportingRooms.map((r) => r.co2_ppm),
        0
      ),
      pm2_5_ug_m3: averageOrNull(
        pmRooms.map((r) => r.pm2_5_ug_m3),
        1
      ),
      temperature_f: averageOrNull(temps, 1),
      humidity_percent: averageOrNull(rhs, 1),
      dew_point_f: averageOrNull(
        reportingRooms.map((r) => r.dew_point_f),
        1
      ),
    },
    worst_co2_room: worstCo2
      ? {
          device_id: worstCo2.device_id,
          location: worstCo2.location,
          floor: worstCo2.floor,
          co2_ppm: worstCo2.co2_ppm,
        }
      : null,
    freshest_co2_room: freshestCo2
      ? {
          device_id: freshestCo2.device_id,
          location: freshestCo2.location,
          floor: freshestCo2.floor,
          co2_ppm: freshestCo2.co2_ppm,
        }
      : null,
    co2_spread_ppm:
      reportingRooms.length >= 2 && worstCo2 && freshestCo2
        ? Math.round(worstCo2.co2_ppm - freshestCo2.co2_ppm)
        : null,
    worst_pm2_5_room: worstPm
      ? {
          device_id: worstPm.device_id,
          location: worstPm.location,
          floor: worstPm.floor,
          pm2_5_ug_m3: roundTo(worstPm.pm2_5_ug_m3, 1),
        }
      : null,
    pm2_5_spread_ug_m3:
      pmRooms.length >= 2 && worstPm && lowestPm
        ? roundTo(worstPm.pm2_5_ug_m3 - lowestPm.pm2_5_ug_m3, 1)
        : null,
    temperature_spread_f:
      reportingRooms.length >= 2
        ? roundTo(Math.max(...temps) - Math.min(...temps), 1)
        : null,
    humidity_spread_percent:
      reportingRooms.length >= 2
        ? roundTo(Math.max(...rhs) - Math.min(...rhs), 1)
        : null,
    floors,
  };

  return {
    checked_at: checkedAt,
    room_count: rooms.length,
    rooms,
    whole_house: wholeHouse,
    dilution_opportunities: dilutionOpportunities,
    pm_gradients: pmGradients,
  };
}

/**
 * Loads live device statuses and configs from Firestore and computes the
 * whole-house multi-room comparison.
 */
export async function compareRooms(
  options: { now?: Date } = {},
  db: Firestore = getDb()
): Promise<CompareRoomsResult> {
  const [statusResult, configMap] = await Promise.all([
    getSensorStatus({ now: options.now }, db),
    listDeviceConfigs(db),
  ]);
  return compareRoomsFromSnapshots(statusResult.devices, configMap, {
    checkedAt: statusResult.checked_at,
  });
}
