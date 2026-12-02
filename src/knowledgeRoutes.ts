import type http from "node:http";
import { json, readJson } from "./admin/routes.js";
import { KnowledgeError, type Knowledge, type PlantIdentity } from "./knowledge.js";
import type { LocalPlant } from "./localPlant.js";

function bodyObject(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new KnowledgeError("invalid_request", "Expected a JSON object.");
  return body as Record<string, unknown>;
}

export interface KnowledgeRequestContext {
  identity(): PlantIdentity | Promise<PlantIdentity>;
  context(): unknown | Promise<unknown>;
  cloud?: boolean;
}

export async function handleKnowledge(req: http.IncomingMessage, res: http.ServerResponse, url: URL, plant: LocalPlant | KnowledgeRequestContext, knowledge: Knowledge): Promise<void> {
  try {
    const identity = await plant.identity();
    const route = url.pathname.slice("/api/v1/knowledge".length);
    if ("cloud" in plant && plant.cloud && req.method !== "GET" && route !== "/query") {
      throw new KnowledgeError("pilot_disabled", "Onboarding, uploads and decisions are disabled in this cloud pilot.", 403);
    }
    const send = async (body: unknown, status = 200) => {
      await plant.identity();
      json(res, body, status);
    };
    if (route === "/context" && req.method === "GET") {
      await send(await plant.context());
    } else if (route === "/assets" && req.method === "POST") {
      const body = bodyObject(await readJson(req));
      if (typeof body.asset !== "string" || typeof body.model !== "string") throw new KnowledgeError("invalid_request", "Supply asset and model.");
      let definition: { displayName: string; line: string } | undefined;
      if (body.displayName !== undefined || body.line !== undefined) {
        if (typeof body.displayName !== "string" || typeof body.line !== "string") {
          throw new KnowledgeError("invalid_request", "Supply displayName and line together.");
        }
        definition = { displayName: body.displayName, line: body.line };
      }
      const asset = body.asset.trim();
      await knowledge.registerAsset({ ...identity, assets: [...identity.assets, asset] }, asset, body.model, definition);
      await send({ ok: true }, 201);
    } else if (route === "/documents" && req.method === "POST") {
      const body = bodyObject(await readJson(req));
      if (typeof body.pdfBase64 !== "string" || !body.pdfBase64 || !/^[a-zA-Z0-9+/]*={0,2}$/.test(body.pdfBase64)) {
        throw new KnowledgeError("invalid_request", "Supply pdfBase64 and manifest.");
      }
      const doc = await knowledge.ingest(identity, body.manifest, Buffer.from(body.pdfBase64, "base64"));
      await send({ document_id: doc.id, checksum: doc.checksum, status: doc.status, pages: [...new Set(doc.chunks.map((c) => c.page))].length }, 201);
    } else if (/^\/documents\/[^/]+$/.test(route) && req.method === "GET") {
      if (identity.role !== "engineer") throw new KnowledgeError("forbidden", "Only an engineer can review pending documents.", 403);
      await send(await knowledge.get(identity, route.split("/")[2]));
    } else if (/^\/documents\/[^/]+\/decision$/.test(route) && req.method === "POST") {
      const body = bodyObject(await readJson(req));
      if (typeof body.checksum !== "string" || typeof body.decision !== "string" || typeof body.reason !== "string") {
        throw new KnowledgeError("invalid_request", "Supply checksum, decision and reason.");
      }
      const doc = await knowledge.decide(identity, route.split("/")[2], body.checksum, body.decision, body.reason);
      await send({ document_id: doc.id, status: doc.status, error: doc.error });
    } else if (/^\/sources\/[^/]+$/.test(route) && req.method === "GET") {
      await send(await knowledge.source(identity, route.split("/")[2]));
    } else if (/^\/pdfs\/[^/]+$/.test(route) && req.method === "GET") {
      const pdf = await knowledge.pdf(identity, route.split("/")[2]);
      await plant.identity();
      res.writeHead(200, { "content-type": "application/pdf", "cache-control": "no-store", "content-disposition": 'inline; filename="approved-source.pdf"' });
      res.end(pdf);
    } else if (route === "/query" && req.method === "POST") {
      const body = bodyObject(await readJson(req));
      if (typeof body.machine !== "string" || typeof body.query !== "string") throw new KnowledgeError("invalid_request", "Supply machine and query.");
      const currentIdentity = await plant.identity();
      const result = await knowledge.ask(currentIdentity, body.machine, body.query, undefined, () => plant.identity());
      await send(result, result.status === "error" ? 503 : 200);
    } else json(res, { error: "not_found" }, 404);
  } catch (e) {
    console.error("[chaukas] knowledge request failed:", e instanceof Error ? e.message : String(e));
    json(res, { status: "error", code: e instanceof KnowledgeError ? e.code : "invalid_request",
      message: e instanceof Error ? e.message : String(e) }, e instanceof KnowledgeError ? e.httpStatus : 400);
  }
}
