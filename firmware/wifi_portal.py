"""Multi-SSID fallback store and WPA2 setup AP helpers for Adafruit Feather ESP32-S3.

Pure-Python module compatible with both CircuitPython 9/10 and CPython 3.9+ (for
offline verification on macOS/Linux and QR sticker parity). Hardware modules
(`wifi`, `socketpool`, `microcontroller`) are imported lazily only inside runtime
hardware functions so offline tests and host CLIs can import this module cleanly.
"""

import gc
import hashlib
import json
import os
import time

WIFI_OVERRIDE_FILENAME = "wifi_override.json"
MAX_SAVED_NETWORKS = 5
AP_SSID_PREFIX = "AirSensor-"
AP_BASE32_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"
AP_DERIVED_PASSWORD_LEN = 12
MAX_SSID_BYTES = 32
MIN_WPA2_PASSWORD_LEN = 8
MAX_WPA2_PASSWORD_LEN = 63
DEFAULT_AP_IP = "192.168.4.1"
COLOR_PURPLE = (160, 0, 255)
MAX_HTTP_REQUEST_BYTES = 4096
CAPTIVE_PROBE_PATHS = (
    "/hotspot-detect.html",
    "/library/test/success.html",
    "/generate_204",
    "/gen_204",
    "/connecttest.txt",
    "/ncsi.txt",
    "/fwlink",
    "/redirect",
)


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


def url_decode(raw_str):
    """Decode `application/x-www-form-urlencoded` text to UTF-8 string."""
    if not raw_str:
        return ""
    s = str(raw_str).replace("+", " ")
    out = bytearray()
    i = 0
    n = len(s)
    while i < n:
        ch = s[i]
        if ch == "%" and i + 2 < n:
            hex_pair = s[i + 1 : i + 3]
            try:
                out.append(int(hex_pair, 16))
                i += 3
                continue
            except ValueError:
                pass
        out.extend(ch.encode("utf-8"))
        i += 1
    return out.decode("utf-8", "replace")


def parse_form_urlencoded(body_str):
    """Parse `application/x-www-form-urlencoded` body into a decoded dict."""
    result = {}
    if not body_str:
        return result
    for pair in str(body_str).split("&"):
        if not pair:
            continue
        if "=" in pair:
            k, v = pair.split("=", 1)
        else:
            k, v = pair, ""
        key = url_decode(k)
        if key:
            result[key] = url_decode(v)
    return result


def html_escape(text):
    """Escape HTML special characters (`&`, `<`, `>`, `"`, `'`)."""
    s = str(text or "")
    s = s.replace("&", "&amp;")
    s = s.replace("<", "&lt;")
    s = s.replace(">", "&gt;")
    s = s.replace('"', "&quot;")
    s = s.replace("'", "&#x27;")
    return s


def _parse_ipv4_octets(ip_str):
    parts = str(ip_str or DEFAULT_AP_IP).split(".")
    if len(parts) != 4:
        return bytes((192, 168, 4, 1))
    octets = []
    for part in parts:
        val = int(part)
        if val < 0 or val > 255:
            return bytes((192, 168, 4, 1))
        octets.append(val)
    return bytes(octets)


def build_dns_response(query_bytes, ip_str=DEFAULT_AP_IP):
    """Build a wildcard DNS response pointing queries to `ip_str` (NOERROR empty for AAAA)."""
    if not isinstance(query_bytes, (bytes, bytearray)) or len(query_bytes) < 12:
        return None
    qdcount = (query_bytes[4] << 8) | query_bytes[5]
    if qdcount < 1:
        return None

    idx = 12
    total_len = len(query_bytes)
    while idx < total_len:
        label_len = query_bytes[idx]
        if label_len == 0:
            idx += 1
            break
        if (label_len & 0xC0) != 0:
            return None
        idx += 1 + label_len
        if idx > total_len:
            return None
    else:
        return None

    if idx + 4 > total_len:
        return None

    qtype = (query_bytes[idx] << 8) | query_bytes[idx + 1]
    q_end = idx + 4
    question = bytes(query_bytes[12:q_end])
    txid = bytes(query_bytes[0:2])

    # Return empty NOERROR for AAAA (type 28) so iOS/macOS immediately uses IPv4 A.
    if qtype == 28:
        header = txid + b"\x81\x80\x00\x01\x00\x00\x00\x00\x00\x00"
        return header + question

    ip_bytes = _parse_ipv4_octets(ip_str)
    header = txid + b"\x81\x80\x00\x01\x00\x01\x00\x00\x00\x00"
    answer = b"\xc0\x0c\x00\x01\x00\x01\x00\x00\x00\x3c\x00\x04" + ip_bytes
    return header + question + answer


def parse_http_request(raw_bytes):
    """Parse raw HTTP/1.x bytes into `(method, path, headers_lower, body_bytes)` or None."""
    if not isinstance(raw_bytes, (bytes, bytearray)):
        return None
    sep_idx = raw_bytes.find(b"\r\n\r\n")
    if sep_idx < 0:
        return None

    header_block = bytes(raw_bytes[:sep_idx]).decode("utf-8", "replace")
    body_bytes = bytes(raw_bytes[sep_idx + 4 :])
    lines = header_block.split("\r\n")
    if not lines:
        return None

    parts = lines[0].split(" ")
    if len(parts) < 2:
        return None
    method = parts[0].strip().upper()
    raw_target = parts[1].strip()
    if not method or not raw_target:
        return None
    path = raw_target.split("?", 1)[0]

    headers = {}
    for line in lines[1:]:
        if ":" not in line:
            continue
        k, v = line.split(":", 1)
        key = k.strip().lower()
        if key:
            headers[key] = v.strip()

    return method, path, headers, body_bytes


def render_setup_page(device_id, scanned_networks, saved_count, error_message=None):
    """Render a compact, mobile-friendly Wi-Fi setup HTML page (never echoes passwords)."""
    safe_dev = html_escape(device_id or "sensor")
    options_html = ['<option value="">-- Select a 2.4 GHz network --</option>']
    for item in scanned_networks or ():
        ssid = item.get("ssid", "")
        if not ssid:
            continue
        rssi = item.get("rssi", -100)
        safe_ssid = html_escape(ssid)
        options_html.append(
            '<option value="{}">{} ({} dBm)</option>'.format(
                safe_ssid, safe_ssid, int(rssi)
            )
        )

    err_html = ""
    if error_message:
        err_html = '<div class="err">{}</div>'.format(html_escape(error_message))

    return (
        "<!doctype html><html><head><meta charset=utf-8>"
        '<meta name=viewport content="width=device-width,initial-scale=1">'
        "<title>AirSensor Wi-Fi Setup</title><style>"
        "body{font-family:-apple-system,sans-serif;background:#0f172a;color:#e2e8f0;"
        "margin:0;padding:16px}main{max-width:420px;margin:0 auto;background:#1e293b;"
        "border-radius:12px;padding:18px;border:1px solid #334155}"
        "h1{font-size:1.2rem;margin:0 0 6px}p{font-size:.9rem;color:#94a3b8;margin:0 0 14px}"
        "label{display:block;font-size:.85rem;font-weight:600;margin:12px 0 4px}"
        "select,input{width:100%;box-sizing:border-box;padding:10px;border-radius:8px;"
        "border:1px solid #475569;background:#0f172a;color:#f8fafc;font-size:1rem}"
        "button{margin-top:16px;width:100%;padding:12px;border:0;border-radius:8px;"
        "background:#38bdf8;color:#0f172a;font-weight:700;font-size:1rem;cursor:pointer}"
        ".err{background:#7f1d1d;color:#fecaca;padding:10px;border-radius:8px;margin-bottom:10px;font-size:.9rem}"
        ".meta{margin-top:12px;font-size:.8rem;color:#94a3b8}"
        "</style></head><body><main>"
        "<h1>Wi-Fi Setup &middot; " + safe_dev + "</h1>"
        "<p>Choose a 2.4 GHz Wi-Fi network for this air sensor. Passwords stay local on the device.</p>"
        + err_html
        + '<form method=post action="/save">'
        "<label for=ssid_select>Nearby 2.4 GHz Networks</label>"
        "<select id=ssid_select name=ssid_select>"
        + "".join(options_html)
        + "</select>"
        "<label for=ssid_manual>Or Enter Hidden/Custom SSID</label>"
        '<input id=ssid_manual name=ssid_manual maxlength=32 placeholder="Optional manual SSID">'
        "<label for=password>Wi-Fi Password (leave blank if open)</label>"
        '<input id=password name=password type=password maxlength=63 autocomplete=off>'
        "<button type=submit>Save &amp; Connect</button></form>"
        '<p class="meta">Saved override networks on device: '
        + str(int(saved_count))
        + " (plus settings.toml fallback).</p>"
        "</main></body></html>"
    )


def _render_saved_page(device_id, saved_ssid):
    safe_dev = html_escape(device_id or "sensor")
    safe_ssid = html_escape(saved_ssid)
    return (
        "<!doctype html><html><head><meta charset=utf-8>"
        '<meta name=viewport content="width=device-width,initial-scale=1">'
        "<title>Wi-Fi Saved</title><style>"
        "body{font-family:-apple-system,sans-serif;background:#0f172a;color:#e2e8f0;"
        "margin:0;padding:16px}main{max-width:420px;margin:0 auto;background:#1e293b;"
        "border-radius:12px;padding:18px;border:1px solid #334155}"
        "h1{font-size:1.2rem;color:#4ade80;margin:0 0 8px}p{font-size:.95rem;line-height:1.45}"
        "</style></head><body><main>"
        "<h1>Credentials Saved</h1>"
        "<p><strong>" + safe_dev + "</strong> saved <strong>" + safe_ssid + "</strong> "
        "and is rebooting to connect. You can close this window now.</p>"
        "</main></body></html>"
    )


def handle_http_request(
    method,
    path,
    headers,
    body_bytes,
    *,
    device_id,
    scanned_networks,
    saved_count,
    ap_ip=DEFAULT_AP_IP,
    root_dir="/",
):
    """Handle one parsed HTTP request and return response metadata dict."""
    portal_url = "http://{}/".format(ap_ip)
    host = str((headers or {}).get("host", "")).strip().lower()
    allowed_hosts = (ap_ip.lower(), "{}:80".format(ap_ip.lower()))

    if path in CAPTIVE_PROBE_PATHS or (host and host not in allowed_hosts):
        return {
            "status_code": 302,
            "status_text": "Found",
            "content_type": "text/plain; charset=utf-8",
            "body": "Redirecting to Wi-Fi setup...\n",
            "headers": {"Location": portal_url, "Cache-Control": "no-store"},
            "saved_ssid": None,
        }

    if method == "GET" and path == "/":
        return {
            "status_code": 200,
            "status_text": "OK",
            "content_type": "text/html; charset=utf-8",
            "body": render_setup_page(device_id, scanned_networks, saved_count),
            "headers": {"Cache-Control": "no-store"},
            "saved_ssid": None,
        }

    if method == "POST" and path == "/save":
        form = parse_form_urlencoded(
            (body_bytes or b"").decode("utf-8", "replace")
        )
        manual = str(form.get("ssid_manual", "")).strip()
        selected = str(form.get("ssid_select", "")).strip()
        fallback_ssid = str(form.get("ssid", "")).strip()
        chosen_ssid = manual or selected or fallback_ssid
        password = str(form.get("password", ""))

        try:
            updated = save_network(chosen_ssid, password, root_dir=root_dir)
        except ValueError as err:
            return {
                "status_code": 400,
                "status_text": "Bad Request",
                "content_type": "text/html; charset=utf-8",
                "body": render_setup_page(
                    device_id,
                    scanned_networks,
                    saved_count,
                    error_message=str(err),
                ),
                "headers": {"Cache-Control": "no-store"},
                "saved_ssid": None,
            }

        saved_ssid = updated[0]["ssid"] if updated else chosen_ssid
        return {
            "status_code": 200,
            "status_text": "OK",
            "content_type": "text/html; charset=utf-8",
            "body": _render_saved_page(device_id, saved_ssid),
            "headers": {"Cache-Control": "no-store"},
            "saved_ssid": saved_ssid,
        }

    return {
        "status_code": 302,
        "status_text": "Found",
        "content_type": "text/plain; charset=utf-8",
        "body": "Redirecting...\n",
        "headers": {"Location": portal_url, "Cache-Control": "no-store"},
        "saved_ssid": None,
    }


def format_http_response(
    status_code, status_text, content_type, body_str, extra_headers=None
):
    """Format an HTTP/1.1 response with Content-Length and Connection: close."""
    body_bytes = str(body_str or "").encode("utf-8")
    lines = [
        "HTTP/1.1 {} {}".format(int(status_code), status_text),
        "Content-Type: {}".format(content_type),
        "Content-Length: {}".format(len(body_bytes)),
        "Connection: close",
    ]
    if extra_headers:
        for k, v in extra_headers.items():
            lines.append("{}: {}".format(k, v))
    header_bytes = ("\r\n".join(lines) + "\r\n\r\n").encode("utf-8")
    return header_bytes + body_bytes


def _default_reset():
    import microcontroller

    microcontroller.reset()


def _sock_sendto(sock, payload, addr):
    if hasattr(sock, "sendto"):
        sock.sendto(payload, addr)


def _sock_recvfrom(sock, buf):
    if hasattr(sock, "recvfrom_into"):
        nbytes, addr = sock.recvfrom_into(buf)
        return bytes(buf[:nbytes]), addr
    data, addr = sock.recvfrom(len(buf))
    return data, addr


def _sock_recv_some(sock, max_bytes):
    if hasattr(sock, "recv_into"):
        buf = bytearray(max_bytes)
        nbytes = sock.recv_into(buf)
        return bytes(buf[:nbytes])
    return sock.recv(max_bytes)


def _sock_send_all(sock, payload):
    if hasattr(sock, "sendall"):
        sock.sendall(payload)
        return
    view = memoryview(payload)
    sent = 0
    total = len(payload)
    while sent < total:
        n = sock.send(view[sent:])
        if not n:
            break
        sent += n


def _read_http_client(client_sock):
    chunks = []
    total = 0
    content_length = None
    header_end = -1

    while total < MAX_HTTP_REQUEST_BYTES:
        try:
            chunk = _sock_recv_some(client_sock, min(1024, MAX_HTTP_REQUEST_BYTES - total))
        except OSError:
            break
        if not chunk:
            break
        chunks.append(chunk)
        total += len(chunk)
        joined = b"".join(chunks)
        if header_end < 0:
            header_end = joined.find(b"\r\n\r\n")
            if header_end >= 0:
                head_text = joined[:header_end].decode("utf-8", "replace")
                for line in head_text.split("\r\n")[1:]:
                    if ":" in line:
                        k, v = line.split(":", 1)
                        if k.strip().lower() == "content-length":
                            try:
                                content_length = max(0, int(v.strip()))
                            except ValueError:
                                content_length = 0
                            break
                if content_length is None:
                    content_length = 0
        if header_end >= 0 and len(joined) >= (header_end + 4 + content_length):
            return joined[: header_end + 4 + content_length]

    return b"".join(chunks)


def run_portal(
    device_id,
    ap_ssid,
    ap_password,
    *,
    root_dir="/",
    timeout_seconds=480,
    led=None,
    feed_watchdog_fn=None,
    wifi_radio=None,
    socketpool_mod=None,
    reset_fn=None,
    monotonic_fn=None,
    sleep_fn=None,
):
    """Run temporary WPA2 SoftAP captive portal until Wi-Fi is saved or timeout expires."""
    if wifi_radio is None:
        import wifi

        wifi_radio = wifi.radio
    if socketpool_mod is None:
        import socketpool

        socketpool_mod = socketpool
    if reset_fn is None:
        reset_fn = _default_reset
    if monotonic_fn is None:
        monotonic_fn = time.monotonic
    if sleep_fn is None:
        sleep_fn = time.sleep

    def _feed():
        if feed_watchdog_fn is not None:
            feed_watchdog_fn()

    _feed()
    scanned = []
    try:
        scanned = scan_24ghz_networks(
            wifi_radio, max_results=15, feed_watchdog_fn=feed_watchdog_fn
        )
    except Exception as scan_err:
        print("[Portal WARN] Pre-AP scan failed: {}".format(scan_err))

    saved_count = len(load_saved_networks(root_dir=root_dir))

    # Defensively clear any leftover station/AP state before starting SoftAP.
    if getattr(wifi_radio, "ap_active", False) and hasattr(wifi_radio, "stop_ap"):
        try:
            wifi_radio.stop_ap()
        except Exception:
            pass
    if hasattr(wifi_radio, "stop_station"):
        try:
            wifi_radio.stop_station()
        except Exception:
            pass

    _feed()
    wifi_radio.start_ap(ssid=ap_ssid, password=ap_password)
    ap_ip = str(getattr(wifi_radio, "ipv4_address_ap", None) or DEFAULT_AP_IP)

    pool = socketpool_mod.SocketPool(wifi_radio)
    udp_sock = None
    tcp_sock = None
    saved_ssid = None
    prev_led_enabled = getattr(led, "enabled", None) if led is not None else None

    try:
        if led is not None and hasattr(led, "set_enabled"):
            led.set_enabled(True)

        udp_sock = pool.socket(pool.AF_INET, pool.SOCK_DGRAM)
        udp_sock.settimeout(0.05)
        udp_sock.bind((ap_ip, 53))

        tcp_sock = pool.socket(pool.AF_INET, pool.SOCK_STREAM)
        tcp_sock.settimeout(0.1)
        tcp_sock.bind((ap_ip, 80))
        tcp_sock.listen(2)

        print(
            "[Portal] SoftAP ready (SSID: {}, IP: http://{}/, timeout={}s)".format(
                ap_ssid, ap_ip, int(timeout_seconds)
            )
        )

        start_ts = monotonic_fn()
        deadline = start_ts + timeout_seconds
        max_deadline = start_ts + (timeout_seconds * 2)
        last_led_toggle = start_ts
        led_on = False
        dns_buf = bytearray(512)

        while monotonic_fn() < deadline:
            _feed()
            now_ts = monotonic_fn()
            if (now_ts - last_led_toggle) >= 0.8:
                last_led_toggle = now_ts
                led_on = not led_on
                if led is not None:
                    if led_on and hasattr(led, "set"):
                        led.set(COLOR_PURPLE)
                    elif hasattr(led, "off"):
                        led.off()

            # 1. Service pending DNS queries (captive portal redirect)
            try:
                query_data, client_addr = _sock_recvfrom(udp_sock, dns_buf)
                if query_data:
                    dns_resp = build_dns_response(query_data, ip_str=ap_ip)
                    if dns_resp is not None:
                        _sock_sendto(udp_sock, dns_resp, client_addr)
            except OSError:
                pass

            # 2. Service one HTTP connection per tick
            client_sock = None
            try:
                client_sock, _ = tcp_sock.accept()
            except OSError:
                client_sock = None

            if client_sock is not None:
                try:
                    if hasattr(client_sock, "settimeout"):
                        client_sock.settimeout(1.0)
                    raw_req = _read_http_client(client_sock)
                    parsed = parse_http_request(raw_req)
                    if parsed is None:
                        resp_bytes = format_http_response(
                            400, "Bad Request", "text/plain; charset=utf-8", "Bad Request\n"
                        )
                    else:
                        method, path, headers, body_bytes = parsed
                        result = handle_http_request(
                            method,
                            path,
                            headers,
                            body_bytes,
                            device_id=device_id,
                            scanned_networks=scanned,
                            saved_count=saved_count,
                            ap_ip=ap_ip,
                            root_dir=root_dir,
                        )
                        resp_bytes = format_http_response(
                            result["status_code"],
                            result["status_text"],
                            result["content_type"],
                            result["body"],
                            extra_headers=result.get("headers"),
                        )
                        if result.get("saved_ssid"):
                            saved_ssid = result["saved_ssid"]
                        # Extend deadline while user is actively interacting
                        extended = monotonic_fn() + 120
                        if extended > deadline:
                            deadline = min(extended, max_deadline)
                    _sock_send_all(client_sock, resp_bytes)
                except Exception as http_err:
                    print("[Portal WARN] HTTP client error: {}".format(http_err))
                finally:
                    try:
                        client_sock.close()
                    except Exception:
                        pass
                    gc.collect()

                if saved_ssid is not None:
                    # Brief pause so the phone finishes receiving the confirmation page.
                    end_wait = monotonic_fn() + 0.5
                    while monotonic_fn() < end_wait:
                        _feed()
                        sleep_fn(0.1)
                    break

            sleep_fn(0.02)
    finally:
        for sock in (tcp_sock, udp_sock):
            if sock is not None:
                try:
                    sock.close()
                except Exception:
                    pass
        if hasattr(wifi_radio, "stop_ap"):
            try:
                wifi_radio.stop_ap()
            except Exception:
                pass
        if led is not None:
            if hasattr(led, "off"):
                led.off()
            if prev_led_enabled is not None and hasattr(led, "set_enabled"):
                led.set_enabled(prev_led_enabled)

    if saved_ssid is not None:
        print("[Portal] Saved '{}'; resetting microcontroller...".format(saved_ssid))
        _feed()
        reset_fn()
        return {"status": "saved", "ssid": saved_ssid}

    print("[Portal] Setup portal timed out; resuming Wi-Fi retries.")
    return {"status": "timeout", "ssid": None}
