import type { Config } from "./config.js";
import { Knowledge, KnowledgeError, type PlantIdentity } from "./knowledge.js";
import { PlantMemberships, statement } from "./plantMembership.js";
import type { PlantWorkflow } from "./plantWorkflow.js";
import { Audit } from "./audit.js";
import { randomUUID } from "node:crypto";
import { GoogleEnterpriseReviewer, REVIEW_ASSISTANT, parseReviewQualification, reviewHash, withReviewDeadline,
  type EnterpriseReviewer, type ReviewContext, type ReviewHttp, type ReviewQualification } from "./enterpriseReview.js";

const notApproved = () => new KnowledgeError("enterprise_transfer_not_approved",
  "Only the exact operator-approved request payload and applicable approved sources may be transferred.", 403);
export class PlantReview {
  private readonly qualification?: ReviewQualification;
  private readonly reviewer?: EnterpriseReviewer;
  private readonly shutdown = new AbortController();
  private busy = false;
  constructor(cfg: Config, private members: PlantMemberships, private workflow: PlantWorkflow,
    private knowledge: Knowledge, http?: ReviewHttp) {
    if (!cfg.enterpriseReviewEnabled) return;
    this.qualification = parseReviewQualification(cfg.enterpriseReviewQualification);
    if (cfg.enterpriseReviewAssistant !== (this.qualification.assistant ?? REVIEW_ASSISTANT)) {
      throw new Error("Enterprise review requires the exact assistant pinned in the transfer manifest.");
    }
    if (!this.qualification.syntheticOnly && !cfg.ragTransferApproved) {
      throw new Error("Normal plant review requires RAG_TRANSFER_APPROVED and explicit version 2 transfer approval.");
    }
    this.reviewer = new GoogleEnterpriseReviewer(this.qualification, http);
  }
  close(): void { this.shutdown.abort(); }
  async status(identity: PlantIdentity) {
    await this.members.require(identity, "requests:review");
    return { status: this.reviewer ? this.qualification?.syntheticOnly ? "synthetic_qualification" : "normal_pinned" : "unconfigured", provider: "Gemini Enterprise review",
      syntheticOnly: this.qualification?.syntheticOnly ?? true, draftOnly: true, liveVerified: false,
      message: this.reviewer
        ? this.qualification?.syntheticOnly
          ? "Restricted review scope. Exact request/source pins and live assistant checks required."
          : "Normal plant evidence transfer configured. Exact request/source pins, preview confirmation and live assistant checks required; not live-qualified."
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
        ? "Eligible for draft preflight. Exact transfer preview and live provider checks apply; not approval."
        : "Enterprise draft unavailable: request or applicable sources are not operator-pinned for transfer." });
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
    const context: ReviewContext = { schemaVersion: 1, language: "en", plant: pin.syntheticOnly ? "synthetic-qualification" : "operator-approved-plant",
      question: `Review this reported internal request using only the supplied ${pin.syntheticOnly ? "synthetic " : ""}evidence. Stock was not fetched. Physical condition and part compatibility are not verified. State unsupported facts and missing evidence explicitly; do not infer compatibility or authorise any action.`,
      equipment: { id: request.asset, model: sources.model },
      request: { id, kind: request.payload.name, reportedIssue: request.payload.issue, parts: request.payload.parts },
      evidence: sources.evidence };
    if (Buffer.byteLength(JSON.stringify(context)) > 64000) throw new KnowledgeError("enterprise_input_limit", "Review context exceeds its bounded transfer limit.", 409);
    return { context, requestVersion: request.version, fingerprint: reviewHash(JSON.stringify({
      actor: { id: actor.membershipId, memberVersion: actor.membershipVersion, plantVersion: actor.plantVersion, groups: actor.groups },
      policy: policy.version, transferPolicy: pin, request, context,
    })) };
  }
  async preview(identity: PlantIdentity, id: number) {
    const snapshot = await this.assemble(identity, id);
    return { requestId: id, digest: snapshot.fingerprint, context: snapshot.context,
      message: "These exact request details and document excerpts will be sent to the server-pinned Gemini Enterprise assistant. AI draft only; no action or approval." };
  }
  async review(identity: () => Promise<PlantIdentity>, id: number, cancelled: AbortSignal, confirmation?: { digest: string; confirmed: true }) {
    await this.members.require(await identity(), "requests:review");
    if (!this.reviewer) throw new KnowledgeError("enterprise_unconfigured", "Gemini Enterprise review is not configured.", 503);
    if (!Number.isSafeInteger(id) || id < 1) throw new KnowledgeError("invalid_request", "Select an exact internal request ID.");
    if (this.busy) throw new KnowledgeError("enterprise_busy", "One review is already active on this instance. No automatic retry.", 429);
    const signal = AbortSignal.any([cancelled, this.shutdown.signal, AbortSignal.timeout(45000)]);
    this.busy = true;
    try {
      signal.throwIfAborted();
      const snapshot = await withReviewDeadline(this.assemble(await withReviewDeadline(identity(), signal), id), signal);
      if (!this.qualification?.syntheticOnly && (confirmation?.confirmed !== true || confirmation.digest !== snapshot.fingerprint)) {
        throw new KnowledgeError("enterprise_confirmation_required", "Read the fresh exact evidence-transfer preview and explicitly confirm it.", 409);
      }
      const unchanged = async () => {
        signal.throwIfAborted();
        const fresh = await this.assemble(await identity(), id);
        if (fresh.fingerprint !== snapshot.fingerprint) throw new KnowledgeError("enterprise_context_changed",
          "Request, membership or source applicability changed. No draft was published; refresh before reviewing again.", 409);
        await this.members.require(await identity(), "requests:review");
        signal.throwIfAborted();
      };
      // Recheck after remote policy GETs, immediately before submitting any approved context.
      const transferId = randomUUID();
      const draft = await this.reviewer.review(snapshot.context, signal, async () => {
        await unchanged();
        await new Audit(this.members.db).log(transferId, "enterprise_transfer_attempt", {
          requestId: id, fingerprint: snapshot.fingerprint, syntheticOnly: this.qualification?.syntheticOnly,
        });
        await unchanged();
      });
      await withReviewDeadline(unchanged(), signal);
      await new Audit(this.members.db).log(transferId, "enterprise_draft_received", { requestId: id, fingerprint: snapshot.fingerprint });
      return { provider: "Gemini Enterprise review", scope: this.qualification?.syntheticOnly ? "synthetic_qualification" : "normal_pinned", draftOnly: true,
        requestId: id, requestVersion: snapshot.requestVersion, reviewedAt: new Date().toISOString(),
        limitations: [this.qualification?.syntheticOnly ? "Operator-pinned qualification scope only; not general private-plant integration."
          : "Operator-pinned plant context only; not native Enterprise indexed search or delegated document access.",
          "AI draft, not evidence, physical truth, a decision, job completion or authorisation.",
          "Stock not fetched. Condition and part compatibility are not verified. Citation IDs validate provenance, not semantic entailment."],
        draft, evidence: snapshot.context.evidence };
    } catch (error) {
      if (signal.aborted) throw new KnowledgeError("enterprise_cancelled", "Review timed out, disconnected or was cancelled. No draft was published.", 503);
      throw error;
    } finally { this.busy = false; }
  }
}
