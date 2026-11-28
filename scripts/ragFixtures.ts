import type { Manifest, PlantIdentity, KnowledgeProvider, Chunk, Evidence } from "../src/knowledge.js";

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
