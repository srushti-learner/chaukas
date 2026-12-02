import { expect, test } from "vitest";
import { connect } from "../src/db.js";
import { asStorage, bumpStorageVersion, readDataVersion } from "../src/storage.js";
import { Audit } from "../src/audit.js";
import { AliasIndex } from "../src/resolve.js";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { claimResources, releaseResources } from "../src/storage.js";

test("resource claims survive closing a database and roll back partial resource sets", async () => {
  const file = `.storage-contract-${randomUUID()}.sqlite`;
  let db = asStorage(connect(file));
  try {
    await db.run({ sqlite: "CREATE TABLE cmms_resource_claims(resource TEXT PRIMARY KEY,owner TEXT NOT NULL)", postgres: "" });
    await db.transaction(async tx => {
      expect(await claimResources(tx, "unknown-dispatch", ["asset:12", "part:25"])).toBe(true);
    });
    await db.close();
    db = asStorage(connect(file));
    await expect(db.transaction(async tx => {
      if (!await claimResources(tx, "new-dispatch", ["asset:11", "part:25"])) throw new Error("blocked");
    })).rejects.toThrow("blocked");
    expect(await db.all({
      sqlite: "SELECT resource FROM cmms_resource_claims ORDER BY resource", postgres: "",
    })).toEqual([{ resource: "asset:12" }, { resource: "part:25" }]);
    await releaseResources(db, "unknown-dispatch");
    await db.transaction(async tx => {
      expect(await claimResources(tx, "verified-next-request", ["asset:11", "part:25"])).toBe(true);
    });
  } finally {
    await db.close();
    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${file}${suffix}`, { force: true });
  }
});

test("SQLite adapters share transaction ownership and roll back all asynchronous work", async () => {
  const raw = connect(), db = asStorage(raw);
  expect(asStorage(raw)).toBe(db);
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const transaction = db.transaction(async tx => {
    await tx.run({ sqlite: "INSERT INTO machines(id,name) VALUES(?,?)", postgres: "" }, ["rollback", "Hidden"]);
    entered();
    await wait;
    await bumpStorageVersion(tx);
    throw new Error("rollback");
  });
  await started;
  let readCompleted = false;
  const read = asStorage(raw).all({ sqlite: "SELECT id FROM machines", postgres: "" }).then(rows => {
    readCompleted = true;
    return rows;
  });
  await Promise.resolve();
  expect(readCompleted).toBe(false);
  release();
  await expect(transaction).rejects.toThrow("rollback");
  expect(await read).toEqual([]);
  expect(await readDataVersion(db)).toBe("1");
  await db.close();
});

test("audit is durably observable after awaiting log", async () => {
  const db = asStorage(connect()), audit = new Audit(db);
  await Promise.all([
    audit.log("turn", "proposed", { record: "machine" }),
    audit.log("turn", "refused"),
  ]);
  expect((await audit.forTurn("turn")).map(row => [row.kind, row.payload])).toEqual([
    ["proposed", { record: "machine" }], ["refused", {}],
  ]);
  await db.close();
});

test("missing master-data version fails explicitly instead of trusting a stale registry snapshot", async () => {
  const db = asStorage(connect());
  try {
    await db.run({ sqlite: "DELETE FROM meta WHERE key='data_version'", postgres: "" });
    await expect(readDataVersion(db)).rejects.toThrow("Missing or invalid storage data version");
  } finally { await db.close(); }
});

test("async alias snapshots retain scope on refresh and replace only after a complete load", async () => {
  const raw = connect(), db = asStorage(raw);
  raw.exec(`INSERT INTO machines(id,name) VALUES('allowed','Scoped press'),('other','Other press');
    INSERT INTO aliases(kind,record_id,alias) VALUES('machine','allowed','Scoped press'),('machine','other','Other press');`);
  const index = await AliasIndex.fromStorage(db);
  index.setScope(["allowed"]);
  expect(index.options("machine")).toEqual([["allowed", "Scoped press"]]);
  expect(index.resolve("machine", "Other press").status).not.toBe("resolved");
  expect(index.aliasesFor("machine", "allowed")).toEqual(["Scoped press"]);
  await db.transaction(async tx => {
    await tx.run({ sqlite: "UPDATE machines SET name=? WHERE id=?", postgres: "" }, ["Revised press", "allowed"]);
    await tx.run({ sqlite: "INSERT INTO aliases(kind,record_id,alias) VALUES('machine',?,?)", postgres: "" }, ["allowed", "Revised press"]);
    await bumpStorageVersion(tx);
  });
  expect(await index.refreshFromStorage(db)).toBe(true);
  expect(index.options("machine")).toEqual([["allowed", "Revised press"]]);
  expect(await index.refreshFromStorage(db)).toBe(false);
  raw.exec("DROP TABLE aliases");
  await bumpStorageVersion(db);
  await expect(index.refreshFromStorage(db)).rejects.toThrow();
  expect(index.options("machine")).toEqual([["allowed", "Revised press"]]);
  index.setScope(["allowed", "other"]);
  expect(index.options("machine")).toHaveLength(2);
  await db.close();
});
