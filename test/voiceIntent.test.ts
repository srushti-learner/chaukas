import { expect, test } from "vitest";
import { voiceTurn, VoiceIntentError } from "../src/voiceIntent.js";
import { observeFault, type FaultDiscussion } from "../src/faultConversation.js";

test.each([
  ["पाच मिनिटां आधी, पण आवाज सतत नसतो", "पाच मिनिटां आधी", "आवाज सतत नसतो"],
  ["দুপুরের বিরতির পর থেকে, মাঝে থেমে যায়", "দুপুরের বিরতির পর থেকে", "মাঝে থেমে যায়"],
  ["Lunch ke baad se, beech mein bilkul chup ho jaata hai", "Lunch ke baad se", "beech mein bilkul chup ho jaata hai"],
])("semantic fault timing and frequency do not require a phrase match: %s", (text, onset, pattern) => {
  const turn = voiceTurn({ kind: "observation", purpose: "information", observations: { onset, pattern } }, text)!;
  const state: FaultDiscussion = { symptom: "unusual noise", description: "a flutter like paper",
    noise: true, phase: "onset", scope: "scope", details: [] };
  expect(observeFault(state, text, false, turn.observations)).toEqual({ accepted: true, timingOnly: false });
  expect(state).toMatchObject({ description: "a flutter like paper", onset, pattern });
  expect(state.onsetObservedAt).toBeGreaterThan(0);
  expect(state.details).toEqual(["a flutter like paper", onset, pattern]);
  const correction = voiceTurn({ kind: "observation", purpose: "information",
    observations: { onset: "Actually it began after the break." } }, "Actually it began after the break.")!;
  observeFault(state, "Actually it began after the break.", false, correction.observations);
  expect(state.details).toEqual(["a flutter like paper", "Actually it began after the break.", pattern]);
});

test.each([
  { kind: "observation", purpose: "information", observations: { onset: "five minutes ago" } },
  { kind: "observation", purpose: "information", observations: { onset: "काल रात्री" } },
  { kind: "observation", purpose: "information", observations: { diagnosis: "पाच मिनिटां आधी" } },
  { kind: "question", purpose: "information", fields: ["invented_field"] },
  { kind: "question", purpose: "information", reference: "another_tenant" },
  { kind: "execute", purpose: "information" },
  { kind: "question", purpose: "permission_to_write" },
  { kind: "question", purpose: "information", authorised: true },
])("invalid intent and non-current or translated observations are repairable: %j", value => {
  expect(() => voiceTurn(value, "पाच मिनिटां आधी")).toThrow(VoiceIntentError);
});

test("legacy callers stay compatible; a quoted unknown observation advances without inventing timing", () => {
  expect(voiceTurn(undefined, "old client")).toBeUndefined();
  const turn = voiceTurn({ kind: "observation", purpose: "information",
    observations: { onset: "मला आठवत नाही" } }, "मला आठवत नाही")!;
  const state: FaultDiscussion = { symptom: "noise", noise: true, phase: "onset", scope: "scope", details: [] };
  observeFault(state, "मला आठवत नाही", false, turn.observations);
  expect(state.onset).toBe("मला आठवत नाही");
  expect(state.description).toBeUndefined();
});

test("a timing answer to the onset question fills the onset even when the model calls it a description", () => {
  const state: FaultDiscussion = { symptom: "घरघराहट", description: "घरघराहट की आवाज़", noise: true,
    phase: "onset", scope: "scope", details: [] };
  expect(observeFault(state, "आज सुबह।", false, { description: "आज सुबह" })).toEqual({ accepted: true, timingOnly: true });
  expect(state).toMatchObject({ description: "घरघराहट की आवाज़", onset: "आज सुबह।" });
});
