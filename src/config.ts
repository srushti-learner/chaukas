/**
 * All tunable settings in one place. Everything can be overridden with environment variables.
 *
 * Latency-relevant knobs are marked LATENCY. Model names change often across Google's docs:
 * confirm LIVE_MODEL and SECOND_LISTEN_MODEL on Day 1 (see docs/LATENCY.md).
 */

import { parseCmmsWritePolicy } from "./cmmsWritePolicy.js";

export type Sensitivity = "HIGH" | "LOW";
export const LIVE_VOICES = ["Zephyr", "Kore", "Orus", "Autonoe", "Umbriel", "Erinome", "Laomedeia", "Schedar",
  "Achird", "Sadachbia", "Puck", "Fenrir", "Aoede", "Enceladus", "Algieba", "Algenib", "Achernar",
  "Gacrux", "Zubenelgenubi", "Sadaltager", "Charon", "Leda", "Callirrhoe", "Iapetus", "Despina",
  "Rasalgethi", "Alnilam", "Pulcherrima", "Vindemiatrix", "Sulafat"] as const;
export const VOICE_CHOICES = [
  { name: "Aoede", label: "Aoede - breezy" }, { name: "Charon", label: "Charon - informative" },
  { name: "Sulafat", label: "Sulafat - warm" },
];
export function validateVoice(voice: string): string {
  if (voice === "" || LIVE_VOICES.some(name => name === voice)) return voice;
  throw new Error("Select a supported Gemini Live prebuilt voice.");
}
export function validateVoiceStyle(style: string): "conversational" | "steady" {
  if (style === "conversational" || style === "steady") return style;
  throw new Error("Voice style must be conversational or steady.");
}

export interface Config {
  deploymentMode: "local" | "cloud-run";
  plantDemoEnabled: boolean;
  plantPrototypeSelfApprovalEnabled: boolean;
  plantWeatherEnabled: boolean;
  enterpriseReviewEnabled: boolean;
  enterpriseReviewAssistant: string;
  enterpriseReviewQualification: string;
  databaseUrl: string;
  cloudSqlInstance: string;
  postgresDatabase: string;
  postgresUser: string;
  canonicalOrigin: string;
  iapService: string;
  cloudAuthMode: "iap" | "google" | "prototype";
  googleWebClientId: string;
  cloudIdentityPolicy: string;
  ragArtifactManifestSha256: string;
  originalBucket: string;
  originalPrefix: string;
  environment: "development" | "preproduction" | "production";
  // --- models (confirm on Day 1)
  liveModel: string;
  secondListenModel: string;
  secondListenLocation: string;
  replyTranslationModel: string;
  generalAnswerModel: string;
  webAnswerModel: string;
  webAnswersEnabled: boolean;
  replyTranslationLocation: string;
  voice: string; // empty = model default
  voiceStyle: "conversational" | "steady";
  voiceAudition?: boolean; // read-only, session-scoped browser audition; not an environment setting
  liveVocabularyEnabled: boolean;
  denoisingCandidateEnabled: boolean;
  automaticProgressInterruptionEnabled: boolean;
  voicePlanDiagnosticsEnabled: boolean;
  secondListenHintDiagnosticsEnabled: boolean;

  // --- how to reach Google. See src/genai.ts.
  // false: an AI Studio API key from the environment. true: Vertex AI on Google Cloud, signed in with
  // Application Default Credentials, billed to the Cloud project (so a Cloud credit pays for it, and the
  // same project also covers Chirp 3 and Cloud Run). Vertex is also the route when an organisation's
  // policy disallows API keys.
  useVertex: boolean;
  vertexProject: string; // empty = let the library read GOOGLE_CLOUD_PROJECT
  vertexLocation: string; // empty = the library's default

  // --- LATENCY: end-of-speech detection on the Live session. These aggressive values are a starting
  // point to tune against cut-off complaints from slow speakers.
  vadStartSensitivity: Sensitivity;
  vadEndSensitivity: Sensitivity;
  vadSilenceMs: number;
  vadPrefixMs: number;

  // --- LATENCY: second listen
  secondListenEnabled: boolean;
  // Start the second listen when OUR light VAD sees the utterance end, in parallel with Live,
  // instead of waiting for Live's tool call. Costs one extra Flash call on read-only requests.
  speculativeSecondListen: boolean;
  secondListenTimeoutS: number;
  // "full" sends every machine/part as candidates (independent check); "shortlist" sends the top-N
  // fuzzy matches (smaller prompt, weaker independence). Use shortlist if lists grow.
  secondListenCandidates: "full" | "shortlist";
  shortlistSize: number;
  // Thinking budget for the second listen call; 0 = off (faster). null = model default.
  secondListenThinkingBudget: number | null;
  // LATENCY/COST: do not start a speculative second listen on speech shorter than this (a "haan", an "ok").
  // The second listen still runs at the tool call if the request needs it.
  minSpeculativeMs: number;
  // The second listen hears all speech since the last finished request, up to this many seconds.
  maxClipS: number;

  // --- gateway-side utterance detection (for the speculative second listen)
  gwVadFrameMs: number;
  gwVadThreshold: number; // RMS on float samples in [-1, 1]; tune with real noise
  gwVadEndSilenceMs: number;
  gwVadMinSpeechMs: number;

  // --- policy
  maxVoiceQty: number; // larger quantities are treated as safety-critical (need approval)
  confirmWord: string;
  maxUnclearReplies: number;
  // When no second opinion confirmed a write (timeout, error, a voter heard nothing), the worker must say a
  // record ID, large quantity or part back instead of "haan". A plain machine read-back still accepts "haan";
  // critical actions (lockouts, large quantities) and external CMMS writes always need the spoken challenge.
  activeConfirmWhenUnverified: boolean;
  // A second listen that is down (timeout, service error, or a transcript too long for the clip) is missing
  // evidence, not contrary evidence. When true, a local non-critical confirmation whose live transcript fully
  // matches the read-back (including any challenge) proceeds without it; real disagreement still blocks.
  nativeConfirmOnSecondListenOutage: boolean;
  // Operator choice for demos: "haan" is the final confirmation for every write, including external CMMS writes,
  // critical steps and unverified hearings. The full read-back, usable confirmation audio and agreement between
  // both hearings still apply; a second listen that is down no longer blocks a "haan" the live transcript matches.
  haanConfirmsAllWrites: boolean;

  // --- storage
  dbPath: string;
  cmmsProvider: "local" | "maintainx";
  maintainxOrganizationId: number;
  maintainxLocationId: number;
  maintainxWritesEnabled: boolean;
  plantCmmsWritePolicy: string;
  maintainxReadOnly: boolean;
  maintainxSecretVersion: string;
  maintainxSecretProjectNumber: string;
  plantTenant: string;
  plantSite: string;
  ragEnabled: boolean;
  ragLocalModel: string;
  ragLocalModelDirectory: string;
  ragTimeoutMs: number;
  ragTransferApproved: boolean;
  ragQueryAssistance: boolean;
}

export function defaultConfig(overrides: Partial<Config> = {}): Config {
  return {
    deploymentMode: "local",
    plantDemoEnabled: false,
    plantPrototypeSelfApprovalEnabled: false,
    plantWeatherEnabled: false,
    enterpriseReviewEnabled: false,
    enterpriseReviewAssistant: "",
    enterpriseReviewQualification: "",
    databaseUrl: "",
    cloudSqlInstance: "",
    postgresDatabase: "",
    postgresUser: "",
    canonicalOrigin: "",
    iapService: "",
    cloudAuthMode: "iap",
    googleWebClientId: "",
    cloudIdentityPolicy: "",
    ragArtifactManifestSha256: "",
    originalBucket: "",
    originalPrefix: "",
    environment: "development",
    liveModel: "gemini-3.8-live",
    secondListenModel: "gemini-3.5-flash",
    secondListenLocation: "global",
    replyTranslationModel: "gemini-3.5-flash",
    generalAnswerModel: "gemini-3.5-flash",
    webAnswerModel: "gemini-3.5-flash",
    webAnswersEnabled: true,
    replyTranslationLocation: "global",
    voice: "Sulafat",
    voiceStyle: "conversational",
    liveVocabularyEnabled: false,
    denoisingCandidateEnabled: false,
    automaticProgressInterruptionEnabled: false,
    voicePlanDiagnosticsEnabled: false,
    secondListenHintDiagnosticsEnabled: false,
    useVertex: false,
    vertexProject: "",
    vertexLocation: "",
    vadStartSensitivity: "HIGH",
    vadEndSensitivity: "LOW",
    vadSilenceMs: 650,
    vadPrefixMs: 150,
    secondListenEnabled: true,
    speculativeSecondListen: true,
    secondListenTimeoutS: 5,
    secondListenCandidates: "full",
    shortlistSize: 8,
    secondListenThinkingBudget: 0,
    minSpeculativeMs: 1000,
    maxClipS: 15,
    gwVadFrameMs: 20,
    gwVadThreshold: 0.015,
    gwVadEndSilenceMs: 300,
    gwVadMinSpeechMs: 200,
    maxVoiceQty: 20,
    confirmWord: "haan",
    maxUnclearReplies: 2,
    activeConfirmWhenUnverified: true,
    nativeConfirmOnSecondListenOutage: true,
    haanConfirmsAllWrites: false,
    dbPath: "chaukas.db",
    cmmsProvider: "local",
    maintainxOrganizationId: 0,
    maintainxLocationId: 0,
    maintainxWritesEnabled: false,
    plantCmmsWritePolicy: "",
    maintainxReadOnly: false,
    maintainxSecretVersion: "",
    maintainxSecretProjectNumber: "",
    plantTenant: "local-plant",
    plantSite: "local-site",
    ragEnabled: false,
    ragLocalModel: "bge-m3",
    ragLocalModelDirectory: ".cache/embeddings",
    ragTimeoutMs: 15_000,
    ragTransferApproved: false,
    ragQueryAssistance: false,
    ...overrides,
  };
}

const env = (name: string): string | undefined => {
  const v = process.env[name];
  return v === undefined || v === "" ? undefined : v;
};
const bool = (v: string) => ["1", "true", "yes", "on"].includes(v.trim().toLowerCase());

export function configFromEnv(): Config {
  const d = defaultConfig();
  const s = (name: string, cur: string) => env(name) ?? cur;
  const n = (name: string, cur: number) => (env(name) !== undefined ? Number(env(name)) : cur);
  const b = (name: string, cur: boolean) => (env(name) !== undefined ? bool(env(name)!) : cur);
  const mode = s("DEPLOYMENT_MODE", "local");
  if (mode !== "local" && mode !== "cloud-run") throw new Error("DEPLOYMENT_MODE must be local or cloud-run.");
  d.deploymentMode = mode;
  d.plantDemoEnabled = b("PLANT_DEMO_ENABLED", false);
  d.plantPrototypeSelfApprovalEnabled = b("PLANT_PROTOTYPE_SELF_APPROVAL_ENABLED", false);
  d.plantWeatherEnabled = b("PLANT_WEATHER_ENABLED", false);
  d.enterpriseReviewEnabled = b("ENTERPRISE_REVIEW_ENABLED", false);
  d.enterpriseReviewAssistant = s("ENTERPRISE_REVIEW_ASSISTANT", "");
  d.enterpriseReviewQualification = s("ENTERPRISE_REVIEW_QUALIFICATION", "");
  d.databaseUrl = s("DATABASE_URL", "");
  d.cloudSqlInstance = s("CLOUD_SQL_INSTANCE", "");
  d.postgresDatabase = s("PGDATABASE", "");
  d.postgresUser = s("PGUSER", "");
  d.canonicalOrigin = s("CANONICAL_ORIGIN", "");
  d.iapService = s("IAP_SERVICE", "");
  const cloudAuthMode = s("CLOUD_AUTH_MODE", "iap");
  if (cloudAuthMode !== "iap" && cloudAuthMode !== "google" && cloudAuthMode !== "prototype") throw new Error("CLOUD_AUTH_MODE must be iap, google or prototype.");
  d.cloudAuthMode = cloudAuthMode;
  d.googleWebClientId = s("GOOGLE_WEB_CLIENT_ID", "");
  d.cloudIdentityPolicy = s("CLOUD_IDENTITY_POLICY", "");
  d.ragArtifactManifestSha256 = s("RAG_ARTIFACT_MANIFEST_SHA256", "");
  d.originalBucket = s("ORIGINAL_BUCKET", "");
  d.originalPrefix = s("ORIGINAL_PREFIX", "");

  const environment = s("CHAUKAS_ENV", "preproduction");
  if (environment !== "development" && environment !== "preproduction" && environment !== "production") {
    throw new Error("CHAUKAS_ENV must be development, preproduction or production.");
  }
  d.environment = environment;
  d.liveModel = s("LIVE_MODEL", d.liveModel);
  d.secondListenModel = s("SECOND_LISTEN_MODEL", d.secondListenModel);
  d.secondListenLocation = s("SECOND_LISTEN_LOCATION", d.secondListenLocation);
  d.replyTranslationModel = s("REPLY_TRANSLATION_MODEL", d.replyTranslationModel);
  d.generalAnswerModel = s("GENERAL_ANSWER_MODEL", d.generalAnswerModel);
  d.webAnswerModel = s("WEB_ANSWER_MODEL", d.webAnswerModel);
  d.webAnswersEnabled = b("WEB_ANSWERS_ENABLED", d.webAnswersEnabled);
  d.replyTranslationLocation = s("REPLY_TRANSLATION_LOCATION", d.replyTranslationLocation);
  d.voice = validateVoice(s("LIVE_VOICE", d.voice));
  d.voiceStyle = validateVoiceStyle(s("LIVE_VOICE_STYLE", d.voiceStyle));
  d.liveVocabularyEnabled = b("LIVE_CUSTOM_VOCABULARY", d.liveVocabularyEnabled);
  d.denoisingCandidateEnabled = b("RNNOISE_CANDIDATE_ENABLED", d.denoisingCandidateEnabled);
  d.automaticProgressInterruptionEnabled = b("AUTOMATIC_PROGRESS_INTERRUPTION_ENABLED", d.automaticProgressInterruptionEnabled);
  d.voicePlanDiagnosticsEnabled = b("VOICE_PLAN_DIAGNOSTICS_ENABLED", false);
  d.secondListenHintDiagnosticsEnabled = b("SECOND_LISTEN_HINT_DIAGNOSTICS_ENABLED", false);
  if (d.voicePlanDiagnosticsEnabled && (d.environment !== "development" || d.deploymentMode !== "local"))
    throw new Error("Voice plan diagnostics are limited to local development/evaluation.");
  // GOOGLE_GENAI_USE_VERTEXAI is the library's own variable; USE_VERTEX is the short form for secrets.env.
  d.useVertex = b("USE_VERTEX", b("GOOGLE_GENAI_USE_VERTEXAI", d.useVertex));
  d.vertexProject = s("GOOGLE_CLOUD_PROJECT", d.vertexProject);
  d.vertexLocation = s("GOOGLE_CLOUD_LOCATION", d.vertexLocation);
  d.vadStartSensitivity = s("VAD_START_SENSITIVITY", d.vadStartSensitivity).toUpperCase() as Sensitivity;
  d.vadEndSensitivity = s("VAD_END_SENSITIVITY", d.vadEndSensitivity).toUpperCase() as Sensitivity;
  d.vadSilenceMs = n("VAD_SILENCE_MS", d.vadSilenceMs);
  d.vadPrefixMs = n("VAD_PREFIX_MS", d.vadPrefixMs);
  d.secondListenEnabled = b("SECOND_LISTEN", d.secondListenEnabled);
  d.speculativeSecondListen = b("SPECULATIVE_SECOND_LISTEN", d.speculativeSecondListen);
  d.secondListenTimeoutS = n("SECOND_LISTEN_TIMEOUT_S", d.secondListenTimeoutS);
  d.secondListenCandidates = s("SECOND_LISTEN_CANDIDATES", d.secondListenCandidates) as Config["secondListenCandidates"];
  d.shortlistSize = n("SHORTLIST_SIZE", d.shortlistSize);
  const tb = env("SECOND_LISTEN_THINKING_BUDGET");
  if (tb !== undefined) d.secondListenThinkingBudget = tb.toLowerCase() === "none" ? null : Number(tb);
  d.minSpeculativeMs = n("MIN_SPECULATIVE_MS", d.minSpeculativeMs);
  d.maxClipS = n("MAX_CLIP_S", d.maxClipS);
  d.activeConfirmWhenUnverified = b("ACTIVE_CONFIRM_WHEN_UNVERIFIED", d.activeConfirmWhenUnverified);
  d.nativeConfirmOnSecondListenOutage = b("NATIVE_CONFIRM_ON_SECOND_LISTEN_OUTAGE", d.nativeConfirmOnSecondListenOutage);
  d.haanConfirmsAllWrites = b("HAAN_CONFIRMS_ALL_WRITES", d.haanConfirmsAllWrites);
  d.gwVadThreshold = n("GW_VAD_THRESHOLD", d.gwVadThreshold);
  d.gwVadEndSilenceMs = n("GW_VAD_END_SILENCE_MS", d.gwVadEndSilenceMs);
  d.maxVoiceQty = n("MAX_VOICE_QTY", d.maxVoiceQty);
  d.confirmWord = s("CONFIRM_WORD", d.confirmWord);
  const provider = s("CMMS_PROVIDER", d.cmmsProvider);
  if (provider !== "local" && provider !== "maintainx") throw new Error("CMMS_PROVIDER must be local or maintainx.");
  d.cmmsProvider = provider;
  d.maintainxOrganizationId = n("MAINTAINX_ORGANIZATION_ID", 0);
  d.maintainxLocationId = n("MAINTAINX_LOCATION_ID", 0);
  d.maintainxWritesEnabled = b("MAINTAINX_WRITES_ENABLED", false);
  d.plantCmmsWritePolicy = s("PLANT_CMMS_WRITE_POLICY", "");
  d.maintainxReadOnly = b("MAINTAINX_READ_ONLY", false);
  d.maintainxSecretVersion = s("MAINTAINX_SECRET_VERSION", "");
  d.maintainxSecretProjectNumber = s("MAINTAINX_SECRET_PROJECT_NUMBER", "");
  if (provider === "maintainx" && [d.maintainxOrganizationId, d.maintainxLocationId].some((x) => !Number.isSafeInteger(x) || x <= 0)) {
    throw new Error("MaintainX requires positive MAINTAINX_ORGANIZATION_ID and MAINTAINX_LOCATION_ID.");
  }
  d.dbPath = s("CHAUKAS_DB", provider === "maintainx" ? "chaukas-maintainx.db"
    : d.environment === "development" ? d.dbPath : "chaukas-mvp.db");
  d.plantTenant = s("PLANT_TENANT", d.plantTenant);
  d.plantSite = s("PLANT_SITE", d.plantSite);
  d.ragEnabled = b("RAG_ENABLED", d.environment !== "development");
  if (d.ragEnabled && env("RAG_PROVIDER") && env("RAG_PROVIDER") !== "local") {
    throw new Error("Google/cloud RAG has been removed. Remove RAG_PROVIDER; Chaukas supports local RAG only.");
  }
  d.ragLocalModel = s("RAG_LOCAL_MODEL", d.ragLocalModel);
  d.ragLocalModelDirectory = s("RAG_LOCAL_MODEL_DIR", d.ragLocalModelDirectory);
  d.ragTransferApproved = b("RAG_TRANSFER_APPROVED", d.ragTransferApproved);
  d.ragTimeoutMs = n("RAG_TIMEOUT_MS", d.ragTimeoutMs);
  if (!Number.isSafeInteger(d.ragTimeoutMs) || d.ragTimeoutMs < 1_000 || d.ragTimeoutMs > 600_000) {
    throw new Error("RAG_TIMEOUT_MS must be an integer from 1000 to 600000.");
  }
  const assistance = s("RAG_QUERY_ASSISTANCE", "off");
  if (assistance !== "off" && assistance !== "google") throw new Error("RAG_QUERY_ASSISTANCE must be off or google.");
  d.ragQueryAssistance = assistance === "google";
  validateDeploymentConfig(d);
  return d;
}

export function validateDeploymentConfig(cfg: Config): void {
  if (cfg.plantPrototypeSelfApprovalEnabled && (!cfg.plantDemoEnabled || cfg.deploymentMode !== "cloud-run")) {
    throw new Error("Prototype self-approval requires authenticated Cloud Run plant membership.");
  }
  if (cfg.enterpriseReviewEnabled && (!cfg.plantDemoEnabled || cfg.deploymentMode !== "cloud-run" || !cfg.ragEnabled)) {
    throw new Error("Enterprise review requires authenticated plant membership and approved local knowledge in Cloud Run.");
  }
  if (cfg.plantDemoEnabled && (cfg.deploymentMode !== "cloud-run" || cfg.cmmsProvider !== "maintainx")) {
    throw new Error("The plant demo requires authenticated Cloud Run with read-only MaintainX.");
  }
  if (cfg.ragQueryAssistance && !cfg.ragEnabled) throw new Error("Question assistance requires RAG_ENABLED=true.");
  if (cfg.cloudAuthMode === "google" && (cfg.deploymentMode !== "cloud-run" || !cfg.plantDemoEnabled
    || !/^[0-9]{6,30}-[a-z0-9-]{10,100}\.apps\.googleusercontent\.com$/.test(cfg.googleWebClientId))) {
    throw new Error("Google web sign-in requires Cloud Run plant membership and a registered GOOGLE_WEB_CLIENT_ID.");
  }
  if (!["iap", "google", "prototype"].includes(cfg.cloudAuthMode)) throw new Error("Unsupported cloud authentication mode.");
  if (cfg.cloudAuthMode === "prototype" && (cfg.deploymentMode !== "cloud-run" || !cfg.plantDemoEnabled)) {
    throw new Error("Alias sign-in requires the full Cloud Run application with plant membership.");
  }
  if (cfg.deploymentMode !== "cloud-run") return;
  if (cfg.environment !== "production") throw new Error("Cloud Run requires CHAUKAS_ENV=production.");
  let origin: URL;
  try { origin = new URL(cfg.canonicalOrigin); }
  catch { throw new Error("Cloud Run requires CANONICAL_ORIGIN."); }
  if (cfg.databaseUrl || !/^[a-z0-9-]+:[a-z0-9-]+:[a-z0-9-]+$/.test(cfg.cloudSqlInstance)
    || !cfg.postgresDatabase || !cfg.postgresUser || process.env.PGPASSWORD || process.env.PGHOST
    || process.env.PGSSLMODE || process.env.PGSERVICE || process.env.PGPASSFILE) {
    throw new Error("Cloud Run requires Cloud SQL IAM connector instance/database/user without URL, password or transport overrides.");
  }
  if (origin.protocol !== "https:" || origin.origin !== cfg.canonicalOrigin || origin.username || origin.password) {
    throw new Error("CANONICAL_ORIGIN must be an exact HTTPS origin without a path.");
  }
  if (!/^[a-z][a-z0-9-]{0,62}$/.test(cfg.iapService)) throw new Error("Cloud Run requires IAP_SERVICE.");
  if (!cfg.useVertex || !cfg.vertexProject) throw new Error("Cloud Run requires Vertex with attached service-account ADC and an explicit project.");
  if (["GOOGLE_APPLICATION_CREDENTIALS", "GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS_JSON",
    "GOOGLE_CREDENTIALS", "GOOGLE_CREDENTIALS_JSON", "CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE",
    "GOOGLE_AUTH_ACCESS_TOKEN", "MAINTAINX_API_KEY", "GCE_METADATA_HOST", "GCE_METADATA_IP"].some(name => !!process.env[name])) {
    throw new Error("Credential files, key JSON, API keys and credential overrides are forbidden in Cloud Run.");
  }
  if (cfg.maintainxWritesEnabled || cfg.plantCmmsWritePolicy) {
    if (!cfg.maintainxWritesEnabled || !cfg.plantCmmsWritePolicy || !cfg.plantDemoEnabled || cfg.cmmsProvider !== "maintainx") {
      throw new Error("Cloud writes require plant membership, MaintainX and an explicit bounded write policy; reads remain read-only.");
    }
    const policy = parseCmmsWritePolicy(cfg.plantCmmsWritePolicy);
    if (policy.tenant !== cfg.plantTenant || policy.site !== cfg.plantSite
      || policy.organizationId !== cfg.maintainxOrganizationId || policy.locationId !== cfg.maintainxLocationId) {
      throw new Error("CMMS write policy must match the configured plant and vendor scope.");
    }
  }
  if (cfg.cmmsProvider === "maintainx") {
    const secret = /^projects\/([^/]+)\/secrets\/[a-zA-Z0-9_-]{1,255}\/versions\/[1-9]\d{0,18}$/.exec(cfg.maintainxSecretVersion);
    if (!cfg.maintainxReadOnly || secret?.[1] !== cfg.vertexProject || !/^[1-9]\d{0,19}$/.test(cfg.maintainxSecretProjectNumber)
      || cfg.cloudSqlInstance.split(":")[0] !== cfg.vertexProject
      || [cfg.maintainxOrganizationId, cfg.maintainxLocationId].some(value => !Number.isSafeInteger(value) || value <= 0 || value > 2147483647)
      || !cfg.plantTenant.trim() || !cfg.plantSite.trim()) {
      throw new Error("Cloud MaintainX requires explicit read-only mode, pinned same-project secret version, positive scope IDs and plant scope.");
    }
  } else if (cfg.maintainxSecretVersion || cfg.maintainxSecretProjectNumber || cfg.maintainxReadOnly) {
    throw new Error("Cloud MaintainX settings require CMMS_PROVIDER=maintainx.");
  }
  if (!cfg.ragEnabled || cfg.ragLocalModel !== "bge-m3" || !cfg.ragLocalModelDirectory.startsWith("/")) {
    throw new Error("Cloud Run requires RAG and an immutable absolute BGE-M3 model artifact directory.");
  }
  if (!/^[a-f0-9]{64}$/.test(cfg.ragArtifactManifestSha256) || !cfg.originalBucket || !cfg.originalPrefix
    || cfg.originalPrefix.startsWith("/") || cfg.originalPrefix.split("/").includes("..")) {
    throw new Error("Cloud Run requires a pinned model manifest digest and an explicit private originals bucket/prefix.");
  }
}
