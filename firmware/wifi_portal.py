"""Multi-SSID fallback store and WPA2 setup AP helpers for Adafruit Feather ESP32-S3.

Pure-Python module compatible with both CircuitPython 9/10 and CPython 3.9+ (for
offline verification on macOS/Linux and QR sticker parity). Hardware modules
(`wifi`, `socketpool`, `microcontroller`) are imported lazily only inside runtime
hardware functions so offline tests and host CLIs can import this module cleanly.
"""

import hashlib
import json
import os

WIFI_OVERRIDE_FILENAME = "wifi_override.json"
MAX_SAVED_NETWORKS = 5
AP_SSID_PREFIX = "AirSensor-"
AP_BASE32_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"
AP_DERIVED_PASSWORD_LEN = 12
MAX_SSID_BYTES = 32
MIN_WPA2_PASSWORD_LEN = 8
MAX_WPA2_PASSWORD_LEN = 63
DEFAULT_AP_IP = "192.168.4.1"


def _join(root_dir, name):
    if root_dir == "/":
        return "/" + name
    return root_dir.rstrip("/") + "/" + name


def _exists(path):
    try:
        os.stat(path)
        return True
    except OSError:
        return False


def _sync_fs():
    if hasattr(os, "sync"):
        try:
            os.sync()
        except Exception:
            pass


def _sha256_bytes(data_bytes):
    """Return raw 32-byte SHA-256 digest (CircuitPython + CPython safe)."""
    if hasattr(hashlib, "sha256"):
        return hashlib.sha256(data_bytes).digest()
    h = hashlib.new("sha256")
    h.update(data_bytes)
    return h.digest()


def build_setup_ap_ssid(device_id):
    """Build a <=32-byte UTF-8 SoftAP SSID (`AirSensor-<device_id>`)."""
    slug = str(device_id or "").strip() or "node"
    raw = (AP_SSID_PREFIX + slug).encode("utf-8")
    if len(raw) <= MAX_SSID_BYTES:
        return raw.decode("utf-8")
    # Truncate cleanly on a UTF-8 character boundary.
    trimmed = raw[:MAX_SSID_BYTES]
    while trimmed:
        try:
            return trimmed.decode("utf-8")
        except UnicodeError:
            trimmed = trimmed[:-1]
    return AP_SSID_PREFIX.rstrip("-")


def is_valid_wpa2_password(password):
    """Return True iff `password` is 8-63 printable ASCII characters."""
    if not isinstance(password, str):
        return False
    if not (MIN_WPA2_PASSWORD_LEN <= len(password) <= MAX_WPA2_PASSWORD_LEN):
        return False
    for ch in password:
        code = ord(ch)
        if code < 32 or code > 126:
            return False
    return True


def derive_setup_ap_credentials(device_id, device_password, explicit_password=None):
    """Return `(ap_ssid, ap_password)` for the node's WPA2 setup SoftAP.

    Uses `explicit_password` (`WIFI_SETUP_PASSWORD` from `settings.toml`) when
    provided and non-empty. Otherwise deterministically derives a 12-character
    unambiguous Base32 passphrase from `SENSOR_DEVICE_ID` and
    `FIREBASE_DEVICE_PASSWORD` so already-deployed nodes work immediately after
    Cloud OTA with zero USB edits and match `scripts/generate_wifi_qr.py`.
    """
    ap_ssid = build_setup_ap_ssid(device_id)

    if explicit_password is not None:
        trimmed = str(explicit_password).strip()
        if trimmed != "":
            if not is_valid_wpa2_password(trimmed):
                raise ValueError(
                    "WIFI_SETUP_PASSWORD must be 8-63 printable ASCII characters."
                )
            return ap_ssid, trimmed

    seed_id = str(device_id or "").strip()
    seed_pw = str(device_password or "")
    if not seed_id or not seed_pw:
        raise ValueError(
            "SENSOR_DEVICE_ID and FIREBASE_DEVICE_PASSWORD are required to derive AP credentials."
        )

    payload = "air-sensor-ap:{}:{}".format(seed_id, seed_pw).encode("utf-8")
    digest = _sha256_bytes(payload)
    chars = []
    for i in range(AP_DERIVED_PASSWORD_LEN):
        chars.append(AP_BASE32_ALPHABET[digest[i] & 0x1F])
    return ap_ssid, "".join(chars)


def validate_wifi_credentials(ssid, password):
    """Validate Wi-Fi station SSID and passphrase (`""` allowed for open Wi-Fi)."""
    if not isinstance(ssid, str):
        raise ValueError("Wi-Fi SSID must be text.")
    if "\r" in ssid or "\n" in ssid or "\x00" in ssid:
        raise ValueError("Wi-Fi SSID contains invalid control characters.")
    ssid_bytes = ssid.encode("utf-8")
    if len(ssid_bytes) < 1 or len(ssid_bytes) > MAX_SSID_BYTES:
        raise ValueError("Wi-Fi SSID must be 1 to 32 UTF-8 bytes.")

    if password is None:
        password = ""
    if not isinstance(password, str):
        raise ValueError("Wi-Fi password must be text.")
    if "\r" in password or "\n" in password or "\x00" in password:
        raise ValueError("Wi-Fi password contains invalid control characters.")
    if password != "" and (
        len(password) < MIN_WPA2_PASSWORD_LEN or len(password) > MAX_WPA2_PASSWORD_LEN
    ):
        raise ValueError(
            "Wi-Fi password must be empty (open network) or 8-63 characters."
        )

    return ssid, password


def _read_networks_file(path):
    """Parse and validate a `wifi_override.json` file, returning list or None."""
    if not _exists(path):
        return None
    try:
        with open(path, "r", encoding="utf-8") as fh:
            raw = fh.read()
        parsed = json.loads(raw)
    except Exception:
        return None

    if not isinstance(parsed, dict):
        return None
    raw_list = parsed.get("networks")
    if not isinstance(raw_list, list):
        return None

    seen_ssids = set()
    cleaned = []
    for item in raw_list:
        if not isinstance(item, dict):
            continue
        ssid = item.get("ssid")
        password = item.get("password", "")
        try:
            valid_ssid, valid_pw = validate_wifi_credentials(ssid, password)
        except ValueError:
            continue
        if valid_ssid in seen_ssids:
            continue
        seen_ssids.add(valid_ssid)
        cleaned.append({"ssid": valid_ssid, "password": valid_pw})
        if len(cleaned) >= MAX_SAVED_NETWORKS:
            break
    return cleaned


def load_saved_networks(root_dir="/"):
    """Load saved Wi-Fi networks from `/wifi_override.json` (with `.bak` fallback)."""
    live_path = _join(root_dir, WIFI_OVERRIDE_FILENAME)
    live_networks = _read_networks_file(live_path)
    if live_networks is not None:
        return live_networks

    bak_path = _join(root_dir, WIFI_OVERRIDE_FILENAME + ".bak")
    bak_networks = _read_networks_file(bak_path)
    if bak_networks is not None:
        return bak_networks
    return []


def save_network(ssid, password, root_dir="/"):
    """Validate and atomically prepend `(ssid, password)` to `/wifi_override.json`."""
    valid_ssid, valid_pw = validate_wifi_credentials(ssid, password)
    existing = load_saved_networks(root_dir=root_dir)

    updated = [{"ssid": valid_ssid, "password": valid_pw}]
    for entry in existing:
        if entry["ssid"] != valid_ssid:
            updated.append(entry)
        if len(updated) >= MAX_SAVED_NETWORKS:
            break

    payload = json.dumps({"version": 1, "networks": updated})
    live_path = _join(root_dir, WIFI_OVERRIDE_FILENAME)
    tmp_path = _join(root_dir, WIFI_OVERRIDE_FILENAME + ".tmp")
    bak_path = _join(root_dir, WIFI_OVERRIDE_FILENAME + ".bak")

    with open(tmp_path, "w", encoding="utf-8") as fh:
        fh.write(payload)
        fh.flush()
    _sync_fs()

    if _exists(bak_path):
        os.remove(bak_path)
    if _exists(live_path):
        os.rename(live_path, bak_path)
    os.rename(tmp_path, live_path)
    _sync_fs()

    return updated


def build_wifi_candidates(base_ssid, base_password, root_dir="/"):
    """Return ordered deduplicated `(ssid, password)` tuples to try on connect.

    Saved override networks come first in most-recent-first order, followed by
    `settings.toml` credentials as the final fallback (kept even if an override
    shares the same SSID with a different/mistyped passphrase).
    """
    candidates = []
    seen_pairs = set()

    for entry in load_saved_networks(root_dir=root_dir):
        pair = (entry["ssid"], entry["password"])
        if pair not in seen_pairs:
            seen_pairs.add(pair)
            candidates.append(pair)

    if isinstance(base_ssid, str) and base_ssid != "":
        base_pw = "" if base_password is None else str(base_password)
        base_pair = (base_ssid, base_pw)
        if base_pair not in seen_pairs:
            seen_pairs.add(base_pair)
            candidates.append(base_pair)

    return candidates


def scan_24ghz_networks(wifi_radio, max_results=15, feed_watchdog_fn=None):
    """Scan nearby 2.4 GHz Wi-Fi networks sorted strongest-first, deduped by SSID."""
    if wifi_radio is None:
        return []

    by_ssid = {}
    try:
        scanner = wifi_radio.start_scanning_networks()
        for net in scanner:
            if feed_watchdog_fn is not None:
                feed_watchdog_fn()
            raw_ssid = getattr(net, "ssid", None)
            if not raw_ssid:
                continue
            ssid = str(raw_ssid)
            if ssid == "":
                continue
            rssi = int(getattr(net, "rssi", -100))
            channel = int(getattr(net, "channel", 0))
            existing = by_ssid.get(ssid)
            if existing is None or rssi > existing["rssi"]:
                by_ssid[ssid] = {"ssid": ssid, "rssi": rssi, "channel": channel}
    finally:
        try:
            wifi_radio.stop_scanning_networks()
        except Exception:
            pass

    results = list(by_ssid.values())
    results.sort(key=lambda item: item["rssi"], reverse=True)
    if max_results is not None and max_results > 0:
        return results[:max_results]
    return results
