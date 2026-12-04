import type http from "node:http";
import { json, readJson } from "./admin/routes.js";
import { KnowledgeError, type PlantIdentity } from "./knowledge.js";
import { CMMS_READS, exactCmmsId, type CmmsQuery } from "./cmmsOperations.js";
import type { OperationalExecutor } from "./executor.js";
import type { PlantMemberships } from "./plantMembership.js";
import type { PlantWorkflow } from "./plantWorkflow.js";
import type { PlantReview } from "./plantReview.js";
import type { PlantCmmsWrites } from "./plantCmmsWrites.js";
import { CmmsError } from "./maintainx.js";

export async function handlePlant(req: http.IncomingMessage, res: http.ServerResponse, url: URL, options: {
  members: PlantMemberships; workflow: PlantWorkflow; identity(): Promise<PlantIdentity>;
  executor: OperationalExecutor; triggerAdmission(): Promise<void>;
  review?: PlantReview;
  writes?: PlantCmmsWrites;
}): Promise<void> {
  try {
    const identity = await options.identity(), route = url.pathname.slice("/api/v1/plant".length);
    const send = async (value: unknown, status = 200) => { await options.identity(); json(res, value, status); };
    const admissionMessage = "Google/IAP admission is separately controlled. An app row is not a guarantee of upstream access. Account or Workspace restrictions may still apply.";
    const trigger = async (id: string) => {
      try {
        await options.triggerAdmission();
        await options.members.recordAdmissionDispatch(id, null);
        return { admissionJob: "requested" };
      } catch {
        await options.members.recordAdmissionDispatch(id, "admission_job_unavailable");
        return { admissionJob: "not_started", admissionError: "admission_job_unavailable",
          message: "Membership saved; Google/IAP admission remains pending. Retry admission or contact the operator." };
      }
    };
    if (route === "/context" && req.method === "GET") {
      await send({ ...await options.members.context(identity), admissionNotice: admissionMessage });
    } else if (route === "/requests" && req.method === "GET") {
      const result = await options.workflow.list(identity, url.searchParams.get("status") ?? "all");
      const eligibility = identity.role === "engineer" && options.review
        ? await options.review.eligibility(identity, result.requests) : undefined;
      await send({ prototypeSelfApprovalEnabled: result.prototypeSelfApprovalEnabled,
        requests: result.requests.map(request => ({ ...request, ...(eligibility
        ? { enterpriseReview: eligibility.get(request.id) } : {}) })) });
    } else if (route === "/cmms/write/status" && req.method === "GET") {
      await options.members.require(await options.identity(), "cmms:write");
      await send(options.writes ? await options.writes.status(options.identity)
        : { enabled: false, syntheticOnly: true, internalRequestsRequireIndependentApproval: true, operations: [] });
    } else if (route === "/cmms/write/preview" && req.method === "POST" && options.writes) {
      await send(await options.writes.prepare(options.identity, await readJson(req)));
    } else if (route === "/cmms/write/submit" && req.method === "POST" && options.writes) {
      await send(await options.writes.edit(options.identity, await readJson(req)));
    } else if (route === "/cmms/write/reconcile" && req.method === "POST" && options.writes) {
      await send(await options.writes.reconcileEdit(options.identity, await readJson(req)));
    } else if (route === "/cmms/write/operations" && req.method === "GET" && options.writes) {
      await send(await options.writes.operations(options.identity));
    } else if (/^\/requests\/[1-9]\d*\/cmms\/(preview|submit|reconcile)$/.test(route) && options.writes) {
      const id = Number(route.split("/")[2]), action = route.split("/")[4];
      if (action === "preview" && req.method === "GET") await send(await options.writes.preview(options.identity, id));
      else if (action === "submit" && req.method === "POST") await send(await options.writes.submit(options.identity, id, await readJson(req)));
      else if (action === "reconcile" && req.method === "POST") {
        const body = await readJson(req);
        if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length) throw new KnowledgeError("invalid_request", "Reconcile uses only the request ID.");
        await send(await options.writes.reconcile(options.identity, id));
      } else await send({ code: "not_found" }, 404);
    } else if (route === "/enterprise/status" && req.method === "GET" && options.review) {
      await send(await options.review.status(await options.identity()));
    } else if (/^\/requests\/[1-9]\d*\/review\/preview$/.test(route) && req.method === "GET" && options.review) {
      await send(await options.review.preview(await options.identity(), Number(route.split("/")[2])));
    } else if (/^\/requests\/[1-9]\d*\/review$/.test(route) && req.method === "POST" && options.review) {
      await options.members.require(await options.identity(), "requests:review");
      const body = await readJson(req);
      if (!body || typeof body !== "object" || Array.isArray(body)
        || Object.keys(body).some(key => !["digest", "confirmed"].includes(key))
        || Object.keys(body).length && (!("digest" in body) || typeof body.digest !== "string" || !("confirmed" in body) || body.confirmed !== true)) {
        throw new KnowledgeError("invalid_request", "Supply only the server preview digest and explicit confirmation; no caller evidence or provider settings.");
      }
      const controller = new AbortController(), abort = () => controller.abort();
      res.once("close", abort);
      try {
        await send(await options.review.review(options.identity, Number(route.split("/")[2]), controller.signal,
          "confirmed" in body && body.confirmed === true && "digest" in body && typeof body.digest === "string"
            ? { digest: body.digest, confirmed: true } : undefined));
      } finally { res.removeListener("close", abort); }
    } else if (/^\/requests\/[1-9]\d*\/decision$/.test(route) && req.method === "POST") {
      await send(await options.workflow.decide(await options.identity(), Number(route.split("/")[2]), await readJson(req)));
    } else if (route === "/people" && req.method === "GET") {
      await send({ ...await options.members.people(identity), admissionNotice: admissionMessage });
    } else if (route === "/people" && req.method === "POST") {
      const saved = await options.members.save(await options.identity(), await readJson(req));
      await send({ ...saved, ...await trigger(saved.id) }, 201);
    } else if (/^\/people\/[a-f0-9-]{36}$/.test(route) && req.method === "PATCH") {
      const saved = await options.members.save(await options.identity(), await readJson(req), route.split("/")[2]);
      await send({ ...saved, ...(saved.admissionPending ? await trigger(saved.id) : {}) });
    } else if (/^\/people\/[a-f0-9-]{36}\/admission$/.test(route) && req.method === "POST") {
      await readJson(req);
      await options.members.retryAdmission(await options.identity(), route.split("/")[2]);
      await send(await trigger(route.split("/")[2]), 202);
    } else if (route === "/cmms" && req.method === "GET") {
      const current = await options.members.require(identity, "cmms:read");
      const operation = CMMS_READS.find(value => value === url.searchParams.get("operation"));
      if (!operation || operation === "technicians" || !options.executor.cmmsRead) throw new KnowledgeError("invalid_request", "Select an available scoped CMMS read.");
      const query: CmmsQuery = { operation };
      if (url.searchParams.has("openOnly")) {
        if (!["true", "false"].includes(url.searchParams.get("openOnly")!)) throw new KnowledgeError("invalid_request", "openOnly must be true or false.");
        query.openOnly = url.searchParams.get("openOnly") === "true";
      }
      if (url.searchParams.has("assetId")) query.machineId = url.searchParams.get("assetId")!;
      if (url.searchParams.has("partId")) query.partId = url.searchParams.get("partId")!;
      if (query.machineId && !current.assets.includes(query.machineId) || query.partId && !current.parts?.includes(query.partId)) {
        throw new KnowledgeError("forbidden", "The requested equipment or part is outside this plant.", 403);
      }
      if (url.searchParams.has("ticketId")) {
        const id = exactCmmsId(url.searchParams.get("ticketId"));
        if (id === null) throw new KnowledgeError("invalid_request", "Use an exact ticket ID.");
        query.ticketId = id;
      }
      if (["asset_details", "asset_history", "find_tickets", "pm_schedules"].includes(operation) && !query.machineId
        || operation === "part_storage" && !query.partId || ["ticket_details", "checklist"].includes(operation) && !query.ticketId) {
        throw new KnowledgeError("invalid_request", "Select an authorized asset, part or exact ticket.");
      }
      await send(await options.executor.cmmsRead(query));
    } else await send({ code: "not_found" }, 404);
  } catch (error) {
    const known = error instanceof KnowledgeError;
    const cmms = error instanceof CmmsError;
    json(res, { code: known || cmms ? error.code : "plant_operation_failed",
      message: known || cmms ? error.message : "Plant operation failed. Refresh before retrying." }, known ? error.httpStatus : 503);
  }
}
