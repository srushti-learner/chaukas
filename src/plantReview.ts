import type { Config } from "./config.js";
import { Knowledge, KnowledgeError, type PlantIdentity } from "./knowledge.js";
import { PlantMemberships, statement } from "./plantMembership.js";
import type { PlantWorkflow } from "./plantWorkflow.js";
import { GoogleEnterpriseReviewer, REVIEW_ASSISTANT, parseReviewQualification, reviewHash, withReviewDeadline,
  type EnterpriseReviewer, type ReviewContext, type ReviewHttp, type ReviewQualification } from "./enterpriseReview.js";

const notApproved = () => new KnowledgeError("enterprise_transfer_not_approved",
  "Only the exact operator-approved synthetic request and sources may be transferred. General plant review is not activated.", 403);
export class PlantReview {
  private readonly qualification?: ReviewQualification;
  private readonly reviewer?: EnterpriseReviewer;
  private readonly shutdown = new AbortController();
  private busy = false;
  constructor(cfg: Config, private members: PlantMemberships, private workflow: PlantWorkflow,
    private knowledge: Knowledge, http?: ReviewHttp) {
    if (!cfg.enterpriseReviewEnabled) return;
    if (cfg.enterpriseReviewAssistant !== REVIEW_ASSISTANT) throw new Error("Enterprise review requires the exact qualified assistant resource.");
    this.qualification = parseReviewQualification(cfg.enterpriseReviewQualification);
    this.reviewer = new GoogleEnterpriseReviewer(this.qualification, http);
  }
  close(): void { this.shutdown.abort(); }
  async status(identity: PlantIdentity) {
    await this.members.require(identity, "requests:review");
    return { status: this.reviewer ? "synthetic_qualification" : "unconfigured", provider: "Gemini Enterprise review",
      syntheticOnly: true, draftOnly: true, liveVerified: false,
      message: this.reviewer
        ? "Server-configured synthetic qualification only. Each request must match transfer pins and pass live Engine/Assistant checks; general plant transfer is not enabled."
        : "Gemini Enterprise review is not configured. Existing voice and local document retrieval remain separate." };
  }
  async eligibility(identity: PlantIdentity, requests: { id: number; status: string }[]) {
    await this.members.require(identity, "requests:review");
    const result = new Map<number, { eligible: boolean; message: string }>();
    for (const request of requests) {
      let eligible = false;
      if (request.status === "pending" && this.reviewer && this.qualification?.requests.some(pin => pin.id === request.id)) {
        try {
          await this.assemble(identity, request.id);
          eligible = true;
        } catch (error) {
          if (!(error instanceof KnowledgeError) || !["enterprise_transfer_not_approved", "enterprise_source_conflict",
            "enterprise_source_limit", "enterprise_input_limit", "invalid_request", "conflict"].includes(error.code)) throw error;
        }
      }
      result.set(request.id, { eligible, message: eligible
        ? "Eligible for synthetic qualification preflight only. Live provider checks still apply; the result is a draft, not approval."
        : "Enterprise draft unavailable: only an exact operator-approved pending synthetic request and applicable sources qualify. General plant transfer is not enabled; human review remains separate." });
    }
    await this.members.require(identity, "requests:review");
    return result;
  }
  private async assemble(identity: PlantIdentity, id: number) {
    const actor = await this.members.require(identity, "requests:review"), pin = this.qualification;
    if (!pin || actor.tenant !== pin.tenant || actor.site !== pin.site || actor.plantVersion !== pin.plantVersion) throw notApproved();
    const policy = await this.members.db.get<{ version: string }>(statement(
      "SELECT version FROM cloud_policy WHERE singleton=1", "SELECT version FROM cloud_policy WHERE singleton=1"));
    if (policy?.version !== pin.rootPolicySha256) throw notApproved();
    const request = await this.workflow.reviewRequest(actor, id);
    if (!pin.requests.some(pin => pin.id === id && pin.payloadSha256 === reviewHash(JSON.stringify(request.payload)))) throw notApproved();
    const sources = await this.knowledge.reviewEvidence(actor, request.asset, pin.documents);
    const context: ReviewContext = { schemaVersion: 1, language: "en", plant: "synthetic-qualification",
      question: "Review this reported internal request using only the supplied synthetic evidence. Stock was not fetched. Physical condition and part compatibility are not verified. State unsupported facts and missing evidence explicitly; do not infer compatibility or authorise any action.",
      equipment: { id: request.asset, model: sources.model },
      request: { id, kind: request.payload.name, reportedIssue: request.payload.issue, parts: request.payload.parts },
      evidence: sources.evidence };
    if (Buffer.byteLength(JSON.stringify(context)) > 64000) throw new KnowledgeError("enterprise_input_limit", "Synthetic review context exceeds its bounded transfer limit.", 409);
    return { context, requestVersion: request.version, fingerprint: reviewHash(JSON.stringify({
      actor: { id: actor.membershipId, memberVersion: actor.membershipVersion, plantVersion: actor.plantVersion, groups: actor.groups },
      policy: policy.version, request, context,
    })) };
  }
  async review(identity: () => Promise<PlantIdentity>, id: number, cancelled: AbortSignal) {
    await this.members.require(await identity(), "requests:review");
    if (!this.reviewer) throw new KnowledgeError("enterprise_unconfigured", "Gemini Enterprise review is not configured.", 503);
    if (!Number.isSafeInteger(id) || id < 1) throw new KnowledgeError("invalid_request", "Select an exact internal request ID.");
    if (this.busy) throw new KnowledgeError("enterprise_busy", "One review is already active on this instance. No automatic retry.", 429);
    const signal = AbortSignal.any([cancelled, this.shutdown.signal, AbortSignal.timeout(45000)]);
    this.busy = true;
    try {
      signal.throwIfAborted();
      const snapshot = await withReviewDeadline(this.assemble(await withReviewDeadline(identity(), signal), id), signal);
      const unchanged = async () => {
        signal.throwIfAborted();
        const fresh = await this.assemble(await identity(), id);
        if (fresh.fingerprint !== snapshot.fingerprint) throw new KnowledgeError("enterprise_context_changed",
          "Request, membership or source applicability changed. No draft was published; refresh before reviewing again.", 409);
        await this.members.require(await identity(), "requests:review");
        signal.throwIfAborted();
      };
      // Recheck after remote policy GETs, immediately before submitting any approved context.
      const draft = await this.reviewer.review(snapshot.context, signal, unchanged);
      await withReviewDeadline(unchanged(), signal);
      return { provider: "Gemini Enterprise review", scope: "synthetic_qualification", draftOnly: true,
        requestId: id, requestVersion: snapshot.requestVersion, reviewedAt: new Date().toISOString(),
        limitations: ["Synthetic qualification only; not general private-plant integration.",
          "AI draft, not evidence, physical truth, a decision, job completion or authorisation.",
          "Stock not fetched. Condition and part compatibility are not verified. Citation IDs validate provenance, not semantic entailment."],
        draft, evidence: snapshot.context.evidence };
    } catch (error) {
      if (signal.aborted) throw new KnowledgeError("enterprise_cancelled", "Review timed out, disconnected or was cancelled. No draft was published.", 503);
      throw error;
    } finally { this.busy = false; }
  }
}
