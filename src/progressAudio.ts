import { Modality, type GoogleGenAI } from "@google/genai";
import type { Config } from "./config.js";
import { connectLive } from "./modelUsage.js";

/** Separate no-microphone session: one approved tool response, never a partial operational result. */
export async function nativeProgressAudio(client: GoogleGenAI, cfg: Config, text: string, signal: AbortSignal, location?: string): Promise<Buffer> {
  signal.throwIfAborted();
  const abort = AbortSignal.any([signal, AbortSignal.timeout(12000)]);
  let live: Awaited<ReturnType<typeof client.live.connect>> | undefined;
  let approved = false, complete = false, failed = false, transcript = "";
  const audio: Buffer[] = [];
  let bytes = 0;
  let resolve!: (data: Buffer) => void, reject!: (error: Error) => void;
  const result = new Promise<Buffer>((yes, no) => { resolve = yes; reject = no; });
  // Install a rejection handler before connect can fail/abort.
  void result.catch(() => {});
  const fail = () => { failed = true; reject(new Error("Native progress audio was cancelled or unavailable.")); };
  abort.addEventListener("abort", fail, { once: true });
  try {
    const connecting = connectLive(client, {
      model: cfg.liveModel,
      config: { responseModalities: [Modality.AUDIO], outputAudioTranscription: {},
        systemInstruction: `This is a server-authored progress announcement, not worker speech. Call announce_progress once. Say only its approved say text exactly. No plant actions, questions, confirmation or other tools exist here. Delivery: ${cfg.voiceStyle === "steady" ? "calm and even" : "calm and conversational"}, normal pace.`,
        tools: [{ functionDeclarations: [{ name: "announce_progress", parametersJsonSchema: { type: "object", properties: {} } }] }],
        ...(cfg.voice ? { speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: cfg.voice } } } } : {}) },
      callbacks: {
        onmessage: message => {
          if (abort.aborted || complete) return;
          for (const call of message.toolCall?.functionCalls ?? []) {
            if (approved || call.name !== "announce_progress" || !live) { fail(); return; }
            approved = true;
            live.sendToolResponse({ functionResponses: [{ id: call.id, name: call.name, response: { status: "progress", say: text } }] });
          }
          const sc = message.serverContent;
          if (sc?.interrupted) { fail(); return; }
          for (const part of sc?.modelTurn?.parts ?? []) {
            if (!part.inlineData?.data) continue;
            if (!approved) { fail(); return; }
            const chunk = Buffer.from(part.inlineData.data, "base64");
            bytes += chunk.length;
            if (bytes > 480000) { fail(); return; }
            audio.push(chunk);
          }
          if (approved && sc?.outputTranscription?.text) transcript += sc.outputTranscription.text;
          if (sc?.turnComplete && bytes) {
            const normalize = (value: string) => value.normalize("NFKC").replace(/[^\p{L}\p{M}\p{N}]/gu, "");
            if (normalize(transcript) !== normalize(text)) { fail(); return; }
            complete = true; resolve(Buffer.concat(audio));
          }
        },
        onerror: fail,
        onclose: () => { if (!complete) fail(); },
      },
    }, "progress_audio", abort, location);
    void connecting.then(session => { if (abort.aborted || failed) session.close(); }, () => {});
    live = await Promise.race([connecting, result.then((): never => { throw new Error("Unexpected progress before connection."); })]);
    abort.throwIfAborted();
    live.sendClientContent({ turns: [{ role: "user", parts: [{ text: "Call announce_progress and read its approved text only." }] }], turnComplete: true });
    return await result;
  } finally {
    abort.removeEventListener("abort", fail);
    live?.close();
  }
}
