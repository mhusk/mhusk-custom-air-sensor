#!/usr/bin/env python3
"""Generate a printable Wi-Fi setup QR sticker SVG for the ESP32-S3 enclosure.

Reads gitignored `firmware/settings.toml` (or CLI overrides) and reuses
`firmware/wifi_portal.py` so the generated `WIFI:T:WPA;S:...;P:...;;` payload
matches the node's temporary WPA2 SoftAP passphrase byte-for-byte.

Output defaults to gitignored `local_media_raw/qr_stickers/` and refuses writing
into tracked repository paths unless `--allow-tracked` is explicitly passed.
"""

import argparse
import os
import sys

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FIRMWARE_DIR = os.path.join(REPO_ROOT, "firmware")
if FIRMWARE_DIR not in sys.path:
    sys.path.insert(0, FIRMWARE_DIR)

import wifi_portal  # noqa: E402


def load_toml_settings(path):
    """Load key-value pairs from a CircuitPython settings.toml file (Python 3.9+ safe)."""
    try:
        import tomllib

        with open(path, "rb") as fh:
            return tomllib.load(fh)
    except ImportError:
        settings = {}
        with open(path, "r", encoding="utf-8") as fh:
            for raw_line in fh:
                line = raw_line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                key, val = line.split("=", 1)
                key = key.strip()
                val = val.strip()
                if (val.startswith('"') and val.endswith('"')) or (
                    val.startswith("'") and val.endswith("'")
                ):
                    settings[key] = val[1:-1]
                else:
                    try:
                        settings[key] = int(val)
                    except ValueError:
                        settings[key] = val
        return settings


def escape_wifi_qr_field(value):
    """Escape special characters (`\\`, `;`, `,`, `:`, `"`) in a Wi-Fi QR field."""
    out = []
    for ch in str(value or ""):
        if ch in ("\\", ";", ",", ":", '"'):
            out.append("\\" + ch)
        else:
            out.append(ch)
    return "".join(out)


def format_wifi_qr_payload(ssid, password):
    """Format a standard WPA or nopass Wi-Fi QR code payload."""
    escaped_ssid = escape_wifi_qr_field(ssid)
    if password is None or password == "":
        return "WIFI:T:nopass;S:{};;".format(escaped_ssid)
    escaped_pw = escape_wifi_qr_field(password)
    return "WIFI:T:WPA;S:{};P:{};;".format(escaped_ssid, escaped_pw)


def _is_within_dir(target_real, parent_real):
    if target_real == parent_real:
        return True
    prefix = parent_real.rstrip(os.sep) + os.sep
    return target_real.startswith(prefix)


def validate_output_path(output_path, repo_root=REPO_ROOT, allow_tracked=False):
    """Refuse writing secret-bearing QR SVGs into tracked repo paths by default."""
    resolved = os.path.realpath(os.path.abspath(output_path))
    if allow_tracked:
        return resolved

    repo_real = os.path.realpath(os.path.abspath(repo_root))
    media_raw_real = os.path.realpath(os.path.join(repo_real, "local_media_raw"))
    if _is_within_dir(resolved, repo_real) and not _is_within_dir(resolved, media_raw_real):
        raise ValueError(
            "Refusing to write QR sticker into tracked repo path {!r}. "
            "Use local_media_raw/qr_stickers/ (default), an external path, or --allow-tracked.".format(
                output_path
            )
        )
    return resolved


def encode_qr_matrix(payload):
    """Encode `payload` into a 2D boolean matrix via `segno` or `qrcode`."""
    try:
        import segno

        qr = segno.make(payload, error="m")
        return [[bool(cell) for cell in row] for row in qr.matrix]
    except ImportError:
        pass

    try:
        import qrcode

        qr = qrcode.QRCode(
            error_correction=qrcode.constants.ERROR_CORRECT_M,
            border=0,
        )
        qr.add_data(payload)
        qr.make(fit=True)
        return [[bool(cell) for cell in row] for row in qr.get_matrix()]
    except ImportError:
        raise RuntimeError(
            "No Python QR library found (`segno` or `qrcode`). Run with:\n"
            "  uvx --with segno python3 scripts/generate_wifi_qr.py"
        )


def _xml_escape(text):
    return (
        str(text or "")
        .replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace('"', "&quot;")
        .replace("'", "&#x27;")
    )


def render_sticker_svg(
    matrix,
    ap_ssid,
    device_id,
    *,
    show_password=False,
    ap_password=None,
):
    """Render a compact 30 x 38 mm printable SVG sticker for the enclosure base."""
    if not matrix or not matrix[0]:
        raise ValueError("QR matrix cannot be empty.")

    rows = len(matrix)
    cols = len(matrix[0])
    quiet = 4
    total_modules = max(rows, cols) + (quiet * 2)
    qr_box_size = 260.0
    module_size = qr_box_size / float(total_modules)
    qr_origin_x = 20.0
    qr_origin_y = 18.0

    rects = []
    for r_idx, row in enumerate(matrix):
        for c_idx, cell in enumerate(row):
            if cell:
                x = qr_origin_x + (c_idx + quiet) * module_size
                y = qr_origin_y + (r_idx + quiet) * module_size
                rects.append(
                    '<rect x="{:.2f}" y="{:.2f}" width="{:.2f}" height="{:.2f}" fill="#000"/>'.format(
                        x, y, module_size, module_size
                    )
                )

    safe_ssid = _xml_escape(ap_ssid)
    safe_dev = _xml_escape(device_id)
    pw_line = ""
    if show_password and ap_password:
        pw_line = (
            '<text x="150" y="362" text-anchor="middle" '
            'font-family="ui-monospace,SFMono-Regular,Menlo,monospace" '
            'font-size="13" fill="#334155">Pass: {}</text>'.format(_xml_escape(ap_password))
        )

    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<svg xmlns="http://www.w3.org/2000/svg" width="30mm" height="38mm" viewBox="0 0 300 380">\n'
        '  <rect x="2" y="2" width="296" height="376" rx="14" ry="14" '
        'fill="#ffffff" stroke="#cbd5e1" stroke-width="2" stroke-dasharray="6 4"/>\n'
        '  <rect x="20" y="18" width="260" height="260" fill="#ffffff"/>\n'
        "  "
        + "".join(rects)
        + "\n"
        '  <text x="150" y="302" text-anchor="middle" '
        'font-family="-apple-system,BlinkMacSystemFont,sans-serif" '
        'font-size="17" font-weight="700" fill="#0f172a">'
        + safe_ssid
        + "</text>\n"
        '  <text x="150" y="324" text-anchor="middle" '
        'font-family="-apple-system,BlinkMacSystemFont,sans-serif" '
        'font-size="12" fill="#475569">Scan with Camera to set Wi-Fi ('
        + safe_dev
        + ")</text>\n"
        '  <text x="150" y="342" text-anchor="middle" '
        'font-family="-apple-system,BlinkMacSystemFont,sans-serif" '
        'font-size="11" fill="#64748b">Then open http://192.168.4.1/</text>\n'
        + ("" if not pw_line else "  " + pw_line + "\n")
        + "</svg>\n"
    )


def parse_args(argv=None):
    parser = argparse.ArgumentParser(
        description="Generate a printable Wi-Fi setup QR sticker SVG for the ESP32-S3 enclosure."
    )
    parser.add_argument(
        "--settings",
        default=os.path.join(FIRMWARE_DIR, "settings.toml"),
        help="Path to settings.toml (default: firmware/settings.toml).",
    )
    parser.add_argument(
        "--device-id",
        default=None,
        help="Override SENSOR_DEVICE_ID from settings.toml.",
    )
    parser.add_argument(
        "--device-password",
        default=None,
        help="Override FIREBASE_DEVICE_PASSWORD from settings.toml.",
    )
    parser.add_argument(
        "--setup-password",
        default=None,
        help="Override WIFI_SETUP_PASSWORD from settings.toml.",
    )
    parser.add_argument(
        "--output",
        default=None,
        help="Output SVG path (default: local_media_raw/qr_stickers/wifi-setup-<device_id>.svg).",
    )
    parser.add_argument(
        "--show-password",
        action="store_true",
        help="Include plaintext setup passphrase text below the QR code on the sticker.",
    )
    parser.add_argument(
        "--allow-tracked",
        action="store_true",
        help="Allow writing outside local_media_raw/ inside the repository.",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Verify settings and print a redacted summary without writing any file.",
    )
    return parser.parse_args(argv)


def main(argv=None):
    args = parse_args(argv)
    settings = {}
    if args.settings:
        if not os.path.exists(args.settings):
            print(
                "[ERROR] Settings file not found: {}\n"
                "Copy firmware/settings.toml.example to firmware/settings.toml or pass --settings / --device-id + --device-password.".format(
                    args.settings
                ),
                file=sys.stderr,
            )
            return 1
        settings = load_toml_settings(args.settings)

    device_id = str(args.device_id or settings.get("SENSOR_DEVICE_ID") or "").strip()
    device_password = str(
        args.device_password
        if args.device_password is not None
        else settings.get("FIREBASE_DEVICE_PASSWORD") or ""
    )
    explicit_setup_pw = (
        args.setup_password
        if args.setup_password is not None
        else settings.get("WIFI_SETUP_PASSWORD")
    )

    ap_ssid, ap_password = wifi_portal.derive_setup_ap_credentials(
        device_id,
        device_password,
        explicit_password=explicit_setup_pw,
    )
    payload = format_wifi_qr_payload(ap_ssid, ap_password)

    default_out = os.path.join(
        REPO_ROOT,
        "local_media_raw",
        "qr_stickers",
        "wifi-setup-{}.svg".format(device_id or "node"),
    )
    target_out = validate_output_path(
        args.output or default_out,
        repo_root=REPO_ROOT,
        allow_tracked=args.allow_tracked,
    )

    mode_label = (
        "explicit WIFI_SETUP_PASSWORD"
        if explicit_setup_pw and str(explicit_setup_pw).strip()
        else "deterministic SHA-256 Base32"
    )
    if args.dry_run:
        print("[DRY-RUN] Device ID      : {}".format(device_id))
        print("[DRY-RUN] SoftAP SSID    : {}".format(ap_ssid))
        print("[DRY-RUN] Passphrase src : {} ({} chars, redacted)".format(mode_label, len(ap_password)))
        print("[DRY-RUN] QR payload len : {} chars".format(len(payload)))
        print("[DRY-RUN] Output target  : {}".format(target_out))
        return 0

    matrix = encode_qr_matrix(payload)
    svg = render_sticker_svg(
        matrix,
        ap_ssid,
        device_id,
        show_password=args.show_password,
        ap_password=ap_password,
    )
    os.makedirs(os.path.dirname(target_out), exist_ok=True)
    with open(target_out, "w", encoding="utf-8") as fh:
        fh.write(svg)

    print("[OK] Wrote QR sticker SVG to {}".format(target_out))
    print("     SoftAP SSID: {} (passphrase source: {}, redacted)".format(ap_ssid, mode_label))
    return 0


if __name__ == "__main__":
    sys.exit(main())
