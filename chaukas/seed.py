"""Synthetic plant data. No real data, ever. Deterministic so tests and benchmarks are repeatable.

About 20 machines (with look-alikes such as Press 4 and Press 14) and about 100 parts (with
near-duplicates such as bearing 6205 and 6305). Aliases cover English and Hindi/Hinglish phrasings.
"""
import sqlite3

MACHINES = [
    ("MCH-004", "Hydraulic Press 4", "Line 1", "press"),
    ("MCH-014", "Hydraulic Press 14", "Line 2", "press"),
    ("MCH-003", "Lathe 3", "Line 1", "lathe"),
    ("MCH-013", "Lathe 13", "Line 3", "lathe"),
    ("MCH-007", "CNC Mill 7", "Line 2", "cnc"),
    ("MCH-017", "CNC Mill 17", "Line 3", "cnc"),
    ("MCH-002", "Air Compressor 2", "Utilities", "compressor"),
    ("MCH-012", "Air Compressor 12", "Utilities", "compressor"),
    ("MCH-021", "Conveyor A", "Packing", "conveyor"),
    ("MCH-022", "Conveyor B", "Packing", "conveyor"),
    ("MCH-001", "Boiler 1", "Utilities", "boiler"),
    ("MCH-005", "Grinder 5", "Line 1", "grinder"),
    ("MCH-015", "Grinder 15", "Line 3", "grinder"),
    ("MCH-009", "Drill Press 9", "Line 2", "drill"),
    ("MCH-019", "Drill Press 19", "Line 3", "drill"),
    ("MCH-030", "Cooling Tower 1", "Utilities", "cooling"),
    ("MCH-031", "Packing Machine 1", "Packing", "packing"),
    ("MCH-032", "Packing Machine 2", "Packing", "packing"),
    ("MCH-040", "Forklift 1", "Stores", "forklift"),
    ("MCH-041", "Forklift 2", "Stores", "forklift"),
]

# Spoken short forms people actually use. kind -> (record_id, alias, lang)
MACHINE_ALIASES = {
    "MCH-004": [("press 4", "en"), ("press number 4", "en"), ("press char", "hi")],
    "MCH-014": [("press 14", "en"), ("press number 14", "en"), ("press chaudah", "hi")],
    "MCH-003": [("lathe 3", "en"), ("lathe machine 3", "en")],
    "MCH-013": [("lathe 13", "en"), ("lathe machine 13", "en")],
    "MCH-007": [("cnc 7", "en"), ("cnc mill 7", "en")],
    "MCH-017": [("cnc 17", "en"), ("cnc mill 17", "en")],
    "MCH-002": [("compressor 2", "en"), ("compressor do", "hi")],
    "MCH-012": [("compressor 12", "en"), ("compressor barah", "hi")],
    "MCH-021": [("conveyor a", "en"), ("conveyor ay", "hi")],
    "MCH-022": [("conveyor b", "en"), ("conveyor bee", "hi")],
    "MCH-001": [("boiler 1", "en"), ("boiler ek", "hi")],
    "MCH-005": [("grinder 5", "en"), ("grinder paanch", "hi")],
    "MCH-015": [("grinder 15", "en"), ("grinder pandrah", "hi")],
    "MCH-009": [("drill 9", "en"), ("drill press 9", "en")],
    "MCH-019": [("drill 19", "en"), ("drill press 19", "en")],
}


def _parts():
    parts = []
    # Ball bearings: 6200..6210 and 6300..6310 (6205 vs 6305 are classic near-duplicates)
    for base in (6200, 6300):
        for i in range(0, 11):
            n = base + i
            parts.append((f"BRG-{n}", f"Bearing {n}", "deep groove ball bearing", 12 + (n % 37)))
    # Hydraulic seals
    for size in (25, 30, 35, 40, 45, 50, 55, 60):
        parts.append((f"SEAL-{size}", f"Hydraulic Seal {size} mm", "rod seal", 5 + size % 17))
    # V-belts A-section
    for n in range(30, 60, 2):
        parts.append((f"BELT-A{n}", f"V-Belt A{n}", "A-section", 3 + n % 11))
    # O-rings
    for n in (10, 12, 14, 16, 18, 20, 22, 25):
        parts.append((f"ORING-{n}", f"O-Ring {n} mm", "nitrile", 40 + n))
    # Filters
    for i, nm in enumerate(["Oil Filter", "Air Filter", "Hydraulic Filter", "Fuel Filter"]):
        for v in ("S", "M", "L"):
            parts.append((f"FLT-{i}{v}", f"{nm} {v}", "cartridge", 4 + i + len(v)))
    # Fuses and contactors
    for a in (5, 10, 16, 20, 25, 32):
        parts.append((f"FUSE-{a}", f"Fuse {a} A", "cartridge fuse", 20 + a))
    for a in (9, 12, 18, 25):
        parts.append((f"CONT-{a}", f"Contactor {a} A", "3 pole", 3 + a % 5))
    # Fasteners
    for m in (8, 10, 12, 14, 16):
        parts.append((f"BOLT-M{m}", f"Hex Bolt M{m}", "grade 8.8", 100 + m))
        parts.append((f"NUT-M{m}", f"Hex Nut M{m}", "grade 8", 100 + m))
    # Oils and consumables
    for nm, pid in [("Hydraulic Oil 68", "OIL-H68"), ("Gear Oil 220", "OIL-G220"), ("Grease EP2", "GRS-EP2"),
                    ("Coolant Concentrate", "CLT-01"), ("Cutting Oil", "OIL-CUT")]:
        parts.append((pid, nm, "consumable", 15))
    return parts


PART_ALIASES = {
    "BRG-6205": [("bearing 6205", "en"), ("6205 bearing", "en"), ("6205", "en")],
    "BRG-6305": [("bearing 6305", "en"), ("6305 bearing", "en"), ("6305", "en")],
    "SEAL-50": [("seal 50", "en"), ("hydraulic seal 50", "en"), ("seal pachaas", "hi")],
    "OIL-H68": [("hydraulic oil", "en"), ("hydraulic tel", "hi"), ("oil 68", "en")],
    "OIL-G220": [("gear oil", "en")],
    "GRS-EP2": [("grease", "en"), ("grease ep2", "en")],
    "BELT-A40": [("belt a40", "en"), ("v belt a40", "en")],
}

USERS = [("raju", "Raju", "technician"), ("meena", "Meena", "technician"),
         ("anil", "Anil", "technician"), ("eng_patil", "Engineer Patil", "engineer")]


def seed(conn: sqlite3.Connection) -> None:
    if conn.execute("SELECT COUNT(*) c FROM machines").fetchone()["c"]:
        return
    conn.execute("BEGIN")
    conn.executemany("INSERT INTO machines(id,name,line,type) VALUES(?,?,?,?)", MACHINES)
    parts = _parts()
    conn.executemany("INSERT INTO parts(id,name,spec,stock) VALUES(?,?,?,?)", parts)
    rows = []
    for mid, name, _line, _t in MACHINES:
        rows.append(("machine", mid, name.lower(), "en", "seed"))
        rows.append(("machine", mid, mid.lower(), "en", "seed"))
        for a, lang in MACHINE_ALIASES.get(mid, []):
            rows.append(("machine", mid, a, lang, "seed"))
    for pid, name, _spec, _stock in parts:
        rows.append(("part", pid, name.lower(), "en", "seed"))
        rows.append(("part", pid, pid.lower(), "en", "seed"))
        for a, lang in PART_ALIASES.get(pid, []):
            rows.append(("part", pid, a, lang, "seed"))
    conn.executemany("INSERT INTO aliases(kind,record_id,alias,lang,source) VALUES(?,?,?,?,?)", rows)
    conn.execute("COMMIT")
