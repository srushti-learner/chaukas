/**
 * Synthetic plant data. No real data, ever. Deterministic so tests and benchmarks are repeatable.
 *
 * 20 machines (with look-alikes such as Press 4 and Press 14) and 90 parts (with near-duplicates such as
 * bearing 6205 and 6305). Aliases cover English and Hindi/Hinglish phrasings.
 */
import { type Db, count } from "./db.js";

export const MACHINES: [string, string, string, string][] = [
  ["MCH-004", "Hydraulic Press 4", "Line 1", "press"],
  ["MCH-014", "Hydraulic Press 14", "Line 2", "press"],
  ["MCH-003", "Lathe 3", "Line 1", "lathe"],
  ["MCH-013", "Lathe 13", "Line 3", "lathe"],
  ["MCH-007", "CNC Mill 7", "Line 2", "cnc"],
  ["MCH-017", "CNC Mill 17", "Line 3", "cnc"],
  ["MCH-002", "Air Compressor 2", "Utilities", "compressor"],
  ["MCH-012", "Air Compressor 12", "Utilities", "compressor"],
  ["MCH-021", "Conveyor A", "Packing", "conveyor"],
  ["MCH-022", "Conveyor B", "Packing", "conveyor"],
  ["MCH-001", "Boiler 1", "Utilities", "boiler"],
  ["MCH-005", "Grinder 5", "Line 1", "grinder"],
  ["MCH-015", "Grinder 15", "Line 3", "grinder"],
  ["MCH-009", "Drill Press 9", "Line 2", "drill"],
  ["MCH-019", "Drill Press 19", "Line 3", "drill"],
  ["MCH-030", "Cooling Tower 1", "Utilities", "cooling"],
  ["MCH-031", "Packing Machine 1", "Packing", "packing"],
  ["MCH-032", "Packing Machine 2", "Packing", "packing"],
  ["MCH-040", "Forklift 1", "Stores", "forklift"],
  ["MCH-041", "Forklift 2", "Stores", "forklift"],
];

// Spoken short forms people actually use: record_id -> [alias, lang]
export const MACHINE_ALIASES: Record<string, [string, string][]> = {
  "MCH-004": [["press 4", "en"], ["press number 4", "en"], ["press char", "hi"]],
  "MCH-014": [["press 14", "en"], ["press number 14", "en"], ["press chaudah", "hi"]],
  "MCH-003": [["lathe 3", "en"], ["lathe machine 3", "en"]],
  "MCH-013": [["lathe 13", "en"], ["lathe machine 13", "en"]],
  "MCH-007": [["cnc 7", "en"], ["cnc mill 7", "en"]],
  "MCH-017": [["cnc 17", "en"], ["cnc mill 17", "en"]],
  "MCH-002": [["compressor 2", "en"], ["compressor do", "hi"]],
  "MCH-012": [["compressor 12", "en"], ["compressor barah", "hi"]],
  "MCH-021": [["conveyor a", "en"], ["conveyor ay", "hi"]],
  "MCH-022": [["conveyor b", "en"], ["conveyor bee", "hi"]],
  "MCH-001": [["boiler 1", "en"], ["boiler ek", "hi"]],
  "MCH-005": [["grinder 5", "en"], ["grinder paanch", "hi"]],
  "MCH-015": [["grinder 15", "en"], ["grinder pandrah", "hi"]],
  "MCH-009": [["drill 9", "en"], ["drill press 9", "en"]],
  "MCH-019": [["drill 19", "en"], ["drill press 19", "en"]],
};

export function parts(): [string, string, string, number][] {
  const out: [string, string, string, number][] = [];
  // Ball bearings: 6200..6210 and 6300..6310 (6205 vs 6305 are classic near-duplicates)
  for (const base of [6200, 6300]) {
    for (let i = 0; i <= 10; i++) {
      const n = base + i;
      out.push([`BRG-${n}`, `Bearing ${n}`, "deep groove ball bearing", 12 + (n % 37)]);
    }
  }
  for (const size of [25, 30, 35, 40, 45, 50, 55, 60]) out.push([`SEAL-${size}`, `Hydraulic Seal ${size} mm`, "rod seal", 5 + (size % 17)]);
  for (let n = 30; n < 60; n += 2) out.push([`BELT-A${n}`, `V-Belt A${n}`, "A-section", 3 + (n % 11)]);
  for (const n of [10, 12, 14, 16, 18, 20, 22, 25]) out.push([`ORING-${n}`, `O-Ring ${n} mm`, "nitrile", 40 + n]);
  ["Oil Filter", "Air Filter", "Hydraulic Filter", "Fuel Filter"].forEach((nm, i) => {
    for (const v of ["S", "M", "L"]) out.push([`FLT-${i}${v}`, `${nm} ${v}`, "cartridge", 4 + i + v.length]);
  });
  for (const a of [5, 10, 16, 20, 25, 32]) out.push([`FUSE-${a}`, `Fuse ${a} A`, "cartridge fuse", 20 + a]);
  for (const a of [9, 12, 18, 25]) out.push([`CONT-${a}`, `Contactor ${a} A`, "3 pole", 3 + (a % 5)]);
  for (const m of [8, 10, 12, 14, 16]) {
    out.push([`BOLT-M${m}`, `Hex Bolt M${m}`, "grade 8.8", 100 + m]);
    out.push([`NUT-M${m}`, `Hex Nut M${m}`, "grade 8", 100 + m]);
  }
  for (const [nm, pid] of [["Hydraulic Oil 68", "OIL-H68"], ["Gear Oil 220", "OIL-G220"], ["Grease EP2", "GRS-EP2"],
    ["Coolant Concentrate", "CLT-01"], ["Cutting Oil", "OIL-CUT"]]) {
    out.push([pid, nm, "consumable", 15]);
  }
  return out;
}

export const PART_ALIASES: Record<string, [string, string][]> = {
  "BRG-6205": [["bearing 6205", "en"], ["6205 bearing", "en"], ["6205", "en"]],
  "BRG-6305": [["bearing 6305", "en"], ["6305 bearing", "en"], ["6305", "en"]],
  "SEAL-50": [["seal 50", "en"], ["hydraulic seal 50", "en"], ["seal pachaas", "hi"]],
  "OIL-H68": [["hydraulic oil", "en"], ["hydraulic tel", "hi"], ["oil 68", "en"]],
  "OIL-G220": [["gear oil", "en"]],
  "GRS-EP2": [["grease", "en"], ["grease ep2", "en"]],
  "BELT-A40": [["belt a40", "en"], ["v belt a40", "en"]],
};

export const USERS = [["raju", "Raju", "technician"], ["meena", "Meena", "technician"],
  ["anil", "Anil", "technician"], ["eng_patil", "Engineer Patil", "engineer"]];

export function seed(conn: Db): void {
  if (count(conn, "machines")) return;
  conn.exec("BEGIN");
  try {
    const m = conn.prepare("INSERT INTO machines(id,name,line,type) VALUES(?,?,?,?)");
    for (const r of MACHINES) m.run(...r);
    const ps = parts();
    const p = conn.prepare("INSERT INTO parts(id,name,spec,stock) VALUES(?,?,?,?)");
    for (const r of ps) p.run(...r);
    const al: [string, string, string, string, string][] = [];
    for (const [mid, name] of MACHINES) {
      al.push(["machine", mid, name.toLowerCase(), "en", "seed"]);
      al.push(["machine", mid, mid.toLowerCase(), "en", "seed"]);
      for (const [a, lang] of MACHINE_ALIASES[mid] ?? []) al.push(["machine", mid, a, lang, "seed"]);
    }
    for (const [pid, name] of ps) {
      al.push(["part", pid, name.toLowerCase(), "en", "seed"]);
      al.push(["part", pid, pid.toLowerCase(), "en", "seed"]);
      for (const [a, lang] of PART_ALIASES[pid] ?? []) al.push(["part", pid, a, lang, "seed"]);
    }
    const a = conn.prepare("INSERT INTO aliases(kind,record_id,alias,lang,source) VALUES(?,?,?,?,?)");
    for (const r of al) a.run(...r);
    conn.exec("COMMIT");
  } catch (e) {
    conn.exec("ROLLBACK");
    throw e;
  }
}
