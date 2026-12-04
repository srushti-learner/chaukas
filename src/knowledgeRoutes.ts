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
  plantDemo?: boolean;
  authorise?(capability: "documents:upload" | "documents:approve"): Promise<PlantIdentity>;
}

async function readUpload(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += bytes.length;
    // Ten MB PDF, base64 expansion, and a bounded manifest; extraction enforces PDF limits.
    if (length > 14_000_000) throw new KnowledgeError("invalid_pdf", "Upload a PDF of at most 10 MB.", 413);
    chunks.push(bytes);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export async function handleKnowledge(req: http.IncomingMessage, res: http.ServerResponse, url: URL, plant: LocalPlant | KnowledgeRequestContext, knowledge: Knowledge): Promise<void> {
  try {
    const identity = await plant.identity();
    const route = url.pathname.slice("/api/v1/knowledge".length);
    const cloud = "cloud" in plant && !!plant.cloud;
    const context = plant as KnowledgeRequestContext;
    const mutation = cloud && req.method !== "GET" && route !== "/query";
    const capability = req.method === "POST" && (route === "/assets" || route === "/documents") ? "documents:upload"
      : req.method === "POST" && /^\/documents\/[^/]+\/(?:decision|index)$/.test(route) ? "documents:approve" : undefined;
    if (mutation && (!context.plantDemo || !context.authorise || !capability)) {
      throw new KnowledgeError("pilot_disabled", "Onboarding, uploads and decisions are disabled in this cloud pilot.", 403);
    }
    const refreshIdentity = async () => {
      const current = mutation ? await context.authorise!(capability!) : await plant.identity();
      if (current.subject !== identity.subject || current.tenant !== identity.tenant || current.site !== identity.site
          || ((mutation || identity.role === "engineer") && current.role !== "engineer")
          || !identity.assets.every(asset => current.assets.includes(asset))
          || !identity.groups.every(group => current.groups.includes(group))) {
        throw new KnowledgeError("forbidden", "Plant authorization changed; reload your assigned scope.", 403);
      }
      return current;
    };
    await refreshIdentity();
    const send = async (body: unknown, status = 200) => {
      await refreshIdentity();
      json(res, body, status);
    };
    if (route === "/context" && req.method === "GET") {
      const base = await plant.context();
      await send(base && typeof base === "object" ? { ...base, assetModels: await knowledge.assetModels(identity) } : base);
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
      await knowledge.registerAsset(cloud ? identity : { ...identity, assets: [...identity.assets, asset] }, asset, body.model, definition,
        cloud ? { existingOnly: true, refreshIdentity } : undefined);
      await send({ ok: true }, 201);
    } else if (route === "/documents" && req.method === "GET") {
      await send({ documents: await knowledge.list(identity) });
    } else if (route === "/documents" && req.method === "POST") {
      const body = bodyObject(await readUpload(req));
      if (typeof body.pdfBase64 !== "string" || !body.pdfBase64 || !/^[a-zA-Z0-9+/]*={0,2}$/.test(body.pdfBase64)) {
        throw new KnowledgeError("invalid_request", "Supply pdfBase64 and filename (or an advanced manifest).");
      }
      const bytes = Buffer.from(body.pdfBase64, "base64");
      const doc = body.manifest === undefined
        ? await knowledge.ingestFile(identity, body.filename, body.asset, bytes, refreshIdentity)
        : await knowledge.ingest(identity, body.manifest, bytes, refreshIdentity);
      await send({ document_id: doc.id, checksum: doc.checksum, status: doc.status, pages: [...new Set(doc.chunks.map((c) => c.page))].length }, 201);
    } else if (/^\/documents\/[^/]+$/.test(route) && req.method === "GET") {
      if (identity.role !== "engineer") throw new KnowledgeError("forbidden", "Only an engineer can review pending documents.", 403);
      await send(await knowledge.get(identity, route.split("/")[2]));
    } else if (/^\/documents\/[^/]+\/index$/.test(route) && req.method === "POST") {
      const id = route.split("/")[2];
      try {
        const doc = await knowledge.indexDocument(identity, id, refreshIdentity);
        await send({ document_id: doc.id, status: doc.status, error: doc.error });
      } catch (error) {
        if (error instanceof KnowledgeError && error.httpStatus === 503) {
          const doc = await knowledge.get(await refreshIdentity(), id);
          if (doc.status === "failed") {
            await send({ document_id: doc.id, status: doc.status, error: doc.error, code: error.code, message: error.message }, 503);
            return;
          }
        }
        throw error;
      }
    } else if (/^\/documents\/[^/]+\/decision$/.test(route) && req.method === "POST") {
      const body = bodyObject(await readJson(req));
      if (typeof body.checksum !== "string" || typeof body.decision !== "string" || typeof body.reason !== "string") {
        throw new KnowledgeError("invalid_request", "Supply checksum, decision and reason.");
      }
      try {
        // Request-based cloud CPU requires the HTTP request to remain active during indexing.
        const doc = await knowledge.decide(identity, route.split("/")[2], body.checksum, body.decision, body.reason,
          { refreshIdentity });
        await send({ document_id: doc.id, status: doc.status, error: doc.error });
      } catch (error) {
        if (cloud && (body.decision === "approved" || body.decision === "reindex")
            && error instanceof KnowledgeError && error.httpStatus === 503) {
          const doc = await knowledge.get(await refreshIdentity(), route.split("/")[2]);
          if (doc.status === "failed") {
            await send({ document_id: doc.id, status: doc.status, error: doc.error, code: error.code, message: error.message }, 503);
            return;
          }
        }
        throw error;
      }
    } else if (/^\/sources\/[^/]+$/.test(route) && req.method === "GET") {
      await send(await knowledge.source(identity, route.split("/")[2]));
    } else if (/^\/pdfs\/[^/]+$/.test(route) && req.method === "GET") {
      const pdf = await knowledge.pdf(identity, route.split("/")[2], refreshIdentity);
      await refreshIdentity();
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
