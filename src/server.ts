/**
 * Gateway: browser <-> Chaukas <-> Gemini Live. Plain node:http for the three HTTP routes, `ws` for the audio
 * WebSocket. (No web framework: fewer packages to install, and nothing here needs one.)
 *
 * WebSocket /ws
 *   browser -> server: binary = PCM16 mono 16 kHz audio; text JSON = {"type":"playback_done"} or
 *                      {"type":"client_latency","ms":123} or {"type":"text_input","text":"..."}
 *   server -> browser: binary = PCM16 mono 24 kHz audio; text JSON events (trace, interrupted, turn_complete, ...)
 * GET /stats             rolling p50 / p95 / p99 per stage
 * GET /audit/:turnId     the audit trace of one turn
 * /api/v1/*              the Admin API, owned by src/admin/routes.ts (see PLAN.md and docs/PROTOCOL.md)
 */
import { readFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer } from "ws";
import { handleAdmin, readJson } from "./admin/routes.js";
import { type Config, configFromEnv, validateDeploymentConfig, validateVoice, validateVoiceStyle, VOICE_CHOICES } from "./config.js";
import * as dbm from "./db.js";
import { NO_CREDENTIALS_MESSAGE, describeRoute, hasCredentials, makeClient } from "./genai.js";
import { type Bridge, LiveBridge, type ToClient } from "./liveBridge.js";
import { Chaukas, Session } from "./pipeline.js";
import { AliasIndex } from "./resolve.js";
import { sha256Hex } from "./readback.js";
import { validateTimeZone } from "./answers.js";
import { GeminiSecondListener, type SecondListener } from "./secondListen.js";
import { seed } from "./seed.js";
import { LatencyStats } from "./timing.js";
import { Knowledge, KnowledgeError, type KnowledgeProvider } from "./knowledge.js";
import { LocalKnowledgeProvider } from "./knowledgeLocal.js";
import { embeddingModel } from "./localEmbedding.js";
import { LocalPlant, checkLocalRequest } from "./localPlant.js";
import { handleKnowledge, type KnowledgeRequestContext } from "./knowledgeRoutes.js";
import { CloudIdentityService, checkCloudRequest, type CloudPrincipal } from "./cloudIdentity.js";
import { asStorage, readDataVersion, type Storage } from "./storage.js";
import { CONVERSATION_IDLE, CONVERSATION_LIFETIME, Conversations, conversationFingerprint, restore, snapshot,
  type ConversationLease, type ConversationScope } from "./conversation.js";
import type { OriginalStore } from "./originalStore.js";
import { MaintainXClient, MaintainXExecutor } from "./maintainx.js";
import { createCloudMaintainX, type CloudMaintainX } from "./cloudMaintainx.js";
import { parseLanguage } from "./language.js";
import { modelUsage } from "./modelUsage.js";
import { googleQueryAssistant, type QueryAssistant } from "./queryAssistance.js";
import { PlantWorkflow } from "./plantWorkflow.js";
import { PlantCmmsWrites } from "./plantCmmsWrites.js";
import { handlePlant } from "./plantRoutes.js";
import { hasPlantPermission, checkPlantDeployment, initialisePrototypeAliases, type ManagedIdentity } from "./plantMembership.js";
import { triggerAdmissionJob, admissionOptionsFromEnv } from "./plantAdmission.js";
import { PlantReview } from "./plantReview.js";
import type { ReviewHttp } from "./enterpriseReview.js";
import { createPublicLandingHandler } from "./publicLanding.js";

const CLIENT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "client");

export { NO_CREDENTIALS_MESSAGE, describeRoute, hasCredentials } from "./genai.js";

export type BridgeFactory = (cfg: Config, chaukas: Chaukas, session: Session, toClient: ToClient) => Bridge;

export interface AppOptions {
  cfg?: Config;
  bridgeFactory?: BridgeFactory;
  secondListener?: SecondListener | null | "auto";
  conn?: dbm.Db;
  knowledgeProvider?: KnowledgeProvider;
  queryAssistant?: QueryAssistant;
  localDemo?: boolean;
  localDemoLive?: boolean;
  admissionTrigger?: () => Promise<void>;
  enterpriseHttp?: ReviewHttp;
  /** Loopback live demo only: production prototype-alias sign-in over a disposable synthetic member store. */
  localAccounts?: CloudIdentityService;
  cloudRuntime?: {
    storage: Storage; index: AliasIndex; knowledge: Knowledge; identities: CloudIdentityService;
    maintainx?: CloudMaintainX;
    publicEntry?: http.RequestListener;
  };
}

export interface App {
  server: http.Server;
  chaukas: Chaukas;
  stats: LatencyStats;
  close(): Promise<void>;
}

export async function createCloudApp(opts: AppOptions & { storage?: Storage; originalStore?: OriginalStore } = {}): Promise<App> {
  const cfg = opts.cfg ?? configFromEnv();
  if (cfg.deploymentMode !== "cloud-run") throw new Error("createCloudApp requires cloud-run mode.");
  validateDeploymentConfig(cfg);
  const { verifyModelArtifact } = await import("./localEmbedding.js");
  await verifyModelArtifact("bge-m3", cfg.ragLocalModelDirectory, cfg.ragArtifactManifestSha256);
  const { connectPostgres, checkPostgresSchema } = await import("./postgres.js");
  const storage = opts.storage ?? await connectPostgres({
    instanceConnectionName: cfg.cloudSqlInstance, database: cfg.postgresDatabase, iamUser: cfg.postgresUser,
  });
  try {
    await checkPostgresSchema(storage);
    await checkPlantDeployment(storage, cfg);
    if (cfg.cloudAuthMode === "prototype") await initialisePrototypeAliases(storage, cfg);
    const identities = new CloudIdentityService(cfg, storage);
    const maintainx = cfg.cmmsProvider === "maintainx" ? await createCloudMaintainX(cfg, storage) : undefined;
    const index = await AliasIndex.fromStorage(storage);
    const { GcsOriginalStore } = await import("./originalStore.js");
    const knowledge = new Knowledge(storage, index, opts.knowledgeProvider ?? new LocalKnowledgeProvider(storage, {
      model: embeddingModel(cfg.ragLocalModel), directory: cfg.ragLocalModelDirectory,
    }), cfg.ragTimeoutMs, opts.originalStore ?? new GcsOriginalStore(cfg.originalBucket, cfg.originalPrefix), queryAssistant(cfg, opts));
    const publicEntry = cfg.cloudAuthMode === "prototype"
      ? await createPublicLandingHandler(cfg.canonicalOrigin, { prototypeAliases: true })
      : cfg.cloudAuthMode === "google"
        ? await createPublicLandingHandler(cfg.canonicalOrigin, { demoEnabled: true, plantSignIn: true }) : undefined;
    const app = createApp({ ...opts, cfg,
      cloudRuntime: { storage, index, knowledge, identities, maintainx, publicEntry } });
    const close = app.close;
    app.close = async () => { try { await close(); } finally { if (!opts.storage) await storage.close(); } };
    return app;
  } catch (error) {
    if (!opts.storage) await storage.close();
    throw error;
  }
}

const log = (...a: unknown[]) => console.log("[chaukas]", ...a);
function queryAssistant(cfg: Config, opts: AppOptions): QueryAssistant | undefined {
  if (!cfg.ragQueryAssistance) return undefined;
  if (opts.localDemo && !opts.localDemoLive) throw new Error("Offline demos cannot enable remote question assistance.");
  if (opts.queryAssistant) return opts.queryAssistant;
  if (!hasCredentials(cfg)) throw new Error("Question assistance requires explicitly configured Google credentials.");
  return googleQueryAssistant(makeClient({ ...cfg, vertexLocation: cfg.replyTranslationLocation }),
    cfg.replyTranslationModel, cfg.useVertex ? cfg.replyTranslationLocation : undefined);
}

const INPUT_REVERIFY_MS = 1000;
const INPUT_VERIFIED_MAX_AGE_MS = 5000;
const LOCAL_SIGNED_OUT = new Set(["/preview/workspace", "/preview.js", "/fonts/inter-latin.woff2", "/fonts/dm-sans-latin.woff2"]);
function guardCloudResponse(res: http.ServerResponse, identities: CloudIdentityService, principal: CloudPrincipal, draining: () => boolean): void {
  const writeHead = res.writeHead.bind(res), end = res.end.bind(res);
  let headers: Parameters<typeof res.writeHead> | undefined;
  let ended = false;
  res.writeHead = ((...args: Parameters<typeof res.writeHead>) => { headers = args; return res; }) as typeof res.writeHead;
  // Cloud handlers send bounded, complete responses. Streaming must not bypass the final policy fence.
  res.write = (() => { throw new Error("Cloud HTTP streaming is not supported."); }) as typeof res.write;
  res.flushHeaders = () => { throw new Error("Cloud HTTP headers require final authorisation."); };
  res.end = ((body?: string | Uint8Array) => {
    if (ended) return res;
    ended = true;
    const bytes = typeof body === "string" ? Buffer.byteLength(body) : body?.byteLength ?? 0;
    void identities.authorise(principal).then(() => {
      if (draining() || res.destroyed) { res.destroy(); return; }
      if (bytes > 10_000_000) {
        writeHead(503, { "content-type": "application/json", "cache-control": "no-store" });
        end(JSON.stringify({ code: "response_too_large" }));
        return;
      }
      if (headers) writeHead(...headers);
      end(body);
    }, () => {
      if (res.destroyed) return;
      res.removeHeader("set-cookie");
      writeHead(401, { "content-type": "application/json", "cache-control": "no-store" });
      end(JSON.stringify({ code: "authentication_required", message: "A fresh authorised session is required." }));
    }).catch(() => res.destroy());
    return res;
  }) as typeof res.end;
}

function defaultSecondListener(cfg: Config): SecondListener | null {
  if (!hasCredentials(cfg)) {
    log("No Gemini credentials found: the second listen is DISABLED (not mocked).");
    return null;
  }
  return new GeminiSecondListener(cfg);
}

const defaultBridgeFactory: BridgeFactory = (cfg, chaukas, session, toClient) => {
  if (!hasCredentials(cfg)) throw new Error(NO_CREDENTIALS_MESSAGE);
  return new LiveBridge(cfg, chaukas, session, toClient);
};

export function createApp(opts: AppOptions = {}): App {
  const cfg = opts.cfg ?? configFromEnv();
  const cloud = cfg.deploymentMode === "cloud-run";
  validateDeploymentConfig(cfg);
  if (cloud && !opts.cloudRuntime) throw new Error("Cloud Run must use the awaited createCloudApp bootstrap.");
  if (cloud && cfg.cloudAuthMode !== "iap" && !opts.cloudRuntime?.publicEntry) throw new Error("Web sign-in requires the public entry handler.");
  if (cloud && cfg.cmmsProvider === "maintainx" && !opts.cloudRuntime?.maintainx) throw new Error("Cloud MaintainX bootstrap is required; local fallback is forbidden.");
  if (!cloud && opts.cloudRuntime) throw new Error("Cloud runtime cannot be used in local mode.");
  if (opts.localAccounts && (cloud || !opts.localDemo || !opts.localDemoLive)) throw new Error("Local sample sign-in is limited to the loopback live demo.");
  const protectedEnvironment = cfg.environment !== "development";
  if (protectedEnvironment && opts.localDemo) throw new Error("Synthetic fixtures are restricted to development test servers.");
  if (!cloud && cfg.environment === "production") throw new Error("This account-free application is local-only; remote production hosting requires deployment access controls.");
  if (protectedEnvironment && !cfg.ragEnabled) throw new Error("Local MVP document uploads require RAG_ENABLED=true.");
  if (!cloud && protectedEnvironment && cfg.dbPath === ":memory:") throw new Error("Preproduction requires a persistent plant database.");
  if (cfg.cmmsProvider === "maintainx" && (cfg.dbPath === ":memory:" || opts.localDemo)) {
    throw new Error("MaintainX requires a dedicated persistent database, not a synthetic fixture server.");
  }
  const assistance = cloud ? undefined : queryAssistant(cfg, opts);
  const localConn = cloud ? undefined : opts.conn ?? dbm.connect(cfg.dbPath);
  const conn = opts.cloudRuntime?.storage ?? localConn!;
  if (!protectedEnvironment && cfg.cmmsProvider === "local") seed(localConn!);
  const executor = cloud ? opts.cloudRuntime?.maintainx?.executor(async () => { throw new Error("An authenticated connection is required."); })
    : cfg.cmmsProvider === "maintainx" ? new MaintainXExecutor(localConn!,
    new MaintainXClient({ apiKey: process.env.MAINTAINX_API_KEY ?? "", organizationId: cfg.maintainxOrganizationId,
      readOnly: cfg.maintainxReadOnly }),
    cfg.maintainxOrganizationId, cfg.maintainxLocationId, cfg.maintainxWritesEnabled) : undefined;
  const index = opts.cloudRuntime?.index ?? AliasIndex.fromDb(localConn!);
  const sl = opts.secondListener === undefined || opts.secondListener === "auto" ? defaultSecondListener(cfg) : opts.secondListener;
  const stats = new LatencyStats();
  const knowledge = opts.cloudRuntime?.knowledge ?? (cfg.ragEnabled ? new Knowledge(localConn!, index, opts.knowledgeProvider ?? new LocalKnowledgeProvider(localConn!, {
    model: embeddingModel(cfg.ragLocalModel), directory: cfg.ragLocalModelDirectory,
  }), cfg.ragTimeoutMs, undefined, assistance) : undefined);
  const plant = cloud ? undefined : new LocalPlant(localConn!, cfg.plantTenant, cfg.plantSite);
  const chaukas = new Chaukas(cfg, conn, index, sl, stats, knowledge, executor);
  const bridgeFactory = opts.bridgeFactory ?? defaultBridgeFactory;
  if (opts.localDemoLive && (!opts.localDemo || !cfg.ragTransferApproved || !hasCredentials(cfg))) {
    throw new Error("A live local demo requires explicit excerpt sharing and configured Gemini access.");
  }
  if (opts.localDemo && (cfg.dbPath !== ":memory:" && !(opts.localDemoLive && cfg.dbPath === ".cache/rag-live-demo.db"))) {
    throw new Error("The local fixture server requires isolated storage.");
  }

  const json = (res: http.ServerResponse, body: unknown) => {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  };
  let draining = false;
  const invalidateSessions = new Set<() => void>();
  const localAccounts = cloud ? undefined : opts.localAccounts;
  const identities = opts.cloudRuntime?.identities ?? localAccounts;
  // Cloud and the loopback sign-in demo both act for an authenticated plant principal instead of the local operator.
  const signedIn = cloud || !!localAccounts;
  const conversations = new Conversations(asStorage(conn));
  const conversationConnections = new Map<string, () => void>();
  const conversationWrites = new Set<Promise<void>>();
  const conversationCleanup = setInterval(() => {
    void conversations.prune().catch(() => log("expired conversation cleanup failed"));
  }, 60_000);
  conversationCleanup.unref();
  const conversationScope = async (principal?: CloudPrincipal): Promise<ConversationScope> => {
    const identity = signedIn ? await identities!.authorise(principal!, "voice") : plant!.identity();
    return { session: principal?.appSession ?? "local", subject: identity.subject, tenant: identity.tenant, site: identity.site,
      fingerprint: conversationFingerprint(identity, await readDataVersion(asStorage(conn)), cfg.cmmsProvider),
      expires: signedIn ? await identities!.sessions.require(principal!.appSession!, identity.subject) : Date.now() + CONVERSATION_LIFETIME };
  };
  const memberships = identities?.memberships;
  const workflow = memberships ? new PlantWorkflow(memberships.db, memberships, cfg, { localWorkOrders: cfg.cmmsProvider === "local" }) : undefined;
  const enterpriseReview = memberships && workflow && knowledge ? new PlantReview(cfg, memberships, workflow, knowledge, opts.enterpriseHttp) : undefined;
  const principals = new WeakMap<http.IncomingMessage, CloudPrincipal>();
  const scopedIndices = new WeakMap<http.IncomingMessage, AliasIndex>();
  const processors = new Set<Chaukas>([chaukas]);
  const browserSessions = new Map<string, Set<() => void>>();
  const server = http.createServer((req, res) => { void serve(req, res).catch(error => {
    if (res.headersSent) { res.destroy(); return; }
    const status = error && typeof error === "object" && "httpStatus" in error ? Number(error.httpStatus) : 500;
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" })
      .end(JSON.stringify({ code: status === 401 ? "authentication_required" : "access_denied",
        message: status === 500 ? "Request could not be completed." : "Access denied." }));
  }); });
  async function serve(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (draining && !["GET", "HEAD"].includes(req.method ?? "")) {
      res.writeHead(503, { "connection": "close", "cache-control": "no-store" }).end(); return;
    }
    try {
      if (cloud) {
        checkCloudRequest(req, cfg);
        const entry = opts.cloudRuntime!.publicEntry;
        if (cfg.cloudAuthMode === "prototype" && entry) {
          if (url.pathname === "/auth/prototype") {
            if (req.method !== "POST") { res.writeHead(405, { allow: "POST" }).end(); return; }
            const body = await readJson(req);
            if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 1 || !("alias" in body)) {
              throw new KnowledgeError("invalid_request", "Choose only a sample alias.", 400);
            }
            const signedIn = await identities!.signInWithAlias(body.alias);
            await identities!.authorise(signedIn);
            res.setHeader("set-cookie", await identities!.sessions.create(req, signedIn.identity.subject, signedIn.expiresAt));
            guardCloudResponse(res, identities!, signedIn, () => draining);
            json(res, { status: "signed_in" });
            return;
          }
          if (url.pathname === "/preview.js" || url.pathname.startsWith("/fonts/")) { entry(req, res); return; }
        }
        if (cfg.cloudAuthMode === "google" && entry) {
          if (url.pathname === "/auth/plant") {
            if (req.method !== "GET") { res.writeHead(405, { allow: "GET" }).end(); return; }
            const page = identities!.googleSignIn!.page(await identities!.sessions.createLoginChallenge());
            res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store",
              "content-security-policy": page.policy, "set-cookie": page.cookie, "referrer-policy": "no-referrer",
              "x-content-type-options": "nosniff", "permissions-policy": "microphone=(), camera=(), geolocation=()" }).end(page.html);
            return;
          }
          if (url.pathname === "/auth/google") {
            if (req.method !== "POST") { res.writeHead(405, { allow: "POST" }).end(); return; }
            let body = "", size = 0;
            for await (const chunk of req) {
              size += Buffer.byteLength(chunk);
              if (size > 20_000) throw new KnowledgeError("invalid_request", "Sign-in request is too large.", 413);
              body += String(chunk);
            }
            let value: unknown;
            try { value = JSON.parse(body); } catch { throw new KnowledgeError("invalid_request", "Expected a sign-in credential.", 400); }
            if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 1 || !("credential" in value)) {
              throw new KnowledgeError("invalid_request", "Expected only a sign-in credential.", 400);
            }
            const signedIn = await identities!.signInWithGoogle(req, value.credential);
            await identities!.authorise(signedIn);
            res.setHeader("set-cookie", [
              await identities!.sessions.create(req, signedIn.identity.subject, signedIn.expiresAt),
              identities!.googleSignIn!.clearChallenge(),
            ]);
            json(res, { status: "signed_in" });
            return;
          }
          if (["/preview.js", "/interface.js", "/preview/workspace", "/fonts/inter-latin.woff2", "/fonts/dm-sans-latin.woff2"].includes(url.pathname)
            || url.pathname === "/" && (url.searchParams.has("preview") || url.searchParams.has("home"))) {
            entry(req, res); return;
          }
        }
        let principal: CloudPrincipal;
        try { principal = await identities!.authenticate(req); }
        catch (error) {
          if (entry && cfg.cloudAuthMode !== "iap" && url.pathname === "/"
            && ["GET", "HEAD"].includes(req.method ?? "") && error instanceof KnowledgeError
            && error.code === "app_session_required") { entry(req, res); return; }
          throw error;
        }
        await identities!.authorise(principal);
        if (url.pathname === "/auth/login" || url.pathname === "/auth/logout") {
          if (cfg.cloudAuthMode !== "iap" && url.pathname === "/auth/login") {
            throw new KnowledgeError("authentication_required", cfg.cloudAuthMode === "prototype" ? "Choose a sample alias." : "Use a fresh Google sign-in.", 401);
          }
          guardCloudResponse(res, identities!, principal, () => draining);
          if (req.method !== "POST") { res.writeHead(405, { allow: "POST" }).end(); return; }
          req.resume();
          if (url.pathname === "/auth/login") {
            res.setHeader("set-cookie", await identities!.sessions.create(req, principal.identity.subject));
          } else {
            const hash = await identities!.sessions.revoke(req, principal.identity.subject);
            if (hash) for (const close of browserSessions.get(hash) ?? []) close();
            if (hash) await conversations.revoke(hash, principal.identity.subject);
            res.setHeader("set-cookie", identities!.sessions.clearCookie());
          }
          json(res, { status: url.pathname === "/auth/login" ? "signed_in" : "signed_out" });
          return;
        }
        try { await identities!.attachSession(req, principal); }
        catch (error) {
          if (url.pathname !== "/" || !["GET", "HEAD"].includes(req.method ?? "")
            || !(error instanceof KnowledgeError) || error.code !== "app_session_required") throw error;
          delete principal.appSession;
          guardCloudResponse(res, identities!, principal, () => draining);
          const html = await readFile(path.join(CLIENT_DIR, "signed-out.html"));
          res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(html);
          return;
        }
        principals.set(req, principal);
        guardCloudResponse(res, identities!, principal, () => draining);
      } else {
        checkLocalRequest(req);
        if (localAccounts && url.pathname === "/auth/prototype") {
          if (req.method !== "POST") { res.writeHead(405, { allow: "POST" }).end(); return; }
          const body = await readJson(req);
          if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 1 || !("alias" in body)) {
            throw new KnowledgeError("invalid_request", "Choose only a sample alias.", 400);
          }
          const account = await localAccounts.signInWithAlias(body.alias);
          await localAccounts.authorise(account);
          res.setHeader("set-cookie", await localAccounts.sessions.create(req, account.identity.subject, account.expiresAt));
          json(res, { status: "signed_in" });
          return;
        }
        if (localAccounts && !LOCAL_SIGNED_OUT.has(url.pathname)) {
          let account: CloudPrincipal;
          try {
            account = await localAccounts.authenticate(req);
            await localAccounts.attachSession(req, account);
            await localAccounts.authorise(account);
          } catch (error) {
            if (url.pathname === "/" && ["GET", "HEAD"].includes(req.method ?? "")) {
              res.writeHead(302, { location: "/preview/workspace", "cache-control": "no-store" }).end(); return;
            }
            throw error;
          }
          if (url.pathname === "/auth/logout") {
            if (req.method !== "POST") { res.writeHead(405, { allow: "POST" }).end(); return; }
            req.resume();
            const hash = await localAccounts.sessions.revoke(req, account.identity.subject);
            if (hash) for (const close of browserSessions.get(hash) ?? []) close();
            if (hash) await conversations.revoke(hash, account.identity.subject);
            res.setHeader("set-cookie", localAccounts.sessions.clearCookie());
            json(res, { status: "signed_out" });
            return;
          }
          principals.set(req, account);
          guardCloudResponse(res, localAccounts, account, () => draining);
        }
      }
    }
    catch (error) {
      log("local request rejected:", error instanceof Error ? error.message : String(error));
      if (localAccounts) {
        const known = error instanceof KnowledgeError;
        res.writeHead(known ? error.httpStatus : 401, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify({
          code: known ? error.code : "authentication_required", message: known ? error.message : "Choose a sample alias to sign in." }));
        return;
      }
      res.writeHead(cloud ? (error && typeof error === "object" && "httpStatus" in error ? Number(error.httpStatus) : 401) : 403,
        { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify({
        code: cloud ? cfg.cloudAuthMode === "prototype" && error instanceof KnowledgeError ? error.code : "authentication_required" : "local_access_denied", message: cloud
          ? cfg.cloudAuthMode === "prototype" ? error instanceof KnowledgeError ? error.message : "Choose a sample alias to sign in."
            : cfg.cloudAuthMode === "google" ? "Authorized plant sign-in required." : "Authorised IAP access required."
          : error instanceof Error ? error.message : "Local access denied.",
      }));
      return;
    }
    if (opts.localDemo && (!/^127\.0\.0\.1(?::\d+)?$/.test(req.headers.host ?? "")
      || !["127.0.0.1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? ""))) {
      res.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({ error: "Local demo host is not authorised." }));
      return;
    }
    const principal = principals.get(req);
    const requestPlant: KnowledgeRequestContext = signedIn ? {
      cloud: true,
      plantDemo: !!memberships,
      authorise: memberships ? async capability => memberships.require(await identities!.authorise(principal!), capability) : undefined,
      identity: () => {
        if (draining) throw new Error("Server is draining.");
        return identities!.authorise(principal!);
      },
      context: async () => {
        const { tenant, site, groups, assets } = await identities!.authorise(principal!);
        return { tenant, site, groups, assets };
      },
    } : plant!;
    if (url.pathname === "/config" && req.method === "GET") {
      json(res, { mode: cloud ? "cloud-run" : "local", role: principal?.identity.role ?? "engineer", syntheticDemo: !!opts.localDemo,
        ...localAccounts ? { accountWorkspace: true, plantRole: (principal!.identity as ManagedIdentity).plantRole } : {},
        prototypePlatform: cfg.cloudAuthMode === "prototype",
        plantDemoEnabled: !!memberships,
        capabilities: principal?.capabilities, onboardingEnabled: !signedIn,
        onboardingRestriction: signedIn ? "operator_bootstrap_and_admission_required" : null,
        equipmentRegistrationEnabled: !signedIn || !!memberships && hasPlantPermission(principal!.identity, "documents:upload"),
        plantCmmsWritesEnabled: !!memberships && cfg.maintainxWritesEnabled && !!opts.cloudRuntime?.maintainx?.writer
          && hasPlantPermission(principal!.identity, "cmms:write"),
        uploadsEnabled: !signedIn || !!memberships && hasPlantPermission(principal!.identity, "documents:upload"),
        decisionsEnabled: !signedIn || !!memberships && hasPlantPermission(principal!.identity, "documents:approve"),
        plant: await requestPlant.context(), documentsEnabled: !!knowledge,
        cmms: cfg.cmmsProvider, cmmsWritesEnabled: !signedIn && (cfg.cmmsProvider === "local" || cfg.maintainxWritesEnabled),
        voiceEnabled: hasCredentials(cfg) && (!signedIn || principal!.capabilities.includes("voice")) && (!opts.localDemo || !!opts.localDemoLive),
        geminiAnswers: !!knowledge && cfg.ragTransferApproved && hasCredentials(cfg)
          && (!opts.localDemo || !!opts.localDemoLive),
        weatherLocationEnabled: (!memberships || cfg.plantWeatherEnabled) && hasCredentials(cfg) && (!opts.localDemo || !!opts.localDemoLive),
        generalAnswersEnabled: hasCredentials(cfg) && (!opts.localDemo || !!opts.localDemoLive),
        webAnswersEnabled: cfg.webAnswersEnabled && hasCredentials(cfg) && (!opts.localDemo || !!opts.localDemoLive),
        documentVoiceSharingApproved: cfg.ragTransferApproved,
        questionAssistanceEnabled: cfg.ragQueryAssistance,
        voice: cfg.voice, voiceStyle: cfg.voiceStyle, voiceChoices: VOICE_CHOICES,
        turnDetection: { startSensitivity: cfg.vadStartSensitivity, endSensitivity: cfg.vadEndSensitivity,
          silenceMs: cfg.vadSilenceMs, prefixMs: cfg.vadPrefixMs },
        liveCustomVocabularyEnabled: cfg.liveVocabularyEnabled, audioReplyEvidenceRequired: true,
        audioEvaluationEnabled: !!opts.localDemo && !signedIn && cfg.environment === "development" && cfg.voicePlanDiagnosticsEnabled,
        denoisingCandidateEnabled: cfg.denoisingCandidateEnabled,
        automaticProgressInterruption: cfg.automaticProgressInterruptionEnabled,
        audioCapture: { sampleRate: 48000, frameSamples: 480, pairedRate: 16000,
          automaticInterruptionRequiresEchoCancellation: true, physicalDeviceQualified: false },
        conversationContinuityEnabled: true, conversationIdleMs: CONVERSATION_IDLE, conversationLifetimeMs: CONVERSATION_LIFETIME });
      return;
    }
    const endConversation = url.pathname.match(/^\/api\/v1\/conversations\/([a-f0-9]{48})\/end$/);
    if (endConversation) {
      if (req.method !== "POST") { res.writeHead(405, { allow: "POST" }).end(); return; }
      req.resume();
      try {
        await conversations.end(endConversation[1], await conversationScope(principal));
        conversationConnections.get(endConversation[1])?.();
        json(res, { status: "ended" });
      } catch (error) {
        const status = error instanceof KnowledgeError ? error.httpStatus : 503;
        if (status === 503) log("conversation end failed");
        res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify({
          code: error instanceof KnowledgeError ? error.code : "conversation_save_failed",
          message: error instanceof KnowledgeError ? error.message : "Conversation could not be ended. Retry; no new conversation was started.",
        }));
      }
      return;
    }
    if (memberships && workflow && url.pathname.startsWith("/api/v1/plant/")) {
      await handlePlant(req, res, url, {
        members: memberships, workflow, identity: () => identities!.authorise(principal!),
        review: enterpriseReview,
        writes: cfg.maintainxWritesEnabled && opts.cloudRuntime?.maintainx?.writer
          ? new PlantCmmsWrites(cfg, opts.cloudRuntime!.storage, memberships,
            current => opts.cloudRuntime!.maintainx!.writer!(current)) : undefined,
        executor: localAccounts ? chaukas.executor : opts.cloudRuntime!.maintainx!.executor(() => identities!.authorise(principal!)),
        triggerAdmission: localAccounts ? async () => {
          throw new KnowledgeError("admission_unavailable", "Google/IAP admission is not available in the local demo.", 503);
        } : opts.admissionTrigger ?? (async () => {
          const result = await triggerAdmissionJob(admissionOptionsFromEnv());
          if (!result.ok) throw new KnowledgeError(result.code, "The Google/IAP admission job could not be started.", 503);
        }),
      });
      return;
    }
    if (knowledge && url.pathname.startsWith("/api/v1/knowledge/")) {
      await handleKnowledge(req, res, url, requestPlant, knowledge);
      return;
    }
    // The Admin API owns everything under /api/v1, including its own HTTP methods (it needs POST).
    if (signedIn && (url.pathname === "/stats" || url.pathname.startsWith("/audit/") || url.pathname.startsWith("/api/v1/"))) {
      await identities!.authorise(principal!, url.pathname.startsWith("/api/v1/") ? "admin" : "diagnostics");
      if (url.pathname.startsWith("/audit/")) {
        res.writeHead(403).end(); return;
      }
    }
    if (handleAdmin(req, res, url, { conn: localConn!, cloud })) return;
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { allow: "GET" }).end();
      return;
    }
    if (url.pathname === "/") {
      let html: Buffer | string = await readFile(path.join(CLIENT_DIR, "index.html"));
      if (cloud) await identities!.authorise(principal!);
      // Preview scripts intercept microphone and network controls, so load them only for an explicit preview.
      else if (!localAccounts && (url.searchParams.has("preview") || url.searchParams.has("home")))
        html = html.toString().replace('<script src="/interface.js"></script>', '<script src="/preview.js"></script>\n<script src="/interface.js"></script>');
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(html);
      return;
    }
    if (!cloud && url.pathname === "/preview.js") {
      const script = await readFile(path.join(CLIENT_DIR, "preview.js"));
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" }).end(script);
      return;
    }
    if (!cloud && url.pathname === "/preview/workspace") {
      let html = (await readFile(path.join(CLIENT_DIR, "signed-out.html"))).toString()
        .replace("</body>", '<script src="/preview.js"></script>\n</body>');
      // Signed sample aliases open the real workspace; the browser-only sample walkthrough stays off.
      if (localAccounts) html = html.replace(/<html\b/, '<html data-prototype-platform="true" data-prototype-voice="true"');
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(html);
      return;
    }
    if (url.pathname === "/interface.js") {
      const script = await readFile(path.join(CLIENT_DIR, "interface.js"));
      if (cloud) await identities!.authorise(principal!);
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" }).end(script);
      return;
    }
    if (url.pathname === "/fonts/dm-sans-latin.woff2" || url.pathname === "/fonts/inter-latin.woff2") {
      const font = await readFile(path.join(CLIENT_DIR, url.pathname.slice(1)));
      if (cloud) await identities!.authorise(principal!);
      res.writeHead(200, { "content-type": "font/woff2", "cache-control": "no-store" }).end(font);
      return;
    }
    if (url.pathname === "/audio/progress-speech.js" || url.pathname === "/audio/playback-queue.js" || url.pathname === "/audio/voice-start-buffer.js") {
      const data = await readFile(path.join(CLIENT_DIR, url.pathname.slice("/audio/".length)));
      if (cloud) await identities!.authorise(principal!);
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" }).end(data);
      return;
    }
    if ((cfg.denoisingCandidateEnabled || cfg.automaticProgressInterruptionEnabled)
      && ["/audio/rnnoise-worklet.js", "/audio/rnnoise-sync.js", "/audio/rnnoise-license"].includes(url.pathname)) {
      const file = url.pathname === "/audio/rnnoise-worklet.js" ? path.join(CLIENT_DIR, "rnnoise-worklet.js")
        : path.join(CLIENT_DIR, "../node_modules/@jitsi/rnnoise-wasm",
          url.pathname === "/audio/rnnoise-license" ? "LICENSE" : "dist/rnnoise-sync.js");
      const data = await readFile(file);
      if (cloud) await identities!.authorise(principal!);
      res.writeHead(200, {
        "content-type": url.pathname.endsWith("license") ? "text/plain; charset=utf-8" : "text/javascript; charset=utf-8",
        "cache-control": "no-store",
      }).end(data);
      return;
    }
    if (url.pathname === "/stats") {
      json(res, {
        stages: stats.report(),
        model_usage: modelUsage.report(),
        config: {
          live_model: cfg.liveModel, auth: describeRoute(cfg), second_listen: cfg.secondListenEnabled && sl !== null,
          second_listen_model: cfg.secondListenModel,
          second_listen_location: cfg.useVertex ? cfg.secondListenLocation : null,
          second_listen_timeout_s: cfg.secondListenTimeoutS,
          speculative: chaukas.speculativeOk(), vad_silence_ms: cfg.vadSilenceMs,
        },
      });
      return;
    }
    const audit = url.pathname.match(/^\/audit\/([^/]+)$/);
    if (audit) {
      json(res, await chaukas.audit.forTurn(decodeURIComponent(audit[1])));
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" }).end("Not found");
  }
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64_000 });
  server.on("upgrade", (req, socket, head) => {
    void (async () => {
      if (draining || new URL(req.url ?? "/", "http://localhost").pathname !== "/ws") throw new Error("Unavailable.");
      if (cloud) {
        checkCloudRequest(req, cfg, true);
        const principal = await identities!.authenticate(req);
        await identities!.attachSession(req, principal);
        await identities!.authorise(principal, "voice");
        principals.set(req, principal);
        const index = await AliasIndex.fromStorage(opts.cloudRuntime!.storage);
        index.setScope(principal.identity.assets, principal.identity.parts ?? []);
        scopedIndices.set(req, index);
        await identities!.authorise(principal, "voice");
      } else if (localAccounts) {
        const principal = await localAccounts.authenticate(req);
        await localAccounts.attachSession(req, principal);
        await localAccounts.authorise(principal, "voice");
        principals.set(req, principal);
        const index = AliasIndex.fromDb(localConn!);
        index.setScope(principal.identity.assets, principal.identity.parts ?? []);
        scopedIndices.set(req, index);
      }
      if (draining || socket.destroyed) throw new Error("Unavailable.");
      wss.handleUpgrade(req, socket, head, ws => wss.emit("connection", ws, req));
    })().catch(() => { socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"); });
  });

  wss.on("connection", (ws, req) => {
    const principal = principals.get(req);
    const current = () => identities!.authorise(principal!, "voice");
    const cloudExecutor = cloud ? opts.cloudRuntime!.maintainx?.executor(current) ?? executor : localAccounts ? chaukas.executor : undefined;
    const connectionChaukas = signedIn
      ? new Chaukas(cfg, conn, scopedIndices.get(req)!, sl, stats, knowledge,
        workflow && cloudExecutor ? workflow.executor(cloudExecutor, current,
          cfg.maintainxWritesEnabled ? opts.cloudRuntime?.maintainx?.writer?.(current) : undefined) : cloudExecutor)
      : chaukas;
    processors.add(connectionChaukas);
    if (signedIn) ws.once("close", () => {
      void Promise.resolve().then(() => connectionChaukas.flushAudit())
        .then(() => processors.delete(connectionChaukas), () => {});
    });
    try { if (!cloud) checkLocalRequest(req); }
    catch (error) {
      ws.send(JSON.stringify({ type: "access_denied", message: error instanceof Error ? error.message : "Local access denied." }));
      ws.close();
      return;
    }
    if (opts.localDemo && !opts.localDemoLive) {
      ws.send(JSON.stringify({ type: "error", message: "Voice is unavailable in this workspace. Use the document query panel." }));
      ws.close();
      return;
    }
    const params = new URL(req.url ?? "/ws", "http://localhost").searchParams;
    const session = new Session({ user: principal?.identity.user ?? "Local operator" });
    session.identity = signedIn ? principal!.identity : plant!.identity();
    let active = true;
    let bridge: Bridge;
    let bridgeClosed = false;
    let lease: ConversationLease | undefined, scope: ConversationScope | undefined;
    // The upgrade handler authorised this principal immediately before the connection opened.
    let inputVerifiedAt = Date.now();
    let saveChain = Promise.resolve();
    const checkpoint = (paused = false): Promise<void> => {
      if (!lease || !scope) return Promise.resolve();
      let memory: ReturnType<typeof snapshot>;
      // A state that fails validation must not escape as a synchronous throw (from a socket close it kills the server).
      try { memory = snapshot(session); } catch (error) { return Promise.reject(error); }
      const currentLease = lease, currentScope = scope;
      session.conversationDraft = memory.draft;
      const write = saveChain = saveChain.then(() => conversations.save(currentLease, currentScope, memory, paused));
      conversationWrites.add(write);
      void write.then(() => conversationWrites.delete(write), () => conversationWrites.delete(write));
      return write;
    };
    const closeBridge = () => {
      if (!bridge || bridgeClosed) return;
      bridgeClosed = true;
      bridge.close();
    };
    const outputQueue: { data: Buffer | string; bytes: number; closeAfterSend: boolean; lifecycle: boolean }[] = [];
    const inputQueue: { data: import("ws").RawData; binary: boolean; bytes: number }[] = [];
    let outputBytes = 0, outputPumping = false;
    let inputBytes = 0, inputPumping = false;
    let voiceChangeDeadline: ReturnType<typeof setTimeout> | undefined;
    type CloseCause = "session_authorisation_failed" | "output_authorisation_failed" | "output_backpressure"
      | "output_send_failed" | "voice_change_ack_failed" | "voice_change_ack_timeout" | "output_queue_limit"
      | "principal_expired" | "signed_out" | "session_poll_failed" | "server_draining" | "inactive_input"
      | "input_authorisation_failed" | "input_dispatch_failed" | "input_queue_limit";
    const endSession = (reason: string, cause: CloseCause) => {
      if (!active) return;
      if (lease && !bridgeClosed) void checkpoint(true).catch(error => {
        log("closing conversation checkpoint failed:", error instanceof KnowledgeError ? error.code : "conversation_save_failed");
      });
      active = false;
      if (cloud) console.warn("[chaukas] voice session closed", { cause });
      clearTimeout(voiceChangeDeadline);
      outputQueue.length = 0;
      outputBytes = 0;
      inputQueue.length = 0;
      inputBytes = 0;
      if (signedIn && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "authentication_required", message: reason }));
      connectionChaukas.resetSession(session, reason);
      closeBridge();
      ws.close(signedIn ? 4401 : 1001, reason.slice(0, 100));
    };
    session.authorise = async () => {
      if (!active || draining) throw new Error("Session is no longer active.");
      try {
        const identity = signedIn ? await identities!.authorise(principal!, "voice") : plant!.identity();
        if (lease && scope) await conversations.current(lease, scope);
        return identity;
      }
      catch (error) { endSession("Session policy changed. Start a fresh authorised session.", "session_authorisation_failed"); throw error; }
    };
    if (workflow && memberships) {
      session.authoriseInternalRequest = async () => { await memberships.require(await session.authorise!(), "requests:create"); };
      session.helpCapabilities = async () => {
        const actor = await memberships.require(await session.authorise!());
        let cmmsWrites = false;
        if (hasPlantPermission(actor, "cmms:write") && cfg.maintainxWritesEnabled && opts.cloudRuntime?.maintainx?.writer) {
          const writes = new PlantCmmsWrites(cfg, opts.cloudRuntime!.storage, memberships,
            current => opts.cloudRuntime!.maintainx!.writer!(current));
          try { cmmsWrites = (await writes.status(async () => session.authorise!())).operations.length > 0; }
          catch (error) {
            if (!(error instanceof KnowledgeError) || error.code !== "cmms_write_forbidden") throw error;
          }
        }
        await session.authorise!();
        return { requests: hasPlantPermission(actor, "requests:create"), cmmsWrites };
      };
      session.requestUpdates = async includeSent => workflow.pendingNotices(await session.authorise!(), includeSent);
      session.requestList = async (status, filter) => workflow.readRequests(await session.authorise!(), status, filter);
      session.markRequestUpdates = async ids => workflow.markNoticesSent(await session.authorise!(), ids);
    }
    const pumpOutput = async () => {
      if (outputPumping) return;
      outputPumping = true;
      let failureCause: CloseCause = "output_authorisation_failed";
      try {
        while (active && !draining && outputQueue.length) {
          const frame = outputQueue[0];
          failureCause = "output_authorisation_failed";
          await identities!.authorise(principal!, "voice");
          if (lease && scope && !frame.lifecycle) await conversations.current(lease, scope);
          if (!active || draining || Date.now() >= principal!.expiresAt || ws.readyState !== WebSocket.OPEN) return;
          failureCause = "output_backpressure";
          if (ws.bufferedAmount + frame.bytes > 512_000) throw new Error("Output backpressure limit.");
          failureCause = "output_send_failed";
          await new Promise<void>((resolve, reject) => {
            ws.send(frame.data, error => error ? reject(error) : resolve());
          });
          if (!active) return;
          outputQueue.shift();
          outputBytes -= frame.bytes;
          if (frame.closeAfterSend) {
            clearTimeout(voiceChangeDeadline);
            ws.close();
            return;
          }
        }
      } catch {
        endSession("Authorisation ended or output could not be delivered. Start a fresh session.", failureCause);
      } finally { outputPumping = false; }
    };
    const errorRecoveryTurns = new Set<string>();
    const toClient = (kind: "audio" | "event", payload: Buffer | Record<string, unknown>, closeAfterSend = false) => {
      if (!active || draining || (signedIn && Date.now() >= principal!.expiresAt) || ws.readyState !== WebSocket.OPEN) return;
      if (bridgeClosed && (kind === "audio" || !["conversation_paused", "conversation_error", "conversation_replaced",
        "voice_change_ready", "receipt", "submission_state"].includes(String((payload as Record<string, unknown>).type)))) return;
      if (!Buffer.isBuffer(payload) && payload.type === "error_recovery" && typeof payload.turn_id === "string") {
        errorRecoveryTurns.add(payload.turn_id);
        while (errorRecoveryTurns.size > 8) errorRecoveryTurns.delete(errorRecoveryTurns.values().next().value!);
      }
      if (!signedIn) {
        ws.send(kind === "audio" ? (payload as Buffer) : JSON.stringify(payload), closeAfterSend ? error => {
          if (error) { endSession("Voice change acknowledgement could not be delivered.", "voice_change_ack_failed"); return; }
          clearTimeout(voiceChangeDeadline);
          ws.close();
        } : undefined);
        return;
      }
      const data = kind === "audio" ? Buffer.from(payload as Buffer) : JSON.stringify(payload);
      const bytes = Buffer.byteLength(data);
      if (outputQueue.length >= 128 || outputBytes + ws.bufferedAmount + bytes > 512_000) {
        endSession("Voice output exceeded the bounded queue. Start a fresh session.", "output_queue_limit");
        return;
      }
      outputQueue.push({ data, bytes, closeAfterSend,
        lifecycle: kind === "event" && ["conversation_replaced", "conversation_error"].includes(String((payload as Record<string, unknown>).type)) });
      outputBytes += bytes;
      void pumpOutput();
    };
    const pauseConnection = async () => {
      if (!lease || !scope) throw new Error("This connection has no resumable conversation.");
      await session.authorise!();
      if (session.executing) {
        toClient("event", { type: "conversation_pause_pending", message: "Microphone paused. Waiting for the existing submission receipt; it will not be replayed." });
        return;
      }
      const saved = checkpoint(true);
      closeBridge();
      await saved;
      toClient("event", { type: "conversation_paused", id: lease.id, expires_at: lease.expires }, true);
    };
    const conversationError = (error: unknown) => {
      log("conversation lifecycle failed:", error instanceof KnowledgeError ? error.code : "conversation_save_failed");
      closeBridge();
      toClient("event", { type: "conversation_error",
        code: error instanceof KnowledgeError ? error.code : "conversation_save_failed",
        message: error instanceof KnowledgeError ? error.message
          : "Conversation could not be saved or restored. Voice is paused; the last completed saved turn may still be available." });
      ws.close(4410, "Conversation requires attention");
    };
    session.onSubmission = inFlight => toClient("event", { type: "submission_state", in_flight: inFlight });
    let voiceCfg: Config;
    try { session.timeZone = validateTimeZone(params.get("time_zone") ?? "UTC"); }
    catch (error) {
      toClient("event", { type: "error", message: error instanceof Error ? error.message : String(error) });
      ws.close();
      return;
    }
    try {
      if (params.has("audition") && params.get("audition") !== "1") throw new Error("Invalid audition setting.");
      voiceCfg = { ...cfg, voice: validateVoice(params.get("voice") ?? cfg.voice),
        voiceStyle: validateVoiceStyle(params.get("voice_style") ?? cfg.voiceStyle), voiceAudition: params.get("audition") === "1" };
    } catch (error) {
      toClient("event", { type: "error", message: error instanceof Error ? error.message : "Invalid voice setting." });
      ws.close();
      return;
    }

    const replaceConnection = () => {
      closeBridge();
      toClient("event", { type: "conversation_replaced", message: "This conversation was resumed elsewhere or ended. The microphone is paused here." });
      ws.close(4409, "Conversation replaced");
    };
    const startBridge = async () => {
      if (params.has("conversation") && !voiceCfg.voiceAudition) {
        scope = await conversationScope(principal);
        lease = await conversations.attach(params.get("conversation")!, scope);
        inputVerifiedAt = Date.now();
        if (!active) return;
        await conversations.reconcile(lease, scope, async key => {
          const db = asStorage(conn);
          if (!cloud) {
            const row = await db.get<{ id: number; kind: "approval" | "work_order" | "part_request" }>({
              sqlite: `SELECT id,'approval' AS kind FROM approvals WHERE idem_key=?
                UNION ALL SELECT id,'work_order' AS kind FROM work_orders WHERE idem_key=?
                UNION ALL SELECT id,'part_request' AS kind FROM part_requests WHERE idem_key=? LIMIT 1`,
              postgres: "",
            }, [key, key, key]);
            return row && { ok: true, created: false, kind: row.kind, id: row.id,
              say: `An earlier ${row.kind} ${row.id} was recorded. Nothing was resent; this is not physical-work authorisation.` };
          }
          const request = await db.get<{ id: number }>({
            sqlite: "SELECT id FROM plant_requests WHERE idem_key=? AND tenant=? AND site=? AND requester=?",
            postgres: "SELECT id FROM plant_requests WHERE idem_key=$1 AND tenant=$2 AND site=$3 AND requester=$4",
          }, [key, scope!.tenant, scope!.site, scope!.subject]);
          if (request) return { ok: true, created: false, kind: "approval", id: request.id,
            say: `Internal request ${request.id} was recorded for review. Nothing was resent; this is not engineer approval.` };
          if (cfg.cmmsProvider !== "maintainx") return;
          const externalId = `chaukas-${sha256Hex(`${cfg.maintainxOrganizationId}:${cfg.maintainxLocationId}:${key}`)}`;
          const order = await db.get<{ work_order_id: number; status: string }>({
            sqlite: "SELECT work_order_id,status FROM cmms_submissions WHERE request_id=? AND state='created'",
            postgres: "SELECT work_order_id,status FROM cmms_submissions WHERE request_id=$1 AND state='created'",
          }, [externalId]);
          if (order) return { ok: true, created: false, kind: "work_order", id: order.work_order_id,
            externalId, externalStatus: order.status,
            say: `MaintainX work order ${order.work_order_id} was recorded. This is a saved receipt, not its current status or engineer approval.` };
          const operation = await db.get<{ receipt_id: number; ticket_id: number }>({
            sqlite: "SELECT receipt_id,ticket_id FROM cmms_operations WHERE request_id=? AND state='verified'",
            postgres: "SELECT receipt_id,ticket_id FROM cmms_operations WHERE request_id=$1 AND state='verified'",
          }, [key]);
          return operation && { ok: true, created: false, kind: "ticket_update", id: operation.receipt_id,
            ticketId: operation.ticket_id, say: `The earlier CMMS operation for ticket ${operation.ticket_id} has a verified saved receipt. Nothing was resent; re-read the ticket for current data.` };
        });
        conversationConnections.get(lease.id)?.();
        conversationConnections.set(lease.id, replaceConnection);
        session.id = lease.id;
        restore(session, lease.memory);
        session.conversationSubmissionBlocked = !!lease.submission && lease.submission.state !== "resolved";
        session.conversationSave = () => checkpoint();
        session.conversationExecute = async (key, run) => {
          const result = await conversations.execute(lease!, scope!, key, run);
          session.conversationDraft = undefined;
          session.conversationSubmissionBlocked = result.kind === "unknown";
          await checkpoint();
          return result;
        };
        toClient("event", { type: "conversation", id: lease.id, expires_at: lease.expires,
          turns: lease.memory.turns, resumed: params.get("conversation") !== "new",
          draft: lease.memory.draft, submission: lease.submission });
      }
      bridge = bridgeFactory(voiceCfg, connectionChaukas, session, toClient);
      if (!active) { closeBridge(); return; }
      await bridge.start();
    };
    void startBridge().catch(e => {
      if (params.has("conversation")) { conversationError(e); return; }
      const msg = hasCredentials(cfg) ? (e instanceof Error ? `${e.name}: ${e.message}` : String(e)) : NO_CREDENTIALS_MESSAGE;
      log("bridge setup failed:", msg);
      toClient("event", { type: "error", message: msg });
      ws.close();
    });

    const expiry = signedIn ? setTimeout(() => endSession("Session expired. Refresh your authorised session.", "principal_expired"),
      Math.max(1, principal!.expiresAt - Date.now())) : undefined;
    const logout = () => endSession("Signed out. Sign in to start a fresh session.", "signed_out");
    if (signedIn) {
      const callbacks = browserSessions.get(principal!.appSession!) ?? new Set<() => void>();
      callbacks.add(logout); browserSessions.set(principal!.appSession!, callbacks);
    }
    let checking = false;
    const sessionPoll = signedIn ? setInterval(() => {
      if (!active || checking) return;
      checking = true;
      void Promise.resolve(session.authorise!()).catch(() => endSession("Application session ended. Sign in again.", "session_poll_failed"))
        .finally(() => { checking = false; });
    }, 1000) : undefined;
    sessionPoll?.unref();
    const invalidate = () => endSession("Server draining. Start a fresh session.", "server_draining");
    invalidateSessions.add(invalidate);
    expiry?.unref();
    const onMessage = (data: import("ws").RawData, isBinary: boolean) => {
      if (!active || draining || (signedIn && Date.now() >= principal!.expiresAt)) { endSession("Session is no longer active.", "inactive_input"); return; }
      if (!bridge || bridgeClosed) return;
      if (isBinary) {
        if (voiceCfg.voiceAudition) {
          toClient("event", { type: "error", message: "Voice samples do not accept microphone audio." });
          return;
        }
        const pcm = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
        if (!pcm.length || pcm.length % 2 || pcm.length > 6400) {
          toClient("event", { type: "error", message: "Expected bounded PCM16 microphone frames." });
          return;
        }
        bridge.sendAudio(pcm);
        return;
      }
      let ctrl: { type?: string; ms?: number; text?: unknown; location?: unknown; request_id?: unknown; language?: unknown; turn_id?: unknown; status?: unknown;
        selected?: unknown; raw?: unknown; playback_id?: unknown };
      try {
        ctrl = JSON.parse(String(data));
        if (!ctrl || typeof ctrl !== "object" || Array.isArray(ctrl)) throw new Error("Expected a control object.");
      } catch {
        toClient("event", { type: "error", message: "Expected a valid microphone/control JSON object." });
        return;
      }
      if (ctrl.type === "pause_conversation") {
        void pauseConnection().catch(conversationError);
      }
      else if (ctrl.type === "error_recovery_done") {
        if (typeof ctrl.turn_id === "string" && errorRecoveryTurns.has(ctrl.turn_id)
          && (ctrl.status === "played" || ctrl.status === "unavailable")) {
          errorRecoveryTurns.delete(ctrl.turn_id);
          toClient("event", { type: "error_recovery_delivery", turn_id: ctrl.turn_id, status: ctrl.status,
            authority: "error_only", reported: true, hearingVerified: false });
        }
        else toClient("event", { type: "error", message: "Invalid error-only playback receipt." });
      }
      else if (ctrl.type === "audio_frame") {
        if ((!cfg.denoisingCandidateEnabled && !cfg.automaticProgressInterruptionEnabled) || voiceCfg.voiceAudition) {
          toClient("event", { type: "error", message: "Paired denoised microphone audio is not enabled for this session." });
          return;
        }
        const decode = (value: unknown) => typeof value === "string" && value.length <= 8600
          && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)
          ? Buffer.from(value, "base64") : null;
        const selected = decode(ctrl.selected), raw = decode(ctrl.raw);
        if (!selected?.length || !raw || selected.length !== raw.length || selected.length % 2 || selected.length > 6400) {
          toClient("event", { type: "error", message: "Expected bounded, aligned selected/raw PCM16 microphone frames." });
          return;
        }
        bridge.sendAudio(selected, raw);
      }
      else if (ctrl.type === "prepare_voice_change") {
        if (session.executing) {
          toClient("event", { type: "voice_change_rejected", message: "A CMMS submission is in flight. Wait for its result before changing voice." });
          return;
        }
        const saved = checkpoint(true);
        connectionChaukas.resetSession(session, "voice_changed");
        voiceChangeDeadline = setTimeout(() => endSession("Voice change acknowledgement could not be delivered. Start a fresh session.", "voice_change_ack_timeout"), 5000);
        voiceChangeDeadline.unref();
        closeBridge();
        void saved.then(() => toClient("event", { type: "voice_change_ready" }, true), conversationError);
      }
      else if (ctrl.type === "voice_sample") {
        try {
          if (!voiceCfg.voiceAudition || !bridge.playVoiceSample || typeof ctrl.language !== "string") throw new Error("Open a separate voice sample connection.");
          bridge.playVoiceSample(parseLanguage(ctrl.language));
        } catch (error) {
          toClient("event", { type: "error", message: error instanceof Error ? error.message : "Voice sample failed." });
        }
      }
      else if (ctrl.type === "progress_done" && typeof ctrl.request_id === "string")
        bridge.onProgressDone?.(ctrl.request_id, typeof ctrl.playback_id === "string" ? ctrl.playback_id : undefined);
      else if (ctrl.type === "progress_interrupt" && typeof ctrl.request_id === "string" && ctrl.request_id.length <= 128
        && typeof ctrl.playback_id === "string" && /^[0-9]{1,12}$/.test(ctrl.playback_id)) {
        if (cfg.automaticProgressInterruptionEnabled && !voiceCfg.voiceAudition && bridge.onProgressInterrupt)
          bridge.onProgressInterrupt(ctrl.request_id, ctrl.playback_id);
        else toClient("event", { type: "progress_interrupted", request_id: ctrl.request_id,
          playback_id: ctrl.playback_id, accepted: false });
      }
      else if (ctrl.type === "playback_done") bridge.onPlaybackDone?.();
      else if (ctrl.type === "client_latency") stats.record("client_speech_end_to_first_audio", Number(ctrl.ms ?? 0));
      else if (ctrl.type === "weather_location") {
        try {
          if (memberships && !cfg.plantWeatherEnabled) throw new Error("Weather and browser location are disabled in this plant workspace.");
          if (!bridge.setWeatherLocation) throw new Error("This voice bridge does not support browser weather location.");
          if ((ctrl.location !== null || ctrl.request_id !== undefined)
            && (typeof ctrl.request_id !== "string" || !/^[a-z0-9-]{1,128}$/i.test(ctrl.request_id))) {
            throw new Error("Invalid browser location request identifier.");
          }
          bridge.setWeatherLocation(ctrl.location, typeof ctrl.request_id === "string" ? ctrl.request_id : undefined);
        } catch (e) {
          const message = e instanceof Error ? e.message : "Browser weather location could not be set.";
          log("weather location rejected:", message);
          toClient("event", { type: "weather_location", status: "error", message });
        }
      }
      else if (ctrl.type === "text_input") {
        try {
          if (voiceCfg.voiceAudition) throw new Error("Voice samples do not accept plant questions.");
          if (typeof ctrl.text !== "string" || !ctrl.text.trim() || ctrl.text.length > 3000) throw new Error("Supply a text question of at most 3000 characters.");
          if (!bridge.sendText) throw new Error("This voice bridge does not support text questions.");
          bridge.sendText(ctrl.text);
        } catch (e) {
          log("text question failed:", e);
          toClient("event", { type: "error", message: e instanceof Error ? e.message : String(e) });
        }
      }
    };
    // Live audio arrives every ~20ms; waiting on a database round-trip per batch backs it up when the
    // database is slow. Recent authorisation lets frames flow while a refresh runs; a stale one blocks.
    let inputVerifying: Promise<boolean> | undefined;
    const verifyInput = () => inputVerifying ??= (async () => {
      try {
        await identities!.authorise(principal!, "voice");
        if (lease && scope) await conversations.current(lease, scope);
        inputVerifiedAt = Date.now();
        return true;
      } catch {
        endSession("Session is no longer authorised.", "input_authorisation_failed");
        return false;
      } finally { inputVerifying = undefined; }
    })();
    const pumpInput = async () => {
      if (inputPumping) return;
      inputPumping = true;
      try {
        while (active && !draining && inputQueue.length) {
          const age = Date.now() - inputVerifiedAt;
          if (age >= INPUT_REVERIFY_MS) {
            const verified = verifyInput();
            if (age >= INPUT_VERIFIED_MAX_AGE_MS && !await verified) return;
          }
          if (!active || draining) return;
          while (inputQueue.length) {
            const frame = inputQueue[0];
            onMessage(frame.data, frame.binary);
            if (!active) return;
            inputQueue.shift();
            inputBytes -= frame.bytes;
          }
        }
      } catch { endSession("Session is no longer authorised.", "input_dispatch_failed"); }
      finally { inputPumping = false; }
    };
    ws.on("message", (data, binary) => {
      if (!signedIn) { onMessage(data, binary); return; }
      if (!active) return;
      const bytes = Array.isArray(data) ? data.reduce((n, buffer) => n + buffer.length, 0) : data.byteLength;
      if (inputQueue.length >= 128 || inputBytes + bytes > 512_000) {
        endSession("Voice input exceeded the bounded queue. Start a fresh session.", "input_queue_limit"); return;
      }
      inputQueue.push({ data, binary, bytes });
      inputBytes += bytes;
      void pumpInput();
    });
    ws.on("close", () => {
      if (lease && !bridgeClosed) void checkpoint(true).catch(error => {
        log("disconnected conversation checkpoint failed:", error instanceof KnowledgeError ? error.code : "conversation_save_failed");
      });
      active = false;
      clearTimeout(voiceChangeDeadline);
      outputQueue.length = 0;
      outputBytes = 0;
      inputQueue.length = 0;
      inputBytes = 0;
      invalidateSessions.delete(invalidate);
      if (expiry) clearTimeout(expiry);
      if (sessionPoll) clearInterval(sessionPoll);
      if (signedIn) {
        const callbacks = browserSessions.get(principal!.appSession!);
        callbacks?.delete(logout);
        if (!callbacks?.size) browserSessions.delete(principal!.appSession!);
      }
      connectionChaukas.resetSession(session, "connection_closed");
      closeBridge();
      if (lease && conversationConnections.get(lease.id) === replaceConnection) conversationConnections.delete(lease.id);
    });
  });

  return {
    server,
    chaukas,
    stats,
    close: async () => {
      draining = true;
      clearInterval(conversationCleanup);
      enterpriseReview?.close();
      for (const invalidate of invalidateSessions) invalidate();
      await new Promise<void>((resolve) => {
      for (const c of wss.clients) c.terminate();
      wss.close();
      server.close(() => resolve());
      server.closeAllConnections();
      });
      await knowledge?.close();
      await Promise.allSettled([...conversationWrites]);
      await Promise.all([...processors].map(processor => processor.flushAudit()));
      if (!opts.conn && localConn) localConn.close();
    },
  };
}
