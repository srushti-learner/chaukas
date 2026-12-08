import type { Manifest, PlantIdentity, KnowledgeProvider, Chunk, Evidence } from "../src/knowledge.js";
import type { Db } from "../src/db.js";
import type { CmmsQuery, CmmsView } from "../src/cmmsOperations.js";
import { CmmsError } from "../src/maintainx.js";

/** Minimal synthetic text PDF for the offline demo and extraction regression tests. */
export function syntheticPdf(pages: string[]): Buffer {
  const objects: string[] = [];
  const ids = pages.map((_, i) => 4 + i * 2);
  objects.push("<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${ids.map((id) => `${id} 0 R`).join(" ")}] /Count ${pages.length} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  for (let i = 0; i < pages.length; i++) {
    const lines = pages[i].split("\n").map((line) => `(${line.replace(/([\\()])/g, "\\$1")}) Tj T*`).join("\n");
    const stream = `BT /F1 12 Tf 14 TL 40 760 Td\n${lines}\nET`;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${ids[i] + 1} 0 R >>`,
      `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`);
  }
  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
    + offsets.slice(1).map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")
    + `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(pdf);
}

export const demoEngineer: PlantIdentity = {
  subject: "synthetic-engineer", user: "demo-engineer", tenant: "demo-plant", site: "demo-site",
  groups: ["technicians", "engineers"], assets: ["MCH-004", "MCH-014"], role: "engineer",
};
export const demoReader: PlantIdentity = { ...demoEngineer, subject: "synthetic-reader", user: "demo-reader", groups: ["technicians"], role: "reader" };
export function demoManifest(asset = "MCH-004", revision = "2"): Manifest {
  return { documentId: `manual-${asset}`, revision, title: `Synthetic ${asset} reference`, tenant: "demo-plant", site: "demo-site",
    assets: [asset], model: asset === "MCH-004" ? "DEMO-A" : "DEMO-B", groups: ["technicians"], effectiveAt: 1,
    language: "en", source: "synthetic-demo" };
}

export function demoObservationDocument(asset = "MCH-004"): { manifest: Manifest; bytes: Buffer } {
  const reference = asset === "MCH-004" ? [
    "Unexpected rattling in this synthetic hydraulic press scenario",
    "cannot identify a failed component. Record the onset and whether",
    "the already noticed sound was continuous or intermittent.",
    "Compare recorded work-order history and share the observations",
    "with an engineer. Do not operate, adjust, open or bypass equipment",
    "to obtain more observations.",
  ] : [
    "The synthetic inventory label is on the blue document folder.",
    "This reference contains no diagnostic guidance.",
  ];
  return { manifest: demoManifest(asset, "3"), bytes: syntheticPdf([
    "Synthetic evaluation reference only.\nThis is not a real plant maintenance procedure.",
    reference.join("\n"),
  ]) };
}

/**
 * Synthetic interim troubleshooting reference for the demo hydraulic presses (MCH-004, MCH-014). Each guidance sentence
 * is one retrievable excerpt, so a cited answer carries the whole set of worker-safe checks. The steps stay outside
 * guards and pressurised parts: opening, adjusting, refilling or repairing is left to authorised maintenance.
 */
export function demoTroubleshootingDocument(asset = "MCH-004"): { manifest: Manifest; bytes: Buffer } {
  return { manifest: { ...demoManifest(asset, "1"), documentId: `troubleshooting-${asset}`,
    title: `Synthetic ${asset} interim troubleshooting: knocking noise or oil leak` }, bytes: syntheticPdf([
    "Synthetic evaluation reference only.\nThis is not a real plant maintenance procedure.\nInterim guidance until an engineer reviews the press.",
    [
      "If the press makes a knocking noise or leaks oil, first stop the cycle with the normal stop control,",
      "keep hands away from the ram and die area, check the oil level in the sight glass from outside,",
      "and note from a distance where the oil is dripping without touching hoses or fittings.",
      "Place a drip tray and absorbent under the leak and mark the floor so nobody slips.",
      "If the oil level is low, the oil keeps dripping, or the knocking continues, keep the press stopped",
      "and raise a maintenance request.",
      "Do not open guards, loosen fittings, refill oil or restart the press to test it; that work is for",
      "authorised maintenance after lockout.",
    ].join("\n"),
  ]) };
}

export function demoHistoryReader(conn: Db): (query: CmmsQuery) => Promise<CmmsView> {
  return async query => {
    if (!["asset_history", "find_tickets"].includes(query.operation))
      throw new CmmsError("synthetic_history_operation_unavailable");
    if (!query.machineId || !demoEngineer.assets.includes(query.machineId))
      throw new CmmsError("synthetic_history_asset_unavailable");
    const machine = conn.prepare("SELECT name FROM machines WHERE id=?").get(query.machineId);
    if (!machine) throw new CmmsError("synthetic_history_asset_unavailable");
    const rows = conn.prepare("SELECT id,issue,status FROM work_orders WHERE machine_id=? ORDER BY id LIMIT 201").all(query.machineId);
    if (rows.length > 200) throw new CmmsError("synthetic_history_incomplete");
    if (query.priority || query.status && query.status !== "OPEN") throw new CmmsError("synthetic_history_filter_unavailable");
    const open = query.openOnly || query.status === "OPEN";
    const filtered = open ? rows.filter(row => row.status === "open") : rows;
    return { kind: "cmms", title: query.operation, subject: String(machine.name),
      headline: "Disposable synthetic records only", fields: [],
      rows: filtered.map(row => ({ id: String(row.id), label: String(row.issue ?? "No recorded issue"), value: String(row.status) })),
      speech: { kind: "tickets", count: filtered.length, filtered: !!open,
        ...(filtered[0] ? { first: { id: String(filtered[0].id), status: String(filtered[0].status).toUpperCase() } } : {}) } };
  };
}

/** Explicit test double, never wired into the application's default provider. */
export class DemoKnowledgeProvider implements KnowledgeProvider {
  chunks = new Map<string, Chunk>();
  retrievedFiles: string[] = [];
  async upload(chunk: Chunk): Promise<string> { this.chunks.set(chunk.id, chunk); return chunk.id; }
  async retrieve(query: string, files: Record<string, string>): Promise<Evidence[]> {
    this.retrievedFiles = Object.keys(files);
    return this.retrievedFiles.map((id) => this.chunks.get(id)!)
      .filter((c) => c && query.toLowerCase().includes("label") && c.text.includes("label"))
      .map((c) => ({ chunkId: c.id, quote: c.text }));
  }
  async select(_query: string, evidence: Evidence[]): ReturnType<KnowledgeProvider["select"]> {
    return { status: "success", evidence: evidence.slice(0, 3) };
  }
}
