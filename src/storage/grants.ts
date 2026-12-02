import type { Storage } from "../storage.js";

export async function grantRuntimeAccess(db: Storage, role: string): Promise<void> {
  if (db.dialect !== "postgres" || !/^[a-zA-Z0-9_.@-]{1,63}$/.test(role)) {
    throw new Error("An explicit PostgreSQL runtime IAM role is required.");
  }
  const identifier = `"${role}"`;
  await db.transaction(async tx => {
    await tx.run({ sqlite: "", postgres: "REVOKE ALL ON SCHEMA chaukas FROM PUBLIC" });
    await tx.run({ sqlite: "", postgres: `GRANT USAGE ON SCHEMA chaukas TO ${identifier}` });
    await tx.run({ sqlite: "", postgres: `GRANT SELECT,INSERT,UPDATE,DELETE ON
      machines,parts,aliases,work_orders,part_requests,approvals,audit,meta,cmms_scope,cmms_entities,
      cmms_submissions,cmms_operations,cmms_resource_claims,knowledge_assets,knowledge_documents,
      knowledge_local_vectors,knowledge_objects TO ${identifier}` });
    await tx.run({ sqlite: "", postgres: `GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA chaukas TO ${identifier}` });
    await tx.run({ sqlite: "", postgres: `REVOKE ALL ON schema_migrations,cloud_policy FROM ${identifier}` });
    await tx.run({ sqlite: "", postgres: `GRANT SELECT ON schema_migrations,cloud_policy TO ${identifier}` });
    await tx.run({ sqlite: "", postgres: `GRANT SELECT,INSERT,DELETE ON cloud_sessions TO ${identifier}` });
  });
}
