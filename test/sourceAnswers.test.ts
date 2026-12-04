import { expect, test, vi } from "vitest";
import { groundedWebProvider, SourceConversation, validatePublicQuery, type SourcePiece, type SourceRequest } from "../src/sourceAnswers.js";
import { AliasIndex } from "../src/resolve.js";
import { freshDb } from "./helpers.js";

const signal = () => new AbortController().signal;
const publicRequest: SourceRequest = { source: "web", question: "latest public energy research" };
const piece = (source: SourcePiece["source"], text: string): SourcePiece => ({ source, status: "answer", text });

test("grounded web uses an isolated search-only request and speaks only supported segments with real metadata", async () => {
  let contents: unknown, tools: unknown;
  const provider = groundedWebProvider({ models: { generateContent: async (request: { contents: unknown; config: { tools: unknown } }) => {
    contents = request.contents; tools = request.config.tools;
    return { text: "Unsupported preamble. A grounded public fact.", candidates: [{ groundingMetadata: {
      groundingChunks: [{ web: { uri: "https://example.org/research", title: "Public research" } }],
      groundingSupports: [{ segment: { text: "A grounded public fact." }, groundingChunkIndices: [0] }],
      searchEntryPoint: { renderedContent: "<div>Google Search Suggestions</div>" },
    } }] };
  } } } as never, "test-model");
  const result = await provider(publicRequest.question, "en", signal());
  expect(contents).toBe(publicRequest.question);
  expect(tools).toEqual([{ googleSearch: {} }]);
  expect(result.text).toBe("A grounded public fact.");
  expect(result.citations).toEqual([{ title: "Public research", url: "https://example.org/research" }]);
  expect(result.search_suggestions).toContain("Google Search");
});

test.each([
  {},
  { groundingSupports: [{ segment: { text: "Model memory" }, groundingChunkIndices: [0] }] },
  { groundingChunks: [{ web: { uri: "http://127.0.0.1/private", title: "Private" } }],
    groundingSupports: [{ segment: { text: "Model memory" }, groundingChunkIndices: [0] }] },
])("missing, invented or nonpublic citations fail closed: %j", async groundingMetadata => {
  const provider = groundedWebProvider({ models: { generateContent: async () => ({
    text: "Model memory", candidates: [{ groundingMetadata }],
  }) } } as never, "test-model");
  await expect(provider(publicRequest.question, "en", signal())).rejects.toThrow();
});

test("public queries must be actual current public words, never private aliases, record IDs or tool-result paraphrases", () => {
  const db = freshDb(), index = AliasIndex.fromDb(db);
  try {
    expect(validatePublicQuery("latest public energy research", "check latest public energy research please", index)).toBe(publicRequest.question);
    for (const query of ["Press 4 specifications", "ticket 131467606", "our plant notes", "secret stock twenty four", "https://internal.example"]) {
      expect(() => validatePublicQuery(query, query, index)).toThrow();
    }
    expect(() => validatePublicQuery("model invented secret", "latest public energy research", index)).toThrow();
  } finally { db.close(); }
});

test("all mixed-source public queries are validated before ANY private or external source is dispatched", async () => {
  const conversation = new SourceConversation();
  let calls = 0;
  await expect(conversation.answer("ask", [{ source: "cmms", question: "stock" }, publicRequest], "scope", "en", false,
    async request => { calls++; return piece(request.source, "Never called"); },
    request => { if (request.source === "web") throw new Error("Private query"); }, signal())).rejects.toThrow("Private query");
  expect(calls).toBe(0);
});

test("mixed answers retain source boundaries and explicit missing document evidence instead of a web fallback", async () => {
  const conversation = new SourceConversation();
  const requests: SourceRequest[] = [{ source: "cmms", question: "stock" }, publicRequest, { source: "documents", question: "approved record" }];
  const result = await conversation.answer("ask", requests, "scope", "hi", false, async request =>
    request.source === "documents" ? { source: "documents", status: "unavailable", text: "No applicable approved source." }
      : piece(request.source, request.source === "cmms" ? "Bearing six two zero six के twenty four पीस उपलब्ध हैं।" : "Public background only."),
  () => {}, signal());
  expect(result.text).toContain("twenty four");
  expect(result.sources.map(source => source.status)).toEqual(["answer", "answer", "unavailable"]);
  expect(result.sources[2].text).toContain("No applicable approved");
});

test("repeat refreshes private facts without another paid public lookup; context is scoped and connection-local", async () => {
  const conversation = new SourceConversation();
  let cmmsCalls = 0, webCalls = 0;
  const resolve = async (request: SourceRequest) => {
    if (request.source === "cmms") cmmsCalls++; else webCalls++;
    return piece(request.source, "Fresh source fact.");
  };
  const requests: SourceRequest[] = [{ source: "cmms", question: "stock" }, publicRequest];
  await conversation.answer("ask", requests, "scope1", "en", false, resolve, () => {}, signal());
  await conversation.answer("repeat", [], "scope1", "en", false, resolve, () => {}, signal());
  expect([cmmsCalls, webCalls]).toEqual([2, 1]);
  await expect(conversation.answer("repeat", [], "scope2", "en", false, resolve, () => {}, signal())).rejects.toThrow("no current");
  await expect(new SourceConversation().answer("repeat", [], "scope1", "en", false, resolve, () => {}, signal())).rejects.toThrow("no current");
});

test("long source answers preserve all chunks, require complete playback and stop on changing private evidence", async () => {
  const conversation = new SourceConversation();
  let text = Array.from({ length: 60 }, (_, i) => `Recorded field ${i} is unchanged.`).join(" ");
  const resolve = async () => piece("cmms", text);
  const first = await conversation.answer("ask", [{ source: "cmms", question: "details" }], "scope", "en", true, resolve, () => {}, signal());
  expect(first.text).toContain("Say continue");
  const early = await conversation.answer("continue", [], "scope", "en", true, resolve, () => {}, signal());
  expect(early.text).toBe(first.text);
  conversation.delivered(early.chunkToken!);
  const next = await conversation.answer("continue", [], "scope", "en", true, resolve, () => {}, signal());
  expect(next.text).not.toBe(first.text);
  text += " New source field.";
  await expect(conversation.answer("continue", [], "scope", "en", true, resolve, () => {}, signal())).rejects.toThrow("source changed");
});

test("active source context survives five minutes but still retrieves current applicable evidence", async () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(1000000);
  try {
    const conversation = new SourceConversation();
    let text = "An approved source fact.";
    const resolve = vi.fn(async () => piece("documents", text));
    await conversation.answer("ask", [{ source: "documents", question: "label" }], "scope", "en", false, resolve, () => {}, signal());
    now.mockReturnValue(1300001);
    text = "The current approved source fact.";
    expect(await conversation.answer("repeat", [], "scope", "en", false, resolve, () => {}, signal()))
      .toMatchObject({ text });
    expect(resolve).toHaveBeenCalledTimes(2);
  } finally { now.mockRestore(); }
});
