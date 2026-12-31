"""Optional Python TDX market & sector heatmap bridge service (port 5002).

Run only if you want TDX socket quotes & historical 1-min data as an optional
upstream for a-share-portfolio. Pure Node.js direct mode works without running this.
"""

import hmac
import ipaddress
import os
import time
import difflib
from flask import Flask, jsonify, request
from flask_cors import CORS
import tdxpy.hq
from tdxpy.hq import TdxHq_API

tdxpy.hq.time_frame = lambda: True

TDX_SERVERS = [
    ("123.60.70.228", 7709),
    ("123.60.73.44", 7709),
    ("124.71.187.72", 7709),
    ("183.60.224.178", 7709),
    ("60.12.136.250", 7709),
]

DEFAULT_LOCAL_PORTS = {3000, 3456, 4173, 5000, 5002, 5173, 8000, 8080}


def _get_bind_host():
    return (os.environ.get("SECTOR_HEATMAP_HOST") or os.environ.get("HOST") or "127.0.0.1").strip() or "127.0.0.1"


def _get_bind_port():
    try:
        return int(os.environ.get("SECTOR_HEATMAP_PORT", "5002"))
    except ValueError:
        return 5002


def _get_api_token():
    return (os.environ.get("SECTOR_API_TOKEN") or os.environ.get("API_AUTH_TOKEN") or "").strip()


def _get_allowed_origins(extra_port=None):
    raw_override = (os.environ.get("SECTOR_CORS_ORIGINS") or "").strip()
    if raw_override:
        return [item.strip().rstrip("/") for item in raw_override.split(",") if item.strip()]
    ports = set(DEFAULT_LOCAL_PORTS)
    if extra_port:
        ports.add(int(extra_port))
    node_port = (os.environ.get("PORT") or "").strip()
    if node_port.isdigit():
        ports.add(int(node_port))
    origins = []
    for scheme in ("http", "https"):
        for host in ("127.0.0.1", "localhost", "[::1]"):
            for p in sorted(ports):
                origins.append(f"{scheme}://{host}:{p}")
    return origins


def _is_loopback_ip(addr):
    if not addr:
        return False
    try:
        ip = ipaddress.ip_address(str(addr).strip())
        if ip.is_loopback:
            return True
        mapped = getattr(ip, "ipv4_mapped", None)
        return mapped is not None and mapped.is_loopback
    except ValueError:
        return False


def _is_loopback_host(host):
    cleaned = str(host or "").strip().lower()
    if cleaned.startswith("[") and cleaned.endswith("]"):
        cleaned = cleaned[1:-1]
    if cleaned == "localhost":
        return True
    return _is_loopback_ip(cleaned)


def _extract_request_token():
    auth = (request.headers.get("Authorization") or "").strip()
    if auth.lower().startswith("bearer "):
        return auth[7:].strip()
    return (request.headers.get("X-API-Token") or "").strip()


_PORT = _get_bind_port()
_ALLOWED_ORIGINS = _get_allowed_origins(_PORT)

app = Flask(__name__)
CORS(
    app,
    resources={
        r"/api/*": {
            "origins": _ALLOWED_ORIGINS,
            "methods": ["GET", "OPTIONS"],
            "allow_headers": ["Authorization", "X-API-Token", "Content-Type"],
        }
    },
)


@app.before_request
def _enforce_access_guard():
    if not request.path.startswith("/api/"):
        return None
    if request.method == "OPTIONS":
        return None

    expected_token = _get_api_token()
    if expected_token:
        provided = _extract_request_token()
        if not provided or not hmac.compare_digest(provided, expected_token):
            return jsonify({"error": "Unauthorized: valid API token required"}), 401
        return None

    if not _is_loopback_ip(request.remote_addr):
        return jsonify({"error": "Forbidden: SECTOR_API_TOKEN must be configured for non-loopback access"}), 403

    origin = (request.headers.get("Origin") or "").strip().rstrip("/")
    if origin and origin not in _get_allowed_origins(_PORT):
        return jsonify({"error": "Forbidden: origin not allowed"}), 403

    return None

_INDUSTRY_CACHE = []
_SECTOR_STOCK_CACHE = {}
_GLOBAL_SECTOR_DICT = {}
CACHE_TTL = 300


def get_tdx_api():
    api = TdxHq_API()
    for ip, port in TDX_SERVERS:
        try:
            if api.connect(ip, port, time_out=2):
                return api
        except Exception:
            continue
    return None


def clean_sector_name(name):
    if not name:
        return ""
    for suffix in ["板块", "行业", "概念", "指数"]:
        if name.endswith(suffix):
            name = name[: -len(suffix)]
    return name.strip()


def load_block_data():
    global _GLOBAL_SECTOR_DICT
    try:
        from mootdx.quotes import Quotes

        temp_dict = {}
        client = Quotes.factory(market="std", timeout=15)
        for symbol in ["hy", "gn", "dy", "in", "concept", "zhs", "main"]:
            try:
                df = client.block(symbol=symbol)
                if df is not None and not df.empty:
                    for sector, group in df.groupby("blockname"):
                        codes = group["code"].tolist()
                        cleaned = clean_sector_name(sector)
                        for variant in [sector, cleaned]:
                            if variant not in temp_dict or len(codes) > len(temp_dict[variant]):
                                temp_dict[variant] = codes
            except Exception:
                pass
        client.close()
        _GLOBAL_SECTOR_DICT = temp_dict
    except Exception as exc:
        print(f"Block pre-loading skipped: {exc}")


@app.route("/api/sector_data")
def get_sector_data():
    api = get_tdx_api()
    if not api:
        return jsonify({"error": "Failed to connect to TDX"}), 503

    try:
        index_configs = [
            (1, "000001", "上证指数"),
            (0, "399001", "深证成指"),
            (0, "399006", "创业板指"),
            (1, "000300", "沪深300"),
            (1, "000688", "科创50"),
        ]
        global _INDUSTRY_CACHE
        if not _INDUSTRY_CACHE:
            industry_indices = api.get_security_list(1, 0)
            if industry_indices:
                _INDUSTRY_CACHE = [i for i in industry_indices if i["code"].startswith("880")]

        target_industries = _INDUSTRY_CACHE[:100]
        query_list = [(mk, cd) for mk, cd, _ in index_configs] + [(1, i["code"]) for i in target_industries]
        quotes = api.get_security_quotes(query_list)
        api.disconnect()

        name_map = {cd: nm for _, cd, nm in index_configs}
        for i in target_industries:
            name_map[i["code"]] = i["name"]

        index_codes = {c[1] for c in index_configs}
        indices_res, sectors_res = [], []
        for q in quotes or []:
            code = q["code"]
            last_close = q.get("last_close", 0)
            if last_close <= 0:
                continue
            pct = round((q["price"] - last_close) / last_close * 100, 2)
            item = {"name": name_map.get(code, code).strip("\x00"), "value": pct}
            if code in index_codes:
                indices_res.append(item)
            else:
                sectors_res.append(item)

        return jsonify({"indices": indices_res, "sectors": sectors_res})
    except Exception as exc:
        api.disconnect()
        return jsonify({"error": str(exc)}), 500


@app.route("/api/sector_stocks/<sector_name>")
def get_sector_top_stocks(sector_name):
    now = time.time()
    if sector_name in _SECTOR_STOCK_CACHE:
        data, expiry = _SECTOR_STOCK_CACHE[sector_name]
        if now < expiry:
            return jsonify({"stocks": data})

    if not _GLOBAL_SECTOR_DICT:
        load_block_data()

    clean_target = clean_sector_name(sector_name)
    codes = _GLOBAL_SECTOR_DICT.get(sector_name) or _GLOBAL_SECTOR_DICT.get(clean_target) or []
    if not codes and _GLOBAL_SECTOR_DICT:
        matches = difflib.get_close_matches(clean_target, list(_GLOBAL_SECTOR_DICT.keys()), n=1, cutoff=0.6)
        if matches:
            codes = _GLOBAL_SECTOR_DICT[matches[0]]

    if not codes:
        return jsonify({"stocks": []})

    api = get_tdx_api()
    if not api:
        return jsonify({"error": "TDX connection failed"}), 503
    try:
        query_list = [(1 if c.startswith(("6", "9")) else 0, c) for c in codes[:60]]
        quotes = api.get_security_quotes(query_list) or []
        api.disconnect()

        rows = []
        for q in quotes:
            lc = q.get("last_close", 0)
            p = q.get("price", 0)
            chg = round((p - lc) / lc * 100, 2) if lc > 0 else 0
            nm = q.get("name", q.get("code", ""))
            nm = nm.decode("gbk", errors="ignore").strip("\x00") if isinstance(nm, bytes) else str(nm).strip("\x00")
            rows.append({
                "code": q.get("code", ""),
                "name": nm,
                "latest_price": p,
                "change_pct": chg,
                "turnover_pct": 0,
            })
        rows.sort(key=lambda x: x["change_pct"], reverse=True)
        top = rows[:15]
        _SECTOR_STOCK_CACHE[sector_name] = (top, now + CACHE_TTL)
        return jsonify({"stocks": top})
    except Exception as exc:
        api.disconnect()
        return jsonify({"error": str(exc)}), 500


@app.route("/api/history_minute/<code_id>")
def get_history_minute(code_id):
    date_str = str(request.args.get("date", "")).strip()
    if len(date_str) != 8 or not date_str.isdigit():
        return jsonify({"error": "Invalid date, expected YYYYMMDD"}), 400
    market = 1 if code_id.startswith(("6", "9")) else 0
    api = get_tdx_api()
    if not api:
        return jsonify({"error": "Failed to connect to TDX"}), 503
    try:
        rows = api.get_history_minute_time_data(market, code_id, int(date_str)) or []
        api.disconnect()
        iso_date = f"{date_str[:4]}-{date_str[4:6]}-{date_str[6:8]}"
        points = []
        for i, r in enumerate(rows[:240]):
            close_p = round(float(r.get("price", 0)), 4)
            if close_p <= 0:
                continue
            mins = (571 + i) if i < 120 else (781 + (i - 120))
            t = f"{iso_date} {mins // 60:02d}:{mins % 60:02d}"
            open_p = close_p if not points else points[-1]["close"]
            points.append({
                "t": t,
                "open": open_p,
                "high": max(open_p, close_p),
                "low": min(open_p, close_p),
                "close": close_p,
                "vol": float(r.get("vol", 0)),
            })
        return jsonify({"code": code_id, "tradeDate": date_str, "points": points})
    except Exception as exc:
        api.disconnect()
        return jsonify({"error": str(exc)}), 500


if __name__ == "__main__":
    host = _get_bind_host()
    port = _get_bind_port()
    _PORT = port
    display_host = f"[{host}]" if ":" in host else host
    print(f"TDX Sector Service listening on http://{display_host}:{port}")
    if not _is_loopback_host(host) and not _get_api_token():
        print(
            f"[SECURITY WARNING] Bound to non-loopback host ({host}) without SECTOR_API_TOKEN; "
            "non-loopback /api/* requests will be rejected (403)."
        )
    elif _get_api_token():
        print("[AUTH] Token authentication enabled for /api/* requests.")
    else:
        print("[AUTH] Loopback-only mode active (set SECTOR_API_TOKEN for token authentication).")
    app.run(host=host, port=port, debug=False)
