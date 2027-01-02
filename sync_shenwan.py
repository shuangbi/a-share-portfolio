#!/usr/bin/env python3
"""
Sync official Shenwan 2021 Level-1 & Level-2 industry classification
and all constituent stocks from swsresearch via akshare, saving locally
to data/shenwan-mapping.json.
"""

import json
import os
import re
import warnings
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone

warnings.filterwarnings("ignore")

import akshare as ak  # noqa: E402

SPECIAL_L2_TO_L1 = {
    "801072": "机械设备",
    "801074": "机械设备",
    "801076": "机械设备",
    "801077": "机械设备",
    "801078": "机械设备",
    "801092": "汽车",
    "801093": "汽车",
    "801095": "汽车",
    "801096": "汽车",
    "801101": "计算机",
    "801102": "通信",
    "801103": "计算机",
    "801104": "计算机",
    "801191": "非银金融",
    "801193": "非银金融",
    "801194": "非银金融",
    "801223": "通信",
    "801991": "交通运输",
    "801992": "交通运输",
    "801993": "社会服务",
    "801994": "社会服务",
    "801995": "传媒",
}


def to_market_symbol(code: str) -> str:
    if not isinstance(code, str):
        return ""
    clean = code.strip().lower()
    if not clean:
        return ""
    explicit_market = None
    suffix_match = re.search(r"\.(sh|sz|bj)\Z", clean)
    if suffix_match:
        explicit_market = suffix_match.group(1)
        clean = clean[:suffix_match.start()]
    prefix_match = re.fullmatch(r"(sh|sz|bj)([0-9]{6})", clean)
    if prefix_match:
        return f"{explicit_market or prefix_match.group(1)}{prefix_match.group(2)}"
    if not re.fullmatch(r"[0-9]{6}", clean):
        return ""
    if explicit_market:
        return f"{explicit_market}{clean}"
    if clean.startswith(("92", "8", "4")):
        return f"bj{clean}"
    if clean.startswith(("6", "9")):
        return f"sh{clean}"
    if clean.startswith(("0", "3", "2")):
        return f"sz{clean}"
    return f"sh{clean}"


def fetch_l2_components(row_dict):
    code = str(row_dict["指数代码"]).strip()
    name = str(row_dict["指数名称"]).strip()
    parent_group = row_dict["parentGroup"]
    try:
        df = ak.index_component_sw(symbol=code)
        stocks = []
        seen = set()
        for _, r in df.iterrows():
            raw_code = str(r["证券代码"]).strip().zfill(6)
            sym = to_market_symbol(raw_code)
            if not sym or sym in seen:
                continue
            seen.add(sym)
            stocks.append({
                "symbol": sym,
                "code": raw_code,
                "name": str(r["证券名称"]).strip(),
                "weight": round(float(r.get("最新权重") or 0), 4),
            })
        return {
            "code": f"SW_{code}",
            "swCode": code,
            "name": name,
            "parentGroup": parent_group,
            "stocks": stocks,
        }
    except Exception as exc:
        print(f"WARN: failed {code} ({name}): {exc}")
        return None


def main():
    base_dir = os.path.dirname(os.path.abspath(__file__))
    data_dir = os.path.join(base_dir, "data")
    os.makedirs(data_dir, exist_ok=True)
    out_path = os.path.join(data_dir, "shenwan-mapping.json")

    l1_df = ak.index_spot_sw(symbol="一级行业")
    l2_df = ak.index_spot_sw(symbol="二级行业")
    l1_map = {str(r["指数代码"]).strip(): str(r["指数名称"]).strip() for _, r in l1_df.iterrows()}

    l2_tasks = []
    for _, r in l2_df.iterrows():
        code = str(r["指数代码"]).strip()
        name = str(r["指数名称"]).strip()
        prefix = code[:5] + "0"
        parent_group = SPECIAL_L2_TO_L1.get(code) or l1_map.get(prefix) or "其他行业"
        l2_tasks.append({"指数代码": code, "指数名称": name, "parentGroup": parent_group})

    sectors = []
    with ThreadPoolExecutor(max_workers=8) as pool:
        futures = [pool.submit(fetch_l2_components, task) for task in l2_tasks]
        for fut in as_completed(futures):
            res = fut.result()
            if res and res["stocks"]:
                sectors.append(res)

    sectors.sort(key=lambda x: x["swCode"])
    unique_syms = {st["symbol"] for s in sectors for st in s["stocks"]}
    payload = {
        "source": "swsresearch_akshare",
        "updatedAt": datetime.now(timezone.utc).isoformat(),
        "l1Count": len({s["parentGroup"] for s in sectors}),
        "l2Count": len(sectors),
        "stockCount": len(unique_syms),
        "sectors": sectors,
    }
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)

    print(
        f"Saved {out_path}: {payload['l1Count']} L1 groups, "
        f"{payload['l2Count']} L2 sectors, {payload['stockCount']} unique A-shares"
    )


if __name__ == "__main__":
    main()
