#!/usr/bin/env python3
"""
Build compact, normalized Indian Railways dataset for RouteFlex.

Outputs:
  data/processed/stations.json      - All stations with coords, trainCount, modern names & aliases
  data/processed/routing_data.json  - Compact train list + schedules for fast Node.js routing (<0.5s startup)
  data/processed/meta.json          - Dataset statistics and metadata
"""

import json
import os
import re
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
RAW_DIR = ROOT / "data" / "raw"
OUT_DIR = ROOT / "data" / "processed"
OUT_DIR.mkdir(parents=True, exist_ok=True)

# Modern Indian Railways renamed stations (old_code -> (new_code, new_name, extra_aliases))
STATION_UPDATES = {
    "MGS": ("DDU", "Pt. Deen Dayal Upadhyaya Jn", ["MGS", "Mughal Sarai", "Mughalsarai"]),
    "ALD": ("PRYJ", "Prayagraj Jn", ["ALD", "Allahabad", "Allahabad Jn"]),
    "ALJN": ("ALJN", "Aligarh Jn", ["Aligarh"]),
    "CSTM": ("CSMT", "Chhatrapati Shivaji Maharaj Terminus", ["CSTM", "Mumbai CST", "VT", "Victoria Terminus"]),
    "BCT": ("MMCT", "Mumbai Central", ["BCT"]),
    "HBJ": ("RKMP", "Rani Kamlapati", ["HBJ", "Habibganj"]),
    "JHS": ("VGLJ", "Virangana Lakshmibai Jhansi Jn", ["JHS", "Jhansi", "Jhansi Jn"]),
    "MUV": ("BSBS", "Banaras", ["MUV", "Manduadih"]),
    "FD": ("AYC", "Ayodhya Cantt", ["FD", "Faizabad", "Faizabad Jn"]),
    "AY": ("AY", "Ayodhya Dham Jn", ["Ayodhya"]),
    "MAS": ("MAS", "MGR Chennai Central", ["Chennai Central", "Madras"]),
    "MS": ("MS", "Chennai Egmore", ["Egmore"]),
    "SBC": ("SBC", "KSR Bengaluru City Jn", ["Bangalore", "Bangalore City", "Bengaluru"]),
    "YPR": ("YPR", "Yesvantpur Jn", ["Yeshwanthpur"]),
    "BNC": ("BNC", "Bengaluru Cantt", ["Bangalore Cant"]),
    "SC": ("SC", "Secunderabad Jn", ["Secunderabad", "Hyderabad"]),
    "HYB": ("HYB", "Hyderabad Deccan", ["Nampally"]),
    "VSKP": ("VSKP", "Visakhapatnam", ["Vizag"]),
    "BBS": ("BBS", "Bhubaneswar", ["BBSR"]),
    "PNBE": ("PNBE", "Patna Jn", ["Patna"]),
    "PPTA": ("PPTA", "Patliputra Jn", ["Patliputra"]),
    "DNR": ("DNR", "Danapur", ["DNR"]),
    "HJP": ("HJP", "Hajipur Jn", ["Hajipur"]),
    "KPD": ("KPD", "Katpadi Jn", ["Katpadi", "Vellore"]),
    "MFP": ("MFP", "Muzaffarpur Jn", ["Muzaffarpur"]),
    "SPJ": ("SPJ", "Samastipur Jn", ["Samastipur"]),
    "BJU": ("BJU", "Barauni Jn", ["Barauni"]),
    "DBG": ("DBG", "Darbhanga Jn", ["Darbhanga"]),
    "RJPB": ("RJPB", "Rajendra Nagar Terminal", ["Patna Rajendra Nagar"]),
    "NDLS": ("NDLS", "New Delhi", ["Delhi"]),
    "DLI": ("DLI", "Old Delhi Jn", ["Delhi Jn"]),
    "ANVT": ("ANVT", "Anand Vihar Terminal", ["Anand Vihar"]),
    "HWH": ("HWH", "Howrah Jn", ["Kolkata", "Howrah"]),
    "SDAH": ("SDAH", "Sealdah", ["Kolkata"]),
    "KOAA": ("KOAA", "Kolkata", ["Chitpur"]),
    "CNB": ("CNB", "Kanpur Central", ["Kanpur"]),
    "LKO": ("LKO", "Lucknow Charbagh NR", ["Lucknow"]),
    "BSB": ("BSB", "Varanasi Jn", ["Banaras", "Kashi"]),
    "GKP": ("GKP", "Gorakhpur Jn", ["Gorakhpur"]),
    "NGP": ("NGP", "Nagpur Jn", ["Nagpur"]),
    "BPL": ("BPL", "Bhopal Jn", ["Bhopal"]),
    "ET": ("ET", "Itarsi Jn", ["Itarsi"]),
    "JBP": ("JBP", "Jabalpur Jn", ["Jabalpur"]),
    "BZA": ("BZA", "Vijayawada Jn", ["Vijayawada"]),
    "RU": ("RU", "Renigunta Jn", ["Tirupati"]),
    "TPTY": ("TPTY", "Tirupati", ["Tirupathi"]),
    "JTJ": ("JTJ", "Jolarpettai Jn", ["Jolarpettai"]),
    "CBE": ("CBE", "Coimbatore Jn", ["Coimbatore"]),
    "ERS": ("ERS", "Ernakulam Jn", ["Kochi", "Ernakulam"]),
    "TVC": ("TVC", "Thiruvananthapuram Central", ["Trivandrum"]),
    "ADI": ("ADI", "Ahmedabad Jn", ["Ahmedabad"]),
    "ST": ("ST", "Surat", ["Surat"]),
    "BRC": ("BRC", "Vadodara Jn", ["Baroda"]),
    "PUNE": ("PUNE", "Pune Jn", ["Pune"]),
    "GAYA": ("GAYA", "Gaya Jn", ["Gaya"]),
    "DHN": ("DHN", "Dhanbad Jn", ["Dhanbad"]),
    "ASN": ("ASN", "Asansol Jn", ["Asansol"]),
    "TATA": ("TATA", "Tatanagar Jn", ["Jamshedpur"]),
    "RNC": ("RNC", "Ranchi Jn", ["Ranchi"]),
    "GHY": ("GHY", "Guwahati", ["Guwahati"]),
    "NJP": ("NJP", "New Jalpaiguri", ["Siliguri"]),
    "CPR": ("CPR", "Chhapra Jn", ["Chapra", "Chhapra"]),
    "ARA": ("ARA", "Ara Jn", ["Arrah"]),
    "BXR": ("BXR", "Buxar", ["Buxar"]),
    "SEE": ("SEE", "Sonpur Jn", ["Sonepur", "Sonpur"]),
    "MKA": ("MKA", "Mokama Jn", ["Mokama"]),
    "KIUL": ("KIUL", "Kiul Jn", ["Kiul"]),
    "KQR": ("KQR", "Koderma Jn", ["Koderma"]),
    "SEGM": ("SEGM", "Sewagram Jn", ["Wardha"]),
    "BPQ": ("BPQ", "Balharshah", ["Ballarpur"]),
    "WL": ("WL", "Warangal", ["Warangal"]),
    "GDR": ("GDR", "Gudur Jn", ["Gudur"]),
    "NLR": ("NLR", "Nellore", ["Nellore"]),
    "OGL": ("OGL", "Ongole", ["Ongole"]),
}

# Supplementary modern IR trains that started/updated after the base snapshot
# Times are (station_code, arr_HH:MM or None, dep_HH:MM or None, day)
SUPPLEMENTARY_TRAINS = [
    {
        "no": "22351",
        "name": "Patliputra - SMVB SF Express",
        "type": "SF",
        "zone": "ECR",
        "days": "Fri",
        "stops": [
            ("PPTA", None, "20:15", 1),
            ("DNR", "20:30", "20:35", 1),
            ("ARA", "21:04", "21:06", 1),
            ("BXR", "21:54", "21:56", 1),
            ("DDU", "23:45", "23:55", 1),
            ("PRYJ", "02:05", "02:10", 2),
            ("MKP", "04:08", "04:10", 2),
            ("STA", "05:10", "05:15", 2),
            ("KTE", "06:30", "06:35", 2),
            ("JBP", "07:50", "08:00", 2),
            ("ET", "11:25", "11:35", 2),
            ("NGP", "16:30", "16:35", 2),
            ("BPQ", "19:50", "19:55", 2),
            ("WL", "23:30", "23:32", 2),
            ("BZA", "03:05", "03:15", 3),
            ("GDR", "07:48", "07:50", 3),
            ("PER", "10:15", "10:25", 3),
            ("KPD", "12:00", "12:05", 3),
            ("JTJ", "13:23", "13:25", 3),
            ("BWT", "14:43", "14:45", 3),
            ("KJM", "15:43", "15:45", 3),
            ("YPR", "16:20", None, 3),
        ],
    },
    {
        "no": "22353",
        "name": "Patna - SMVB Humsafar Express",
        "type": "HUM",
        "zone": "ECR",
        "days": "Thu",
        "stops": [
            ("PNBE", None, "20:20", 1),
            ("ARA", "20:58", "21:00", 1),
            ("BXR", "21:48", "21:50", 1),
            ("DDU", "23:35", "23:45", 1),
            ("PRYJ", "01:55", "02:00", 2),
            ("STA", "04:55", "05:00", 2),
            ("JBP", "07:40", "07:50", 2),
            ("ET", "11:15", "11:25", 2),
            ("NGP", "16:25", "16:30", 2),
            ("BPQ", "19:45", "19:50", 2),
            ("WL", "23:20", "23:22", 2),
            ("BZA", "03:00", "03:10", 3),
            ("GDR", "07:40", "07:42", 3),
            ("PER", "10:10", "10:20", 3),
            ("KPD", "12:00", "12:05", 3),
            ("JTJ", "13:25", "13:27", 3),
            ("KJM", "15:40", "15:42", 3),
            ("SBC", "16:25", None, 3),
        ],
    },
    {
        "no": "22670",
        "name": "Patna - Ernakulam SF Express",
        "type": "SF",
        "zone": "SR",
        "days": "Tue",
        "stops": [
            ("PNBE", None, "16:30", 1),
            ("DNR", "16:45", "16:47", 1),
            ("ARA", "17:19", "17:21", 1),
            ("BXR", "18:08", "18:10", 1),
            ("DDU", "19:55", "20:05", 1),
            ("BSB", "20:55", "21:05", 1),
            ("PRYJ", "23:35", "23:45", 1),
            ("STA", "02:30", "02:35", 2),
            ("JBP", "05:30", "05:40", 2),
            ("ET", "09:10", "09:20", 2),
            ("NGP", "14:10", "14:15", 2),
            ("BPQ", "17:25", "17:30", 2),
            ("WL", "21:05", "21:07", 2),
            ("BZA", "00:35", "00:45", 3),
            ("GDR", "04:53", "04:55", 3),
            ("PER", "07:05", "07:10", 3),
            ("KPD", "08:50", "08:55", 3),
            ("JTJ", "10:13", "10:15", 3),
            ("SA", "11:57", "12:00", 3),
            ("ED", "13:00", "13:05", 3),
            ("CBE", "14:47", "14:50", 3),
            ("TCR", "17:32", "17:35", 3),
            ("ERS", "19:00", None, 3),
        ],
    },
    {
        "no": "22365",
        "name": "Danapur - SMVB Express (Daily Spl)",
        "type": "SF",
        "zone": "ECR",
        "days": "Daily",
        "stops": [
            ("DNR", None, "14:45", 1),
            ("ARA", "15:20", "15:22", 1),
            ("BXR", "16:12", "16:14", 1),
            ("DDU", "18:10", "18:20", 1),
            ("PRYJ", "20:30", "20:40", 1),
            ("STA", "23:40", "23:45", 1),
            ("JBP", "02:30", "02:40", 2),
            ("ET", "06:20", "06:30", 2),
            ("NGP", "11:45", "11:55", 2),
            ("BPQ", "15:10", "15:15", 2),
            ("WL", "18:55", "18:57", 2),
            ("BZA", "22:50", "23:00", 2),
            ("GDR", "03:40", "03:42", 3),
            ("PER", "07:20", "07:30", 3),
            ("KPD", "09:45", "09:50", 3),
            ("JTJ", "11:15", "11:17", 3),
            ("BWT", "12:35", "12:37", 3),
            ("SBC", "14:30", None, 3),
        ],
    },
    {
        "no": "20801",
        "name": "Magadh SF Express",
        "type": "SF",
        "zone": "ECR",
        "days": "Daily",
        "stops": [
            ("IPR", None, "15:30", 1),
            ("PNBE", "17:20", "17:30", 1),
            ("DNR", "17:43", "17:45", 1),
            ("ARA", "18:18", "18:20", 1),
            ("BXR", "19:08", "19:10", 1),
            ("DDU", "21:55", "22:05", 1),
            ("PRYJ", "01:05", "01:10", 2),
            ("CNB", "03:45", "03:50", 2),
            ("NDLS", "11:50", None, 2),
        ],
    },
    {
        "no": "22405",
        "name": "Bhagalpur - Anand Vihar Garib Rath",
        "type": "GR",
        "zone": "ECR",
        "days": "Tue,Thu,Sat",
        "stops": [
            ("BGP", None, "13:55", 1),
            ("KIUL", "15:48", "15:50", 1),
            ("PNBE", "18:05", "18:15", 1),
            ("DDU", "21:30", "21:40", 1),
            ("PRYJ", "00:25", "00:30", 2),
            ("CNB", "03:05", "03:10", 2),
            ("ANVT", "08:50", None, 2),
        ],
    },
    {
        "no": "22347",
        "name": "Howrah - Patna Vande Bharat Express",
        "type": "VB",
        "zone": "ECR",
        "days": "Except Wed",
        "stops": [
            ("HWH", None, "15:50", 1),
            ("DGR", "17:28", "17:30", 1),
            ("ASN", "17:53", "17:55", 1),
            ("JMT", "18:27", "18:29", 1),
            ("JSME", "19:06", "19:08", 1),
            ("KIUL", "20:42", "20:44", 1),
            ("MKA", "21:05", "21:07", 1),
            ("PNBE", "22:40", None, 1),
        ],
    },
    {
        "no": "22348",
        "name": "Patna - Howrah Vande Bharat Express",
        "type": "VB",
        "zone": "ECR",
        "days": "Except Wed",
        "stops": [
            ("PNBE", None, "08:00", 1),
            ("MKA", "09:05", "09:07", 1),
            ("KIUL", "09:38", "09:40", 1),
            ("JSME", "10:58", "11:00", 1),
            ("JMT", "11:44", "11:46", 1),
            ("ASN", "12:15", "12:17", 1),
            ("DGR", "12:39", "12:41", 1),
            ("HWH", "14:35", None, 1),
        ],
    },
    {
        "no": "22349",
        "name": "Patna - Ranchi Vande Bharat Express",
        "type": "VB",
        "zone": "ECR",
        "days": "Except Tue",
        "stops": [
            ("PNBE", None, "07:00", 1),
            ("GAYA", "08:25", "08:35", 1),
            ("KQR", "09:35", "09:37", 1),
            ("HZBN", "10:33", "10:35", 1),
            ("RNC", "13:00", None, 1),
        ],
    },
    {
        "no": "20607",
        "name": "MGR Chennai Central - Mysuru Vande Bharat",
        "type": "VB",
        "zone": "SR",
        "days": "Except Wed",
        "stops": [
            ("MAS", None, "05:50", 1),
            ("KPD", "07:23", "07:25", 1),
            ("SBC", "10:20", "10:25", 1),
            ("MYS", "12:20", None, 1),
        ],
    },
    {
        "no": "19422",
        "name": "Patna - Ahmedabad Express",
        "type": "EXP",
        "zone": "WR",
        "days": "Tue",
        "stops": [
            ("PNBE", None, "10:15", 1),
            ("DNR", "10:30", "10:32", 1),
            ("ARA", "11:05", "11:07", 1),
            ("BXR", "11:55", "11:57", 1),
            ("DDU", "13:45", "13:55", 1),
            ("PRYJ", "16:00", "16:10", 1),
            ("STA", "19:30", "19:35", 1),
            ("KTE", "20:55", "21:00", 1),
            ("SGO", "01:48", "01:53", 2),
            ("BINA", "03:05", "03:15", 2),
            ("BPL", "05:30", "05:40", 2),
            ("UJN", "09:10", "09:20", 2),
            ("RTM", "11:05", "11:15", 2),
            ("ADI", "17:45", None, 2),
        ],
    },
    {
        "no": "13423",
        "name": "Bhagalpur - Ajmer Humsafar Express",
        "type": "HUM",
        "zone": "ER",
        "days": "Thu",
        "stops": [
            ("BGP", None, "13:10", 1),
            ("KIUL", "15:18", "15:20", 1),
            ("PNBE", "17:55", "18:05", 1),
            ("DDU", "21:20", "21:30", 1),
            ("PRYJ", "23:55", "00:05", 2),
            ("STA", "03:10", "03:15", 2),
            ("KTE", "04:40", "04:45", 2),
            ("SGO", "07:53", "07:58", 2),
            ("BINA", "09:15", "09:25", 2),
            ("GUNA", "11:40", "11:50", 2),
            ("KOTA", "15:15", "15:25", 2),
            ("AII", "21:20", None, 2),
        ],
    },
    {
        "no": "19802",
        "name": "Danapur - Sogaria Express",
        "type": "EXP",
        "zone": "WCR",
        "days": "Tue",
        "stops": [
            ("DNR", None, "12:45", 1),
            ("ARA", "13:18", "13:20", 1),
            ("BXR", "14:08", "14:10", 1),
            ("DDU", "16:00", "16:10", 1),
            ("PRYJ", "18:20", "18:30", 1),
            ("STA", "21:40", "21:45", 1),
            ("KTE", "23:00", "23:05", 1),
            ("SGO", "02:08", "02:13", 2),
            ("BINA", "03:30", "03:40", 2),
            ("SGAC", "09:30", None, 2),
        ],
    },
    {
        "no": "20608",
        "name": "Mysuru - MGR Chennai Central Vande Bharat",
        "type": "VB",
        "zone": "SR",
        "days": "Except Wed",
        "stops": [
            ("MYS", None, "13:05", 1),
            ("SBC", "14:50", "14:55", 1),
            ("KPD", "17:48", "17:50", 1),
            ("MAS", "19:20", None, 1),
        ],
    },
]


def title_case_station(name: str) -> str:
    if not name:
        return ""
    words = name.strip().split()
    keep_upper = {"JN", "CST", "CSMT", "CSTM", "MMCT", "SMVB", "KSR", "MGR", "NR", "ER", "WR", "SR", "CR", "PH", "H"}
    out = []
    for w in words:
        wu = w.upper().rstrip(".")
        if wu in keep_upper:
            out.append(wu.title() if wu == "JN" else wu)
        else:
            out.append(w.capitalize())
    return " ".join(out)


def parse_hm(t: str):
    if not t or t == "None" or t == "null":
        return None
    parts = str(t).strip().split(":")
    if len(parts) < 2:
        return None
    try:
        h = int(parts[0])
        m = int(parts[1])
        return h * 60 + m
    except ValueError:
        return None


def fmt_hm(mins):
    if mins is None:
        return None
    mins = int(mins) % 1440
    return f"{mins // 60:02d}:{mins % 60:02d}"


def infer_train_type(no: str, name: str) -> str:
    nu = name.upper()
    if "VANDE BHARAT" in nu:
        return "VB"
    if "RAJDHANI" in nu:
        return "RAJ"
    if "SHATABDI" in nu:
        return "SHT"
    if "DURONTO" in nu:
        return "DUR"
    if "HUMSAFAR" in nu:
        return "HUM"
    if "GARIB RATH" in nu:
        return "GR"
    if "SAMPARK" in nu:
        return "SK"
    if "JAN SHATABDI" in nu:
        return "JS"
    if "MEMU" in nu or "DEMU" in nu or "EMMU" in nu or "MMTS" in nu or "LOCAL" in nu:
        return "MEMU"
    if "PASS" in nu or str(no).startswith("5"):
        return "PASS"
    if str(no).startswith("12") or str(no).startswith("22") or "SUPERFAST" in nu or " SF " in nu:
        return "SF"
    if "MAIL" in nu:
        return "MAIL"
    return "EXP"


def main():
    print("Loading raw stations.json...")
    with open(RAW_DIR / "stations.json", "r", encoding="utf-8") as f:
        raw_stations = json.load(f)

    # Map old code -> canonical modern code
    remap = {old: info[0] for old, info in STATION_UPDATES.items() if old != info[0]}

    stations_map = {}
    for feat in raw_stations.get("features", []):
        props = feat.get("properties") or {}
        geom = feat.get("geometry")
        raw_code = (props.get("code") or "").strip().upper()
        if not raw_code:
            continue
        code = remap.get(raw_code, raw_code)
        coords = geom.get("coordinates") if geom and geom.get("coordinates") else None
        if not coords or len(coords) < 2:
            lon, lat = None, None
        else:
            lon, lat = round(float(coords[0]), 5), round(float(coords[1]), 5)

        raw_name = (props.get("name") or raw_code).strip()
        update_info = STATION_UPDATES.get(raw_code) or STATION_UPDATES.get(code)
        if update_info:
            modern_code, modern_name, aliases = update_info
            name = modern_name
            alias_list = list(dict.fromkeys(aliases + ([raw_code] if raw_code != code else [])))
        else:
            name = title_case_station(raw_name)
            alias_list = [raw_code] if raw_code != code else []

        stations_map[code] = {
            "code": code,
            "name": name,
            "state": props.get("state") or None,
            "zone": props.get("zone") or None,
            "lat": lat,
            "lon": lon,
            "aliases": alias_list,
            "trainCount": 0,
        }

    print(f"Loaded {len(stations_map)} stations.")

    print("Loading raw schedules.json...")
    with open(RAW_DIR / "schedules.json", "r", encoding="utf-8") as f:
        raw_sched = json.load(f)

    # Group stops by train_number
    train_rows = defaultdict(list)
    train_meta = {}
    for r in raw_sched:
        tno = str(r.get("train_number") or "").strip()
        if not tno:
            continue
        raw_st = (r.get("station_code") or "").strip().upper()
        if not raw_st:
            continue
        st = remap.get(raw_st, raw_st)
        day = r.get("day")
        try:
            day = int(day) if day is not None else 1
        except (ValueError, TypeError):
            day = 1
        arr_m = parse_hm(r.get("arrival"))
        dep_m = parse_hm(r.get("departure"))
        if arr_m is None and dep_m is None:
            continue

        # Sort key in absolute minutes from start of Day 1
        ref_m = arr_m if arr_m is not None else dep_m
        abs_m = (day - 1) * 1440 + ref_m

        train_rows[tno].append((abs_m, day, st, arr_m, dep_m, r.get("id", 0), r.get("station_name") or raw_st))
        if tno not in train_meta:
            tname = (r.get("train_name") or tno).strip()
            train_meta[tno] = {
                "no": tno,
                "name": tname,
                "type": infer_train_type(tno, tname),
            }

        # Ensure station exists in stations_map even if absent from stations.json
        if st not in stations_map:
            stations_map[st] = {
                "code": st,
                "name": title_case_station(r.get("station_name") or st),
                "state": None,
                "zone": None,
                "lat": None,
                "lon": None,
                "aliases": [],
                "trainCount": 0,
            }

    print(f"Grouped {len(train_rows)} trains from schedules.json.")

    # Build normalized trains dict
    trains_out = {}
    station_train_counts = defaultdict(int)

    for tno, rows in train_rows.items():
        # Sort by absolute minute, then id
        rows.sort(key=lambda x: (x[0], x[5]))

        # Deduplicate consecutive identical station stops (if any)
        stops = []
        seen_st = set()
        for abs_m, day, st, arr_m, dep_m, _, _ in rows:
            if st in seen_st:
                continue
            seen_st.add(st)
            # Compute monotonic abs arrival and departure minutes
            arr_abs = (day - 1) * 1440 + arr_m if arr_m is not None else None
            dep_abs = (day - 1) * 1440 + dep_m if dep_m is not None else None
            if arr_abs is not None and dep_abs is not None and dep_abs < arr_abs:
                # Midnight rollover while halted at station
                dep_abs += 1440
            if arr_abs is None:
                arr_abs = dep_abs
            if dep_abs is None:
                dep_abs = arr_abs
            stops.append([st, arr_abs, dep_abs])

        if len(stops) < 2:
            continue

        # Fix rare day=None / typo ordering anomalies where time jumps backwards or leaps > 24h
        fixed_stops = [stops[0]]
        for i in range(1, len(stops)):
            prev_dep = fixed_stops[-1][2]
            st, a, d = stops[i]
            while a < prev_dep - 60:
                a += 1440
                d += 1440
            # Repair bogus multi-day jumps (e.g. typo day=11 instead of day=1 on short passenger trains)
            while a - prev_dep > 1440:
                a -= 1440
                d -= 1440
            if a < prev_dep:
                a += 1440
                d += 1440
            if d < a:
                d += 1440
            fixed_stops.append([st, a, d])

        # Filter out non-stop pass-through stations (where arrival == departure at intermediate stops)
        # Keep source (index 0), destination (last index), and real commercial halts (dep > arr)
        commercial_stops = []
        for idx, s in enumerate(fixed_stops):
            if idx == 0 or idx == len(fixed_stops) - 1 or s[2] > s[1]:
                commercial_stops.append(s)

        if len(commercial_stops) < 2:
            continue

        meta = train_meta[tno]
        trains_out[tno] = {
            "no": tno,
            "name": meta["name"],
            "type": meta["type"],
            "days": "Check IRCTC",
            "stops": commercial_stops,
        }
        for s in commercial_stops:
            station_train_counts[s[0]] += 1

    # Merge / add supplementary modern IR trains
    added_supp = 0
    for st_info in SUPPLEMENTARY_TRAINS:
        tno = st_info["no"]
        stops = []
        for code, arr_s, dep_s, day in st_info["stops"]:
            c = remap.get(code, code)
            a_m = parse_hm(arr_s)
            d_m = parse_hm(dep_s)
            arr_abs = (day - 1) * 1440 + a_m if a_m is not None else None
            dep_abs = (day - 1) * 1440 + d_m if d_m is not None else None
            if arr_abs is not None and dep_abs is not None and dep_abs < arr_abs:
                dep_abs += 1440
            if arr_abs is None:
                arr_abs = dep_abs
            if dep_abs is None:
                dep_abs = arr_abs
            stops.append([c, arr_abs, dep_abs])
            if c not in stations_map:
                stations_map[c] = {
                    "code": c,
                    "name": title_case_station(c),
                    "state": None,
                    "zone": None,
                    "lat": None,
                    "lon": None,
                    "aliases": [],
                    "trainCount": 0,
                }
        if tno not in trains_out:
            added_supp += 1
            for s in stops:
                station_train_counts[s[0]] += 1
        trains_out[tno] = {
            "no": tno,
            "name": st_info["name"],
            "type": st_info["type"],
            "days": st_info.get("days", "Check IRCTC"),
            "updated": True,
            "stops": stops,
        }

    # Update station trainCounts
    for code, count in station_train_counts.items():
        if code in stations_map:
            stations_map[code]["trainCount"] = count

    # Sort stations list by trainCount desc, then name
    stations_list = sorted(
        stations_map.values(),
        key=lambda s: (-s["trainCount"], s["name"]),
    )

    with_coords = sum(1 for s in stations_list if s["lat"] is not None and s["lon"] is not None)
    total_stops = sum(len(t["stops"]) for t in trains_out.values())

    print(f"Writing processed files to {OUT_DIR}...")
    with open(OUT_DIR / "stations.json", "w", encoding="utf-8") as f:
        json.dump(stations_list, f, separators=(",", ":"))

    # Compact trains array for fast JSON parsing in Node.js:
    # Each entry: [no, name, type, days, updated(0/1), [[code, arrAbs, depAbs], ...]]
    compact_trains = [
        [
            t["no"],
            t["name"],
            t["type"],
            t.get("days", ""),
            1 if t.get("updated") else 0,
            t["stops"],
        ]
        for t in trains_out.values()
    ]
    with open(OUT_DIR / "trains.json", "w", encoding="utf-8") as f:
        json.dump(compact_trains, f, separators=(",", ":"))

    meta = {
        "totalStations": len(stations_list),
        "stationsWithCoords": with_coords,
        "totalTrains": len(compact_trains),
        "totalStops": total_stops,
        "supplementaryUpdatedTrains": added_supp,
        "renamedStationsNormalized": len(STATION_UPDATES),
    }
    with open(OUT_DIR / "meta.json", "w", encoding="utf-8") as f:
        json.dump(meta, f, indent=2)

    print("Done! Summary:")
    print(json.dumps(meta, indent=2))
    for fn in ["stations.json", "trains.json", "meta.json"]:
        sz = os.path.getsize(OUT_DIR / fn) / (1024 * 1024)
        print(f"  {fn}: {sz:.2f} MB")


if __name__ == "__main__":
    main()
