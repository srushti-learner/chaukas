/**
 * The synthetic plant registry as the benchmark sees it, plus a deliberately simple, SUT-independent way to
 * recognise a machine named in a spoken reply (English or Hindi). The checks must not reuse the app's own
 * normaliser or resolver, or the benchmark would share the bugs it is meant to find.
 */
import { MACHINES } from "../../../src/seed.js";

export interface MachineInfo {
  id: string;
  label: string;
  type: string;
}

export const REGISTRY: readonly MachineInfo[] = MACHINES.map(([id, label, , type]) => ({ id, label, type }));
const BY_ID = new Map(REGISTRY.map(machine => [machine.id, machine]));
const BY_LABEL = new Map(REGISTRY.map(machine => [fold(machine.label), machine]));

/** Words a reply may use for each machine type, in English and Devanagari spellings. */
const TYPE_WORDS: Record<string, readonly string[]> = {
  press: ["hydraulic press", "हाइड्रोलिक प्रेस", "हाइड्रॉलिक प्रेस", "press", "प्रेस"],
  lathe: ["lathe", "लेथ", "लैथ"],
  cnc: ["cnc", "सीएनसी", "mill", "मिल"],
  compressor: ["compressor", "कंप्रेसर", "कम्प्रेसर", "कॉम्प्रेसर", "कंप्रैसर"],
  conveyor: ["conveyor", "कन्वेयर", "कनवेयर", "कन्वेयर"],
  boiler: ["boiler", "बॉयलर", "बोइलर", "बायलर"],
  grinder: ["grinder", "ग्राइंडर"],
  drill: ["drill", "ड्रिल"],
  cooling: ["cooling tower", "कूलिंग टावर", "कूलिंग टॉवर", "cooling"],
  packing: ["packing", "पैकिंग"],
  forklift: ["forklift", "फोर्कलिफ्ट", "फ़ोर्कलिफ्ट", "फोर्क लिफ्ट"],
};

/** Hindi number words for the numbers used in machine names. */
const HINDI_NUMBERS: Record<string, readonly string[]> = {
  "1": ["एक"], "2": ["दो"], "3": ["तीन"], "4": ["चार"], "5": ["पांच", "पाँच"], "7": ["सात"], "9": ["नौ"],
  "12": ["बारह"], "13": ["तेरह"], "14": ["चौदह"], "15": ["पंद्रह", "पन्द्रह"], "17": ["सत्रह"], "19": ["उन्नीस"],
};

/** Lower-case, NFKC, Devanagari digits to ASCII, punctuation to spaces. */
export function fold(text: string): string {
  return text.normalize("NFKC")
    .replace(/[०-९]/gu, digit => String(digit.charCodeAt(0) - 0x0966))
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function machineById(id: string): MachineInfo | undefined {
  return BY_ID.get(id);
}

/** Exact registry label (case/spacing-insensitive) to id. */
export function machineIdForLabel(label: string | undefined | null): string | null {
  if (!label) return null;
  return BY_LABEL.get(fold(label))?.id ?? null;
}

function machineSuffix(label: string): string {
  return label.split(" ").at(-1) ?? "";
}

/** True when the spoken reply names this machine: its type word together with its number or letter. */
export function mentionsMachine(reply: string, id: string): boolean {
  const machine = BY_ID.get(id);
  if (!machine) return false;
  const text = ` ${fold(reply)} `;
  if (text.includes(` ${fold(machine.label)} `)) return true;
  const types = TYPE_WORDS[machine.type] ?? [machine.type];
  const suffix = machineSuffix(machine.label);
  const numberForms = [suffix, ...(HINDI_NUMBERS[suffix] ?? []), ...(/^[ab]$/i.test(suffix) ? [suffix === "A" ? "ए" : "बी"] : [])]
    .map(fold);
  return types.some(type => numberForms.some(number => {
    const pattern = new RegExp(`(?:^|\\s)${escape(fold(type))}(?:\\s+\\S+){0,2}?\\s+${escape(number)}(?:\\s|$)`, "u");
    return pattern.test(text);
  }));
}

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
