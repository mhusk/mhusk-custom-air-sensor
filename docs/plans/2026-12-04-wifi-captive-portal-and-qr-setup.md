# Implementation Plan: Wireless Wi-Fi Switching (WPA2 SoftAP Captive Portal, QR Stickers & Dashboard Trigger)

- **Date:** 2026-12-04
- **Status:** In Progress
- **Scope:** `firmware/` (`wifi_portal.py`, `app.py`, `firestore_client.py`, `settings.toml.example`), `scripts/` (`generate_wifi_qr.py`, `test_firmware_local.py`, `verify_web_dashboard.mjs`), `functions/` (`publishRelease.ts`, `verifyRelease.ts`, `deviceConfigs.ts`, `types.ts`, `routes/devices.ts`, `verifyApi.ts`), `web/` (`index.html`, `api.js`, `app.js`, `styles.css`), `.gitignore`, `docs/16-wifi-provisioning-and-qr-setup.md`, `README.md`, and `IMPLEMENTATION_PLAN.md`

## Goal
Enable zero-app, zero-USB Wi-Fi network switching from an iPhone or laptop browser for every node in the 1–3 sensor fleet using a temporary WPA2 SoftAP captive portal, printable underside-of-case QR stickers, local multi-SSID fallback, and an optional Dashboard "Change Wi-Fi" trigger—all shippable to Node #1 via existing Cloud OTA with zero new `CIRCUITPY/lib/` libraries.

## Assumptions & Open Decisions
- **No dedicated iOS app / no BLE:** iOS Safari lacks Web Bluetooth and `adafruit_ble` is not in `CIRCUITPY/lib/`; use a Wi-Fi SoftAP captive portal built purely on CircuitPython built-ins (`wifi`, `socketpool`, `json`, `hashlib`, `os`, `time`).
- **WPA2 AP + QR sticker (not Open AP):** Protect the temporary setup AP with WPA2-PSK so neighbors cannot hijack a node during a router outage. Pair with a printable Wi-Fi QR code (`WIFI:T:WPA;S:...;P:...;;`) sized for the bottom of the 3D-printed enclosure for 1-tap iPhone Camera join.
- **Zero-USB OTA compatibility for Node #1:** Use `WIFI_SETUP_PASSWORD` from `settings.toml` if configured (8–63 printable ASCII chars); when absent (e.g., on already-deployed Node #1 right after OTA), deterministically derive a 12-character unambiguous Base32 passphrase from `SHA-256("air-sensor-ap:" + SENSOR_DEVICE_ID + ":" + FIREBASE_DEVICE_PASSWORD)` (same function used by both `firmware/wifi_portal.py` and `scripts/generate_wifi_qr.py`, zero hardcoded passwords in Git).
- **Immutable `settings.toml` & zero cloud Wi-Fi passwords:** Never rewrite `settings.toml` on the device; persist added networks in `/wifi_override.json` (ordered list of up to 5 `{ssid, password}` entries, with `settings.toml` always appended as final fallback). Wi-Fi passwords never leave the local network or touch Cloud Firestore.
- **No `firestore.rules` changes required:** `device_configs/{deviceId}` is Admin-SDK-written and only validates optional `floor` on device `get`; `firmware_releases/{version}/files/{fileId}` already permits `wifi_portal.py` via `isOtaFilename()`.
- **No `boot.py` / `code.py` changes:** Wall-power `/` is already mounted read-write (`readonly=False`) by `boot.py`, and `code.py` remains immutable.
- **Coexistence with active multi-room plan:** Can be executed independently before or after Steps 26–29 ([`docs/plans/2026-11-27-multi-room-energy-experiments.md`](./2026-11-27-multi-room-energy-experiments.md)), targeting the next firmware version bump when released.

---

## Phases & Validation Gates

### Phase 0: Baseline Verification
**Changes:**
- [x] Confirm a clean, passing baseline across secret hygiene, firmware unit tests, backend TypeScript suites, and web dashboard checks before modifying any code.

**Validation Gate 0:**
- Command / check: `./scripts/check-secrets.sh && python3 scripts/test_firmware_local.py && npm --prefix functions test && node scripts/verify_web_dashboard.mjs`
- Expected result: All four commands exit `0` with zero secret findings and all offline test suites passing.
- If it fails: Inspect the failing script's output and resolve any pre-existing drift before starting Phase 1.

---

### Phase 1: Multi-SSID Store & WPA2 Passphrase Derivation
**Changes:**
- [x] **Multi-SSID Credential Store & AP Passphrase Derivation (`firmware/wifi_portal.py`):**
  - Implement `/wifi_override.json` atomic load/save/dedup storing an ordered list of up to 5 `{ssid, password}` entries (`.tmp` → `os.rename()` + `os.sync()`, with `settings.toml` always appended as the final fallback and automatic self-recovery on corrupt/partial JSON).
  - Implement `derive_setup_ap_credentials(device_id, device_password, explicit_password=None)` producing SSID `AirSensor-<device_id>` (clamped to <=32 UTF-8 bytes) and using explicit `WIFI_SETUP_PASSWORD` when valid (8–63 printable ASCII chars) or a deterministic 12-character unambiguous Base32 passphrase from `SHA-256("air-sensor-ap:" + SENSOR_DEVICE_ID + ":" + FIREBASE_DEVICE_PASSWORD)`.
- [x] **Multi-SSID Connection Loop (`firmware/app.py`):**
  - Upgrade `ensure_wifi()` to try known networks in priority order (scanning visible 2.4 GHz SSIDs first to skip out-of-range networks quickly, while retaining direct-connect fallback for hidden SSIDs).
- [x] **Template, Gitignore & Unit Tests (`firmware/settings.toml.example`, `.gitignore`, `scripts/test_firmware_local.py`):**
  - Document optional `WIFI_SETUP_PASSWORD` in `firmware/settings.toml.example`.
  - Add `wifi_override.json` (and `wifi_override.json.tmp`) to `.gitignore`.
  - Add offline unit tests covering atomic save/load, 5-network FIFO/dedup cap, `settings.toml` fallback ordering, corrupt-JSON recovery, and deterministic passphrase derivation.

**Validation Gate 1:**
- Command / check: `python3 scripts/test_firmware_local.py && ./scripts/check-secrets.sh`
- Expected result: All firmware unit tests (including new multi-SSID and passphrase tests) pass and `./scripts/check-secrets.sh` reports zero secret findings.
- If it fails: Inspect `scripts/test_firmware_local.py` failure traces for atomic rename/encoding edge cases or check `.gitignore`/regex matches if `./scripts/check-secrets.sh` flags anything.

---

### Phase 2: Pure-Python SoftAP Captive Portal & OTA Bundling
**Changes:**
- [x] **Pre-AP 2.4 GHz Scan & SoftAP Captive Portal (`firmware/wifi_portal.py`):**
  - Scan visible 2.4 GHz networks *before* calling `wifi.radio.start_ap()` (deduped by strongest RSSI, sorted strongest-first, top 15) so users never accidentally enter a 5 GHz-only SSID.
  - Start WPA2 SoftAP (`wifi.radio.start_ap(...)` with defensive `stop_ap()` / `stop_station()` cleanup) and pulse the onboard NeoPixel purple (`COLOR_PURPLE = (160, 0, 255)`).
  - Serve a non-blocking `socketpool` UDP port-53 wildcard DNS responder + TCP port-80 minimal HTTP server:
    - Captive-portal OS probes (`/hotspot-detect.html`, `/generate_204`, `/connecttest.txt`, `/fwlink`) → `302 Found` to `http://192.168.4.1/`.
    - `GET /` → mobile-friendly setup form listing scanned 2.4 GHz SSIDs + manual SSID input + password field (never echoing stored passwords).
    - `POST /save` → validate & atomically write `/wifi_override.json`, return confirmation page, close sockets, call `wifi.radio.stop_ap()`, and call `microcontroller.reset()` for clean ESP-IDF radio and heap state.
- [x] **Watchdog, Self-Healing Timeout & Auto-Fallback (`firmware/app.py`):**
  - Feed the 60s hardware watchdog (`feed_watchdog()`) every `<=0.25s` inside the non-blocking HTTP/DNS poll loop.
  - Enforce a self-healing timeout (`WIFI_PORTAL_TIMEOUT_SECONDS = 480`, extending while actively used, then cleanly stopping the AP and resuming normal Wi-Fi retries so temporary router reboots never strand a node).
  - Skip AP setup mode when `ota_updater.is_fs_readonly()` is `True` (USB maintenance mode).
  - Trigger automatic SoftAP fallback after `WIFI_FAILURES_BEFORE_PORTAL = 4` consecutive failed connection cycles on wall power.
- [x] **OTA Release Bundling (`functions/src/scripts/publishRelease.ts`, `functions/src/scripts/verifyRelease.ts`, `scripts/test_firmware_local.py`):**
  - Add `"wifi_portal.py"` to `OPTIONAL_OTA_FILES` in `functions/src/scripts/publishRelease.ts` and cover bundling in `functions/src/scripts/verifyRelease.ts`.
  - Add offline HTTP/DNS parser, captive-portal probe redirect, and form-submission unit tests in `scripts/test_firmware_local.py`.

**Validation Gate 2:**
- Command / check: `python3 scripts/test_firmware_local.py && npm --prefix functions run verify:release && ./scripts/check-secrets.sh`
- Expected result: All firmware portal/HTTP/DNS tests and OTA release verification checks pass with zero secret-scan findings.
- If it fails: Check mock socketpool behavior in `scripts/test_firmware_local.py` or `OPTIONAL_OTA_FILES` manifest assertions in `functions/src/scripts/verifyRelease.ts`.

---

### Phase 3: Printable QR Case-Sticker Generator
**Changes:**
- [x] **Local QR Sticker CLI (`scripts/generate_wifi_qr.py`):**
  - Read gitignored `firmware/settings.toml` (or accept `--device-id` + env/prompt) and reuse the exact `derive_setup_ap_credentials()` function + Wi-Fi QR payload escaping (`WIFI:T:WPA;S:...;P:...;;`).
  - Generate a compact printable SVG sticker (`~30 × 38 mm`) sized for the underside of the 3D-printed enclosure (QR matrix + `AirSensor-<device_id>` caption + short fallback note).
  - Default output to gitignored `local_media_raw/qr_stickers/` and refuse writing into tracked repository paths unless explicitly overridden.
  - Support `--dry-run` (verifies parsing and prints redacted diagnostics without printing passphrases or writing files).
- [x] **CLI Tests (`scripts/test_firmware_local.py`):**
  - Verify QR payload escaping for special characters (`\`, `;`, `,`, `:`), SVG structure generation, tracked-path refusal, and `--dry-run` redaction.

**Validation Gate 3:**
- Command / check: `python3 scripts/test_firmware_local.py && python3 scripts/generate_wifi_qr.py --settings firmware/settings.toml.example --dry-run && ./scripts/check-secrets.sh`
- Expected result: QR unit tests pass, `--dry-run` completes cleanly with redacted output and zero files written, and `./scripts/check-secrets.sh` exits `0`.
- If it fails: Inspect `scripts/generate_wifi_qr.py` TOML parsing, QR matrix encoding, or `--dry-run` redaction output.

---

### Phase 4: On-Demand Dashboard "Change Wi-Fi" Trigger (`wifi_setup_requested_at`)
**Changes:**
- [x] **Backend Service & API Route (`functions/src/services/firestore/types.ts`, `functions/src/services/firestore/deviceConfigs.ts`, `functions/src/api/routes/devices.ts`, `functions/src/api/types.ts`, `functions/src/scripts/verifyApi.ts`):**
  - Add optional `wifi_setup_requested_at: string | null` to `DeviceConfig`.
  - Add `requestDeviceWifiSetup()` using `mutateDeviceConfigWithDefaults()` and preserve `wifi_setup_requested_at` across config, reboot, and target-firmware mutations.
  - Add `POST /api/devices/:deviceId/wifi-setup` route (WorkOS owner-allowlisted, invalidating `overview` cache).
  - Add API unit/integration checks in `functions/src/scripts/verifyApi.ts`.
- [x] **Firmware One-Shot Polling (`firmware/firestore_client.py`, `firmware/app.py`, `scripts/test_firmware_local.py`):**
  - Parse `wifi_setup_requested_at` in `normalize_device_config()`.
  - Extract a shared `should_trigger_one_shot()` helper used by both `reboot_requested_at` and `wifi_setup_requested_at`.
  - Track `last_handled_wifi_setup_req` in RAM (alongside `microcontroller.reset()` on save) so a timed-out portal never loops infinitely on an un-cleared timestamp.
- [x] **Web Dashboard UI (`web/index.html`, `web/api.js`, `web/app.js`, `web/styles.css`, `scripts/verify_web_dashboard.mjs`):**
  - Add a **Change Wi-Fi Network** button + confirmation `<dialog>` in the Device Settings drawer explaining the 3-step QR-scan setup flow, and add semantics checks in `scripts/verify_web_dashboard.mjs`.

*(Offline Validation Gate 4 passed; `firebase deploy --only functions,hosting` succeeded and live smoke checks—`GET /health` 200, live Hosting UI contains `open-wifi-setup-confirm-btn` & `wifi-setup-dialog`, and unauthenticated `POST /api/devices/feather-s3-01/wifi-setup` returned `401`—passed on 2026-12-04.)*

**Validation Gate 4 (Offline + Cloud Deploy Gate):**
- Command / check:
  1. `npm --prefix functions test && node scripts/verify_web_dashboard.mjs && python3 scripts/test_firmware_local.py && ./scripts/check-secrets.sh`
  2. Live Cloud Deploy Gate: `firebase deploy --only functions,hosting`, then verify `POST /api/devices/:deviceId/wifi-setup` returns `401` unauthenticated and `200` with `wifi_setup_requested: true` when authenticated.
- Expected result: All offline suites pass cleanly; deployed Cloud Function and Hosting UI serve the new endpoint and Device Settings trigger with zero unauthenticated access.
- If it fails: Check `mutateDeviceConfigWithDefaults()` field preservation in `deviceConfigs.ts`, `matchDeviceConfigRoute()` regex in `devices.ts`, or `firebase functions:log --only mcp`.

---

### Phase 5: `[HUMAN]` Hardware & iPhone Live Walkthrough
**Changes:**
- [ ] **Area 1 — Cloud OTA Rollout:** Publish and promote the firmware bundle including `wifi_portal.py` to Node #1 via the Dashboard **Fleet & Firmware** tab; verify clean boot and continuous Firestore telemetry.
- [ ] **Area 2 — QR Sticker & iOS Captive Portal:** Generate a QR sticker from local `firmware/settings.toml`, scan with iPhone Camera, verify 1-tap join to `AirSensor-feather-s3-01` and automatic iOS captive portal popup.
- [ ] **Area 3 — Dashboard Trigger & Live Network Switch:** Trigger **Change Wi-Fi Network** from the live Web Dashboard → switch Node #1 to a phone hotspot or secondary 2.4 GHz network → confirm telemetry resumes → switch back to primary home Wi-Fi.
- [ ] **Area 4 — Self-Healing Timeout:** Simulate unreachable Wi-Fi → verify AP starts after ~4 failed retries, exits cleanly after ~8 minutes if untouched, and reconnects automatically once primary Wi-Fi returns.

**Validation Gate 5:**
- Command / check: Live visual/hardware observation across Areas 1–4 plus Firestore `devices/feather-s3-01` `last_seen_at` advancing after switching networks.
- Expected result: Node #1 switches networks wirelessly from iPhone Safari/captive portal with zero USB intervention and recovers automatically from transient Wi-Fi loss.
- If it fails: Connect via USB maintenance mode to inspect serial console logs (`[Wi-Fi]`, `[Portal]`) and `/boot_error.txt` without risking `settings.toml`.

---

### Phase 6: Documentation & Onboarding Update
**Changes:**
- [ ] Author `docs/16-wifi-provisioning-and-qr-setup.md` documenting the SoftAP + multi-SSID architecture, WPA2 vs Open AP security rationale, QR sticker printing, iOS captive-portal UX, and ESP-IDF/CircuitPython troubleshooting lessons learned during Phase 5.
- [ ] Index Guide 16 in `README.md`, update `IMPLEMENTATION_PLAN.md` Step 30 checkboxes, and mark this plan's **Status** as `Complete`.

**Final Validation Gate:**
- Command / check: `./scripts/check-secrets.sh && python3 scripts/test_firmware_local.py && npm --prefix functions test && node scripts/verify_web_dashboard.mjs`
- Expected result: All four commands exit `0` with zero secret findings, zero broken links, and all tests passing.

---

## Key Pitfalls & Guardrails
- **ESP-IDF AP↔STA channel & SocketPool state quirks:** Always scan visible 2.4 GHz networks *before* calling `wifi.radio.start_ap()`, defensively stop any stale AP/station state on entry, and call `microcontroller.reset()` after saving `/wifi_override.json` rather than switching directly from AP back to STA in the same runtime.
- **60s hardware watchdog safety:** Keep the HTTP/DNS portal poll loop non-blocking with `<=0.25s` ticks and call `feed_watchdog()` on every iteration so a user typing credentials never triggers a watchdog reboot.
- **`wifi_setup_requested_at` loop prevention:** Track `last_handled_wifi_setup_req` in RAM and enforce `boot_epoch` / max-age checks via `should_trigger_one_shot()` so a timed-out portal does not re-enter AP mode every cycle.
- **2.4 GHz-only filtering:** Pre-AP scanning surfaces only 2.4 GHz networks compatible with the ESP32-S3 radio, avoiding silent connection failures caused by typing a 5 GHz-only SSID.
- **Zero credential exposure:** Never echo saved Wi-Fi passwords in portal HTML, never print passphrases in `--dry-run`, never write Wi-Fi passwords to Cloud Firestore, and never store `/wifi_override.json` or generated QR SVGs in tracked Git paths.
