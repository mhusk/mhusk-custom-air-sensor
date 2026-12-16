import assert from "node:assert/strict";

import {
  compareRoomsFromSnapshots,
  groupMultiRoomHistorySeries,
  type AirQualityReading,
  type DeviceConfig,
  type DeviceStatus,
} from "../services/firestore.js";

function makeConfig(deviceId: string, location: string, floor: string | null): DeviceConfig {
  return {
    device_id: deviceId,
    location,
    floor,
    reporting_interval_seconds: 300,
    temperature_offset_c: 4.0,
    altitude_m: 240,
    led_enabled: false,
    config_version: 1,
    reboot_requested_at: null,
    wifi_setup_requested_at: null,
    target_firmware_version: null,
    updated_at: "2026-12-16T15:00:00.000Z",
    updated_by: "owner@example.com",
  };
}

function makeDevice(
  overrides: Partial<DeviceStatus> & Pick<DeviceStatus, "device_id" | "location">
): DeviceStatus {
  return {
    last_seen_at: "2026-12-16T15:58:00.000Z",
    minutes_since_last_seen: 2,
    status: "online",
    is_online: true,
    is_stale: false,
    firmware_version: "1.4.0",
    sensors: ["SCD-40"],
    reporting_interval_seconds: 300,
    latest_reading: null,
    ...overrides,
  };
}

function runChecks(): void {
  console.log("Running Phase 4 multi-room whole-house intelligence checks...\n");

  // 1. 3-room mixed fleet: 1 full hub (kitchen-living) + 2 SCD-40 satellites (master-bedroom, home-office)
  const devices: DeviceStatus[] = [
    makeDevice({
      device_id: "feather-s3-01",
      location: "master-bedroom",
      sensors: ["SCD-40"],
      latest_reading: {
        co2_ppm: 1240,
        temperature_f: 70.0,
        humidity_percent: 48.0,
        pm2_5_ug_m3: null,
        aqi_us: null,
        aqi_category: null,
      },
    }),
    makeDevice({
      device_id: "feather-s3-02",
      location: "kitchen-living",
      sensors: ["SCD-40", "PMSA003I"],
      latest_reading: {
        co2_ppm: 620,
        temperature_f: 68.0,
        humidity_percent: 42.0,
        pm2_5_ug_m3: 7.4,
        aqi_us: 41,
        aqi_category: "Good",
      },
    }),
    makeDevice({
      device_id: "feather-s3-03",
      location: "home-office",
      sensors: ["SCD-40"],
      latest_reading: {
        co2_ppm: 840,
        temperature_f: 71.0,
        humidity_percent: 45.0,
        pm2_5_ug_m3: null,
        aqi_us: null,
        aqi_category: null,
      },
    }),
  ];

  const configs: Record<string, DeviceConfig> = {
    "feather-s3-01": makeConfig("feather-s3-01", "master-bedroom", "upstairs"),
    "feather-s3-02": makeConfig("feather-s3-02", "kitchen-living", "main"),
    "feather-s3-03": makeConfig("feather-s3-03", "home-office", "upstairs"),
  };

  const mixed = compareRoomsFromSnapshots(devices, configs, {
    checkedAt: "2026-12-16T16:00:00.000Z",
  });

  assert.equal(mixed.room_count, 3);
  assert.equal(mixed.whole_house.reporting_room_count, 3);
  assert.equal(mixed.whole_house.pm_capable_room_count, 1);
  // PM2.5 average strictly excludes null satellites (never diluted to 7.4 / 3)
  assert.equal(mixed.whole_house.averages.pm2_5_ug_m3, 7.4);
  assert.equal(mixed.whole_house.pm2_5_spread_ug_m3, null);
  assert.equal(mixed.whole_house.averages.co2_ppm, 900);
  assert.equal(mixed.whole_house.co2_spread_ppm, 620);
  assert.equal(mixed.whole_house.worst_co2_room?.location, "master-bedroom");
  assert.equal(mixed.whole_house.freshest_co2_room?.location, "kitchen-living");
  assert.equal(mixed.whole_house.temperature_spread_f, 3.0);
  assert.equal(mixed.whole_house.humidity_spread_percent, 6.0);

  // Per-floor summaries keep upstairs avg_pm2_5_ug_m3 === null
  assert.equal(mixed.whole_house.floors.length, 2);
  const mainFloor = mixed.whole_house.floors.find((f) => f.floor === "main");
  const upstairsFloor = mixed.whole_house.floors.find((f) => f.floor === "upstairs");
  assert.ok(mainFloor && upstairsFloor);
  assert.equal(mainFloor.avg_pm2_5_ug_m3, 7.4);
  assert.equal(upstairsFloor.avg_co2_ppm, 1040);
  assert.equal(upstairsFloor.avg_pm2_5_ug_m3, null);

  // Zero-energy internal CO2 dilution detector triggers master-bedroom -> kitchen-living
  assert.equal(mixed.dilution_opportunities.length, 1);
  assert.equal(mixed.dilution_opportunities[0].energy_tax_tier, "free");
  assert.equal(mixed.dilution_opportunities[0].source_room.location, "master-bedroom");
  assert.equal(mixed.dilution_opportunities[0].target_room.location, "kitchen-living");
  assert.equal(mixed.dilution_opportunities[0].co2_delta_ppm, 620);
  assert.match(mixed.dilution_opportunities[0].summary, /0 energy tax/);
  assert.equal(mixed.pm_gradients.length, 0);
  console.log("  [PASS] 3-room mixed fleet excludes null satellites and detects CO2 internal dilution");

  // 2. Stale cleanest room must NOT trigger an internal dilution recommendation
  const withStaleFreshRoom = devices.slice(0, 2).map((d) =>
    d.device_id === "feather-s3-02"
      ? { ...d, status: "stale" as const, is_stale: true, minutes_since_last_seen: 45 }
      : d
  );
  const staleRes = compareRoomsFromSnapshots(withStaleFreshRoom, configs);
  assert.equal(staleRes.dilution_opportunities.length, 0);
  console.log("  [PASS] Stale rooms are excluded from dilution recommendations");

  // 3. Two PM-capable hubs with >= 10 ug/m3 spread trigger PM gradient alert
  const twoPmHubs: DeviceStatus[] = [
    devices[1], // kitchen-living PM2.5 = 7.4 -> bump to 24.8
    {
      ...devices[1],
      device_id: "feather-s3-02",
      location: "kitchen-living",
      latest_reading: {
        ...devices[1].latest_reading!,
        pm2_5_ug_m3: 24.8,
      },
    },
    makeDevice({
      device_id: "feather-s3-01",
      location: "master-bedroom",
      sensors: ["SCD-40", "PMSA003I"],
      latest_reading: {
        co2_ppm: 780,
        temperature_f: 69.0,
        humidity_percent: 44.0,
        pm2_5_ug_m3: 4.2,
        aqi_us: 23,
        aqi_category: "Good",
      },
    }),
  ].slice(1);
  const pmGradRes = compareRoomsFromSnapshots(twoPmHubs, configs);
  assert.equal(pmGradRes.whole_house.pm2_5_spread_ug_m3, 20.6);
  assert.equal(pmGradRes.pm_gradients.length, 1);
  assert.equal(pmGradRes.pm_gradients[0].highest_room.location, "kitchen-living");
  assert.equal(pmGradRes.pm_gradients[0].lowest_room.location, "master-bedroom");
  console.log("  [PASS] PM2.5 gradient detector flags >= 10 ug/m3 localized particulate spread");

  // 4. Single-room edge case keeps spreads null and alerts empty
  const single = compareRoomsFromSnapshots([devices[0]], configs);
  assert.equal(single.room_count, 1);
  assert.equal(single.whole_house.co2_spread_ppm, null);
  assert.equal(single.whole_house.temperature_spread_f, null);
  assert.equal(single.whole_house.humidity_spread_percent, null);
  assert.equal(single.dilution_opportunities.length, 0);
  assert.equal(single.pm_gradients.length, 0);
  console.log("  [PASS] Single-room comparison keeps spreads null and alerts empty");

  // 5. groupMultiRoomHistorySeries separates & sorts per-device series cleanly
  const sampleReadings: AirQualityReading[] = [
    {
      id: "r1",
      device_id: "feather-s3-02",
      location: "kitchen-living",
      timestamp: "2026-12-16T15:05:00.000Z",
      co2_ppm: 610,
      temperature_c: 20,
      temperature_f: 68,
      humidity_percent: 42,
      pm1_0_ug_m3: 4,
      pm2_5_ug_m3: 7,
      pm10_0_ug_m3: 9,
      aqi_us: 39,
      aqi_category: "Good",
      particles_0_3um: 100,
      particles_0_5um: 30,
      particles_1_0um: 5,
      particles_2_5um: 1,
      particles_5_0um: 0,
      particles_10_0um: 0,
    },
    {
      id: "r2",
      device_id: "feather-s3-03",
      location: "home-office",
      timestamp: "2026-12-16T15:00:00.000Z",
      co2_ppm: 840,
      temperature_c: 21.5,
      temperature_f: 70.7,
      humidity_percent: 45,
      pm1_0_ug_m3: null,
      pm2_5_ug_m3: null,
      pm10_0_ug_m3: null,
      aqi_us: null,
      aqi_category: null,
      particles_0_3um: null,
      particles_0_5um: null,
      particles_1_0um: null,
      particles_2_5um: null,
      particles_5_0um: null,
      particles_10_0um: null,
    },
  ];
  const grouped = groupMultiRoomHistorySeries(sampleReadings, 50);
  assert.equal(grouped.length, 2);
  assert.equal(grouped[0].location, "home-office");
  assert.equal(grouped[1].location, "kitchen-living");
  assert.equal(grouped[0].readings[0].pm2_5_ug_m3, null);
  console.log("  [PASS] Multi-room history grouping preserves per-device series and null PM");

  console.log("\nAll Phase 4 multi-room intelligence checks passed!");
}

runChecks();
