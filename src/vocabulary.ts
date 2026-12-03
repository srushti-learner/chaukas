import type { Db } from "./db.js";
import { asStorage, type Storage } from "./storage.js";
import type { AliasIndex } from "./resolve.js";
import { LANGUAGES } from "./language.js";
import { spokenEquipment } from "./readback.js";

type AliasRow = { kind: string; record_id: string; alias: string };
export function approvedVocabulary(db: Db, index: AliasIndex): string[];
export function approvedVocabulary(db: Storage, index: AliasIndex): Promise<string[]>;
export function approvedVocabulary(db: Db | Storage, index: AliasIndex): string[] | Promise<string[]>;
export function approvedVocabulary(db: Db | Storage, index: AliasIndex): string[] | Promise<string[]> {
  const sql = "SELECT kind,record_id,alias FROM aliases WHERE status='approved' ORDER BY kind,record_id,alias";
  if ("dialect" in db) return asStorage(db).all<AliasRow>({ sqlite: sql, postgres: sql }).then(rows => buildVocabulary(rows, index));
  return buildVocabulary(db.prepare(sql).all() as AliasRow[], index);
}
function buildVocabulary(rows: AliasRow[], index: AliasIndex): string[] {
  const records = new Set((["machine", "part"] as const).flatMap(kind =>
    index.options(kind).map(([id]) => `${kind}:${id}`)));
  const phrases = [
    ...index.options("machine").flatMap(([, label]) => [label, ...LANGUAGES.map(language => spokenEquipment(label, language))]),
    ...index.options("part").map(([, label]) => label),
    ...rows
      .filter(row => records.has(`${row.kind}:${row.record_id}`)).map(row => String(row.alias)),
  ];
  let characters = 0;
  return [...new Set(phrases)].filter(phrase => {
    if (!phrase || phrase.length > 120 || !/^[\p{L}\p{M}\p{N} _./-]+$/u.test(phrase) || characters + phrase.length > 5000) return false;
    characters += phrase.length;
    return true;
  }).slice(0, 64);
}
