import { FinishReason } from "@google/genai";
import { expect, test, vi } from "vitest";
import { groundedAnswerer } from "../src/groundedAnswer.js";
import type { Citation } from "../src/knowledge.js";
import { DEFAULT_NUMBER_SPEECH } from "../src/numberSpeech.js";

function evidence(...quotes: string[]): Citation[] {
  return quotes.map((quote, index) => ({ chunk_id: `chunk-${index}`, document_id: "approved-manual", revision: "2",
    title: "Approved manual", page_start: index + 1, page_end: index + 1, source_ref: "local", source: "approved", quote }));
}
function provider(body: unknown, finishReason = FinishReason.STOP) {
  const generate = vi.fn(async (_request: Record<string, unknown>) => ({ text: JSON.stringify(body), candidates: [{ finishReason }] }));
  return { generate, answer: groundedAnswerer({ models: { generateContent: generate } } as never, "offline-test-model") };
}
const claim = (answer: string, references = [0], numbers: { role: string; value: string }[] = []) =>
  ({ answer, evidence: references, numbers });
const signal = () => new AbortController().signal;

test("synthesises multiple approved excerpts without sending full source metadata or another translation", async () => {
  const { answer, generate } = provider({ status: "answer", claims: [
    claim("The label is in the blue folder."), claim("The directory is in the cabinet.", [1]),
  ] });
  expect(await answer("Where can I find the label and directory?", evidence("The label is in the blue folder.",
    "The directory is in the cabinet."), "en", signal(), DEFAULT_NUMBER_SPEECH)).toEqual({
    status: "answer", text: "The label is in the blue folder. The directory is in the cabinet.", evidence: [0, 1],
  });
  expect(generate).toHaveBeenCalledTimes(1);
  const request = generate.mock.calls[0]![0];
  expect(JSON.stringify(request)).not.toContain("approved-manual");
  expect(request).toMatchObject({ config: { httpOptions: { retryOptions: { attempts: 1 } }, candidateCount: 1 } });
});

test("native recorded technical information is not blocked by mentioning pressure or repair", async () => {
  const { answer } = provider({ status: "answer",
    claims: [claim("नोंदीनुसार दाब __NUMBER_0__ बार होता.", [0], [{ role: "quantity", value: "25" }])] });
  const result = await answer("दर्ज दाब किती होता?", evidence("Recorded pressure was 25 bar."), "mr", signal(), DEFAULT_NUMBER_SPEECH);
  expect(result).toMatchObject({ status: "answer", evidence: [0] });
  expect(result.text).not.toContain("__NUMBER_");
});

test.each([
  claim("The value is __NUMBER_0__.", [0], [{ role: "quantity", value: "26" }]),
  claim("The value is __NUMBER_0__.", [0], [{ role: "quantity", value: "5" }]),
  claim("The value is __NUMBER_0__.", [0], [{ role: "quantity", value: "25" }]),
  claim("The label is blue.", [2]),
  claim("The label is blue.", []),
  claim("The label is 25."),
  claim("The label is twenty five."),
  claim("Adjust the pressure valve to the right."),
  claim("नीले फोल्डर में लेबल है।"),
])("rejects altered values, uncited claims, instructions and incorrect-language speech: %j", async candidate => {
  const { answer } = provider({ status: "answer", claims: [candidate] });
  await expect(answer("What was recorded?", evidence("The recorded value was -25.5 bar."), "en", signal(), DEFAULT_NUMBER_SPEECH)).rejects.toThrow();
});

test.each(["insufficient", "conflict", "blocked"] as const)("preserves an honest %s result without manufacturing an answer", async status => {
  const { answer } = provider({ status, claims: [] });
  expect(await answer("Explain the record", evidence("Approved information."), "en", signal(), DEFAULT_NUMBER_SPEECH))
    .toEqual({ status, text: "", evidence: [] });
  await expect(provider({ status, claims: [claim("A claim.")] }).answer("Explain", evidence("Approved information."),
    "en", signal(), DEFAULT_NUMBER_SPEECH)).rejects.toThrow("abstention");
});

test("unfinished, cancelled and throttled generation never becomes a successful answer", async () => {
  const source = evidence("The label is blue.");
  await expect(provider({ status: "answer", claims: [claim("The label is blue.")] }, FinishReason.MAX_TOKENS)
    .answer("Label?", source, "en", signal(), DEFAULT_NUMBER_SPEECH)).rejects.toThrow("finish");
  const abort = new AbortController(); abort.abort();
  const cancelled = provider({ status: "answer", claims: [claim("The label is blue.")] });
  await expect(cancelled.answer("Label?", source, "en", abort.signal, DEFAULT_NUMBER_SPEECH)).rejects.toThrow();
  expect(cancelled.generate).not.toHaveBeenCalled();
  const generate = vi.fn(async () => { throw new Error("429 throttled"); });
  await expect(groundedAnswerer({ models: { generateContent: generate } } as never, "offline")
    ("Label?", source, "en", signal(), DEFAULT_NUMBER_SPEECH)).rejects.toThrow("429");
  expect(generate).toHaveBeenCalledTimes(1);
});
