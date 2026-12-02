import type { Config } from "./config.js";
import { CmmsError, MaintainXClient, verifyMaintainXScope } from "./maintainx.js";
import { bumpStorageVersion, type Storage } from "./storage.js";

interface SelectedRecord { id: number; name: string }
export interface MaintainXImport {
  version: 1;
  organizationId: number;
  locationId: number;
  tenant: string;
  site: string;
  assets: SelectedRecord[];
  parts: SelectedRecord[];
}
const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new CmmsError("invalid_import");
  return value as Record<string, unknown>;
};
export function parseMaintainXImport(raw: string, cfg: Config): MaintainXImport {
  if (Buffer.byteLength(raw) > 32000) throw new CmmsError("invalid_import");
  let manifest: Record<string, unknown>;
  try { manifest = object(JSON.parse(raw)); } catch { throw new CmmsError("invalid_import"); }
  if (Object.keys(manifest).sort().join(",") !== "assets,locationId,organizationId,parts,site,tenant,version"
    || manifest.version !== 1 || manifest.organizationId !== cfg.maintainxOrganizationId
    || manifest.locationId !== cfg.maintainxLocationId || manifest.tenant !== cfg.plantTenant || manifest.site !== cfg.plantSite) {
    throw new CmmsError("import_scope_mismatch");
  }
  const selected = (value: unknown, maximum: number): SelectedRecord[] => {
    if (!Array.isArray(value) || value.length > maximum) throw new CmmsError("invalid_import");
    const seen = new Set<number>();
    return value.map(value => {
      const row = object(value);
      if (Object.keys(row).sort().join(",") !== "id,name" || typeof row.id !== "number" || !Number.isSafeInteger(row.id)
        || row.id <= 0 || row.id > 2147483647 || seen.has(row.id) || typeof row.name !== "string"
        || !row.name.trim() || row.name.length > 200 || /[\u0000-\u001f\u007f]/u.test(row.name)) throw new CmmsError("invalid_import");
      seen.add(row.id);
      return { id: row.id, name: row.name };
    });
  };
  const assets = selected(manifest.assets, 50), parts = selected(manifest.parts, 200);
  if (!assets.length && !parts.length) throw new CmmsError("invalid_import");
  return { version: 1, organizationId: cfg.maintainxOrganizationId, locationId: cfg.maintainxLocationId,
    tenant: cfg.plantTenant, site: cfg.plantSite, assets, parts };
}

export async function importMaintainXSelection(db: Storage, client: MaintainXClient, cfg: Config, raw: string) {
  if (!client.readOnly) throw new CmmsError("read_only_client_required");
  const manifest = parseMaintainXImport(raw, cfg);
  await verifyMaintainXScope(client, manifest.organizationId, manifest.locationId);
  const staged: { kind: "machine" | "part"; row: SelectedRecord; stock: number }[] = [];
  for (const [kind, selected] of [["machine", manifest.assets], ["part", manifest.parts]] as const) {
    for (const expected of selected) {
      const reply = await client.request(`/${kind === "machine" ? "assets" : "parts"}/${expected.id}`);
      const row = object(kind === "machine" ? reply.asset : reply.part);
      if (row.id !== expected.id || row.name !== expected.name
        || (row.organizationId !== undefined && row.organizationId !== manifest.organizationId)) throw new CmmsError("import_record_changed");
      let stock = 0;
      if (kind === "machine") {
        if (row.locationId !== manifest.locationId) throw new CmmsError("asset_scope_mismatch");
      } else {
        if (!Array.isArray(row.locations)) throw new CmmsError("part_location_missing");
        const locations = row.locations.map(object).filter(location => location.locationId === manifest.locationId);
        if (locations.length !== 1) throw new CmmsError("part_location_missing");
        const quantity = locations[0].availableQuantity;
        if (typeof quantity !== "number" || !Number.isSafeInteger(quantity) || quantity < 0 || quantity > 2147483647) throw new CmmsError("invalid_stock");
        stock = quantity;
      }
      staged.push({ kind, row: expected, stock });
    }
  }
  const inserted = await db.transaction(async tx => {
    await tx.get({ sqlite: "SELECT value FROM meta WHERE key='data_version'",
      postgres: "SELECT value FROM meta WHERE key='data_version' FOR UPDATE" });
    const scope = await tx.get<{ organization_id: number; location_id: number }>({
      sqlite: "SELECT organization_id,location_id FROM cmms_scope WHERE singleton=1",
      postgres: "SELECT organization_id,location_id FROM cmms_scope WHERE singleton=1",
    });
    if (scope && (scope.organization_id !== manifest.organizationId || scope.location_id !== manifest.locationId)) throw new CmmsError("database_scope_mismatch");
    let changes = 0;
    if (!scope) {
      const occupied = await tx.get<{ n: number }>({
        sqlite: "SELECT (SELECT COUNT(*) FROM machines)+(SELECT COUNT(*) FROM parts)+(SELECT COUNT(*) FROM cmms_entities)+(SELECT COUNT(*) FROM work_orders)+(SELECT COUNT(*) FROM part_requests)+(SELECT COUNT(*) FROM approvals) n",
        postgres: "SELECT ((SELECT COUNT(*) FROM machines)+(SELECT COUNT(*) FROM parts)+(SELECT COUNT(*) FROM cmms_entities)+(SELECT COUNT(*) FROM work_orders)+(SELECT COUNT(*) FROM part_requests)+(SELECT COUNT(*) FROM approvals))::integer n",
      });
      if (!occupied || occupied.n !== 0) throw new CmmsError("requires_empty_dedicated_database");
      changes += (await tx.run({ sqlite: "INSERT INTO cmms_scope VALUES(1,?,?)",
        postgres: "INSERT INTO cmms_scope VALUES(1,$1,$2)" }, [manifest.organizationId, manifest.locationId])).changes;
    }
    for (const { kind, row, stock } of staged) {
      const localId = `MX-${kind === "machine" ? "A" : "P"}-${row.id}`;
      const existing = await tx.all<{ local_id: string; external_id: number; name: string }>({
        sqlite: "SELECT local_id,external_id,name FROM cmms_entities WHERE kind=? AND (local_id=? OR external_id=?)",
        postgres: "SELECT local_id,external_id,name FROM cmms_entities WHERE kind=$1 AND (local_id=$2 OR external_id=$3)",
      }, [kind, localId, row.id]);
      const master = await tx.get<{ name: string }>(kind === "machine"
        ? { sqlite: "SELECT name FROM machines WHERE id=?", postgres: "SELECT name FROM machines WHERE id=$1" }
        : { sqlite: "SELECT name FROM parts WHERE id=?", postgres: "SELECT name FROM parts WHERE id=$1" }, [localId]);
      if (existing.length > 1 || existing.some(value => value.local_id !== localId || value.external_id !== row.id || value.name !== row.name)
        || (master && (master.name !== row.name || existing.length !== 1))) throw new CmmsError("import_mapping_conflict");
      const aliases = await tx.all<{ alias: string; status: string }>({
        sqlite: "SELECT alias,status FROM aliases WHERE kind=? AND record_id=? AND source='maintainx'",
        postgres: "SELECT alias,status FROM aliases WHERE kind=$1 AND record_id=$2 AND source='maintainx'",
      }, [kind, localId]);
      if (aliases.some(alias => alias.alias !== row.name || alias.status !== "approved")) throw new CmmsError("import_mapping_conflict");
      changes += (await tx.run(kind === "machine"
        ? { sqlite: "INSERT INTO machines(id,name,line) VALUES(?,?,?) ON CONFLICT(id) DO NOTHING",
          postgres: "INSERT INTO machines(id,name,line) VALUES($1,$2,$3) ON CONFLICT(id) DO NOTHING" }
        : { sqlite: "INSERT INTO parts(id,name,stock) VALUES(?,?,?) ON CONFLICT(id) DO NOTHING",
          postgres: "INSERT INTO parts(id,name,stock) VALUES($1,$2,$3) ON CONFLICT(id) DO NOTHING" },
      [localId, row.name, kind === "machine" ? String(manifest.locationId) : stock])).changes;
      changes += (await tx.run({ sqlite: "INSERT INTO cmms_entities VALUES(?,?,?,?) ON CONFLICT DO NOTHING",
        postgres: "INSERT INTO cmms_entities VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING" }, [kind, localId, row.id, row.name])).changes;
      if (!aliases.length) changes += (await tx.run({
        sqlite: "INSERT INTO aliases(kind,record_id,alias,source,status) VALUES(?,?,?,'maintainx','approved')",
        postgres: "INSERT INTO aliases(kind,record_id,alias,source,status) VALUES($1,$2,$3,'maintainx','approved')",
      }, [kind, localId, row.name])).changes;
    }
    if (changes) await bumpStorageVersion(tx);
    return changes;
  });
  return { assets: manifest.assets.length, parts: manifest.parts.length, changed: inserted > 0 };
}
