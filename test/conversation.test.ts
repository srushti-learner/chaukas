import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { afterEach, expect, test, vi } from "vitest";
import WebSocket from "ws";
import { defaultConfig } from "../src/config.js";
import { connect } from "../src/db.js";
import { Conversations, CONVERSATION_LIFETIME, modelConversationContext, remember, restore, snapshot,
  type ConversationScope } from "../src/conversation.js";
import type { ExecResult } from "../src/executor.js";
import type { Bridge, ToClient } from "../src/liveBridge.js";
import { Session } from "../src/pipeline.js";
import { createApp, type App } from "../src/server.js";
import { asStorage } from "../src/storage.js";
import { TurnTrace } from "../src/timing.js";
import { setup } from "./helpers.js";

const scope = (): ConversationScope => ({ session: "signed-in-browser", subject: "worker", tenant: "plant", site: "site",
  fingerprint: "current-permissions-and-master-data", expires: Date.now() + CONVERSATION_LIFETIME });
const receipt: ExecResult = { ok: true, created: true, kind: "work_order", id: 21, say: "Work order 21 was recorded." };
const key = "1234567890abcdef1234";

test("file-backed context survives a new store but never restores an executable draft or hearing evidence", async () => {
  const file = `.conversation-contract-${randomUUID()}.sqlite`, binding = scope();
  let db = asStorage(connect(file));
  const env = setup(), { c, s } = env.make();
  try {
    const first = new Conversations(db), lease = await first.attach("new", binding);
    await c.propose(s, "report_breakdown", { machine: "press 14", issue: "oil leak" }, new TurnTrace("draft", "test"));
    expect(s.pending).toBeTruthy();
    s.readbackPlayed = true;
    s.language = "hi";
    s.symptom = { symptom: "oil leak", noise: false, details: ["five minutes ago"], phase: "pattern", scope: "old-source",
      machine: "Press 14", observedAt: 1000, onset: "five minutes ago", onsetObservedAt: 2000 };
    remember(s, "user", "Press 14 has an oil leak.");
    remember(s, "assistant", "Is it continuous?");
    await first.save(lease, binding, snapshot(s), true);
    await db.close(); db = asStorage(connect(file));
    const recovered = await new Conversations(db).attach(lease.id, binding), resumed = new Session();
    restore(resumed, recovered.memory);
    expect(resumed.language).toBe("hi");
    expect(resumed.conversationTurns.at(-1)?.text).toBe("Is it continuous?");
    expect(resumed.symptom).toMatchObject({ onsetObservedAt: 2000, observedAt: 1000 });
    expect(resumed.conversationDraft?.text).toContain("oil leak");
    expect(resumed.pending).toBeNull();
    expect(resumed.readbackPlayed).toBe(false);
    expect(resumed.replayable).toBeNull();
    expect(resumed.utterance).toBeNull();
    expect(resumed.symptom?.evidence).toBeUndefined();
    expect(modelConversationContext(recovered.memory)).toContain("NOT proof they were played or heard");
    const reply = await c.handleReply(resumed, "yes", new TurnTrace("old-yes", "test"));
    expect(reply.result).toBeUndefined();
    expect(env.conn.prepare("SELECT COUNT(*) AS n FROM work_orders").get()?.n).toBe(0);
    expect((await c.handleReply(resumed, "cancel", new TurnTrace("cancel-draft", "test"))).status).toBe("cancelled");
    expect(resumed.conversationDraft).toBeUndefined();
  } finally { env.conn.close(); await db.close(); rmSync(file, { force: true }); }
});

test.each(["session", "subject", "tenant", "site", "fingerprint"] as const)("resume rejects a changed %s binding", async field => {
  const db = asStorage(connect(":memory:")), store = new Conversations(db), binding = scope();
  try {
    const lease = await store.attach("new", binding);
    await expect(store.attach(lease.id, { ...binding, [field]: "different" })).rejects.toMatchObject({ code: "conversation_unavailable" });
    await store.current(lease, binding);
  } finally { await db.close(); }
});

test("a new owner fences delayed saves and executions from an old tab", async () => {
  const db = asStorage(connect(":memory:")), store = new Conversations(db), binding = scope();
  try {
    const old = await store.attach("new", binding), current = await store.attach(old.id, binding), run = vi.fn(async () => receipt);
    await expect(store.save(old, binding, old.memory)).rejects.toMatchObject({ code: "conversation_replaced" });
    await expect(store.execute(old, binding, key, run)).rejects.toMatchObject({ code: "conversation_replaced" });
    expect(run).not.toHaveBeenCalled();
    await store.current(current, binding);
  } finally { await db.close(); }
});

test("expiry is not extended by resume; cleanup, End and logout revoke retained text", async () => {
  const db = asStorage(connect(":memory:")), binding = scope();
  let now = Date.now();
  const store = new Conversations(db, () => now);
  try {
    const first = await store.attach("new", { ...binding, expires: now + 1000 });
    now += 900;
    expect((await store.attach(first.id, binding)).expires).toBe(first.expires);
    now += 101;
    await expect(store.current(first, binding)).rejects.toMatchObject({ code: "conversation_unavailable" });
    await store.prune();
    expect(await db.get({ sqlite: "SELECT id FROM voice_conversations", postgres: "" })).toBeUndefined();
    const next = await store.attach("new", binding);
    await store.end(next.id, { ...binding, fingerprint: "changed-but-same-owner" });
    await expect(store.attach(next.id, binding)).rejects.toMatchObject({ code: "conversation_unavailable" });
    const signedOut = await store.attach("new", binding);
    await store.revoke(binding.session, binding.subject);
    await expect(store.attach(signedOut.id, binding)).rejects.toMatchObject({ code: "conversation_unavailable" });
  } finally { await db.close(); }
});

test("ambiguous submissions survive restart, block new writes and only settle against an exact saved receipt", async () => {
  const db = asStorage(connect(":memory:")), store = new Conversations(db), binding = scope();
  try {
    const lease = await store.attach("new", binding), run = vi.fn(async () => { throw new Error("transport lost"); });
    await expect(store.execute(lease, binding, key, run)).rejects.toThrow("transport lost");
    const resumed = await new Conversations(db).attach(lease.id, binding), repeated = vi.fn(async () => receipt);
    expect(resumed.submission).toMatchObject({ key, state: "unknown" });
    await expect(store.execute(resumed, binding, key, repeated)).rejects.toThrow("needs reconciliation");
    expect(repeated).not.toHaveBeenCalled();
    const read = vi.fn(async () => undefined);
    await store.reconcile(resumed, binding, read);
    expect(read).toHaveBeenCalledWith(key);
    expect(resumed.submission?.state).toBe("unknown");
    await store.reconcile(resumed, binding, async readKey => readKey === key ? receipt : undefined);
    const checked = await store.attach(lease.id, binding);
    expect(checked.submission).toMatchObject({ key, state: "resolved", result: { id: 21 } });
  } finally { await db.close(); }
});

test("an in-flight result may settle after connection replacement, but its old owner cannot change context", async () => {
  const db = asStorage(connect(":memory:")), store = new Conversations(db), binding = scope();
  let finish!: (value: ExecResult) => void, entered!: () => void;
  const running = new Promise<void>(resolve => { entered = resolve; });
  try {
    const lease = await store.attach("new", binding);
    const execution = store.execute(lease, binding, key, () => { entered(); return new Promise(resolve => { finish = resolve; }); });
    await running;
    const newer = await store.attach(lease.id, binding);
    expect(newer.submission?.state).toBe("sending");
    await expect(store.execute(newer, binding, "abcdef12345678901234", async () => receipt)).rejects.toThrow("needs reconciliation");
    finish(receipt); await execution;
    expect((await store.attach(lease.id, binding)).submission?.result?.id).toBe(21);
  } finally { await db.close(); }
});

test("bounded history rejects invalid persisted input rather than restoring arbitrary execution state", async () => {
  const db = asStorage(connect(":memory:")), store = new Conversations(db), binding = scope(), session = new Session();
  try {
    for (let i = 0; i < 30; i++) remember(session, "user", `${i}:` + "x".repeat(4000));
    const memory = snapshot(session);
    expect(memory.turns).toHaveLength(24);
    expect(memory.turns.every(turn => turn.text.length <= 3000)).toBe(true);
    const lease = await store.attach("new", binding);
    await store.save(lease, binding, memory);
    await db.run({ sqlite: "UPDATE voice_conversations SET memory='{\"version\":99}' WHERE id=?", postgres: "" }, [lease.id]);
    await expect(store.attach(lease.id, binding)).rejects.toThrow("context is invalid");
  } finally { await db.close(); }
});

test("a fault discussion offering a whole machine group survives a checkpoint and restore", () => {
  // Live crash: "press" offered all four presses; the persisted-state check allowed three and threw on socket close.
  const session = new Session(), presses = ["Drill Press 9", "Drill Press 19", "Hydraulic Press 4", "Hydraulic Press 14"];
  session.symptom = { symptom: "khatkhat aur oil tapak", noise: true, details: [], phase: "machine", scope: "s",
    machineGroup: "press", machineChoices: presses };
  const restored = new Session();
  restore(restored, snapshot(session));
  expect(restored.symptom?.machineChoices).toEqual(presses);
});

let app: App | undefined;
const sockets: WebSocket[] = [];
afterEach(async () => { for (const ws of sockets.splice(0)) ws.terminate(); await app?.close(); app = undefined; });
async function client(host: string, id = "new") {
  const ws = new WebSocket(`ws://${host}/ws?conversation=${id}`), inbox: Record<string, unknown>[] = [];
  sockets.push(ws);
  ws.on("message", data => inbox.push(JSON.parse(String(data))));
  const next = async (type: string) => {
    await vi.waitFor(() => expect(inbox.some(message => message.type === type)).toBe(true));
    return inbox.splice(inbox.findIndex(message => message.type === type), 1)[0];
  };
  await new Promise<void>((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
  return { ws, next };
}
async function serveConversation() {
  const db = connect(":memory:"), bridges: { session: Session; closed: boolean }[] = [];
  app = createApp({ cfg: defaultConfig(), conn: db, secondListener: null,
    bridgeFactory: (_cfg, chaukas, session, send: ToClient): Bridge => {
      const state = { session, closed: false }; bridges.push(state);
      return { start: async () => { send("event", { type: "ready" }); }, sendAudio() {},
        sendText(text) { remember(session, "user", text); remember(session, "assistant", "Was it continuous or intermittent?"); },
        close() { state.closed = true; chaukas.resetSession(session, "closed"); } };
    } });
  await new Promise<void>(resolve => app!.server.listen(0, "127.0.0.1", resolve));
  return { host: `127.0.0.1:${(app.server.address() as AddressInfo).port}`, db, bridges };
}

test("WS Pause saves before resetting; Resume restores the same conversation and explicit End removes it", async () => {
  const { host, db, bridges } = await serveConversation();
  try {
    const first = await client(host), metadata = await first.next("conversation");
    await first.next("ready");
    first.ws.send(JSON.stringify({ type: "text_input", text: "Press 14 is noisy." }));
    first.ws.send(JSON.stringify({ type: "pause_conversation" }));
    await first.next("conversation_paused");
    expect(bridges[0].closed).toBe(true);
    const resumed = await client(host, String(metadata.id)), restored = await resumed.next("conversation");
    expect(restored).toMatchObject({ id: metadata.id, resumed: true });
    expect(restored.turns).toEqual(expect.arrayContaining([{ role: "assistant", text: "Was it continuous or intermittent?", at: expect.any(Number) }]));
    expect(bridges[1].session.pending).toBeNull();
    const ended = await fetch(`http://${host}/api/v1/conversations/${metadata.id}/end`,
      { method: "POST", headers: { origin: `http://${host}` } });
    expect(ended.status).toBe(200);
    expect((await resumed.next("conversation_replaced")).message).toContain("microphone is paused");
    const rejected = await client(host, String(metadata.id));
    expect(await rejected.next("conversation_error")).toMatchObject({ code: "conversation_unavailable" });
  } finally { await app?.close(); app = undefined; db.close(); }
});

test("a replacement WS fences the old connection and a dropped socket retains its last context", async () => {
  const { host, db } = await serveConversation();
  try {
    const first = await client(host), metadata = await first.next("conversation"); await first.next("ready");
    const second = await client(host, String(metadata.id)); await second.next("ready");
    await first.next("conversation_replaced");
    second.ws.send(JSON.stringify({ type: "text_input", text: "The noise started five minutes ago." }));
    await vi.waitFor(() => expect(app!.chaukas).toBeDefined());
    await new Promise<void>(resolve => setTimeout(resolve, 20));
    second.ws.terminate();
    await vi.waitFor(() => expect(db.prepare("SELECT state FROM voice_conversations").get()?.state).toBe("paused"));
    const third = await client(host, String(metadata.id));
    expect((await third.next("conversation")).turns).toEqual(expect.arrayContaining([
      { role: "user", text: "The noise started five minutes ago.", at: expect.any(Number) },
    ]));
  } finally { await app?.close(); app = undefined; db.close(); }
});
