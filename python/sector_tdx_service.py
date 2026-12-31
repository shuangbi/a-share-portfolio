"""Optional Python TDX market & sector heatmap bridge service (port 5002).

Run only if you want TDX socket quotes & historical 1-min data as an optional
upstream for a-share-portfolio. Pure Node.js direct mode works without running this.
"""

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

app = Flask(__name__)
CORS(app)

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
    port = int(os.environ.get("SECTOR_HEATMAP_PORT", "5002"))
    app.run(host="0.0.0.0", port=port, debug=False)
