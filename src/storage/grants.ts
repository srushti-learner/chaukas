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
      knowledge_local_vectors,knowledge_objects,voice_conversations TO ${identifier}` });
    await tx.run({ sqlite: "", postgres: `GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA chaukas TO ${identifier}` });
    await tx.run({ sqlite: "", postgres: `REVOKE ALL ON schema_migrations,cloud_policy FROM ${identifier}` });
    await tx.run({ sqlite: "", postgres: `GRANT SELECT ON schema_migrations,cloud_policy TO ${identifier}` });
    await tx.run({ sqlite: "", postgres: `GRANT SELECT,INSERT,DELETE ON cloud_sessions TO ${identifier}` });
    await tx.run({ sqlite: "", postgres: `GRANT SELECT ON plant_access TO ${identifier}` });
    await tx.run({ sqlite: "", postgres: `GRANT SELECT,UPDATE ON plant_guard TO ${identifier}` });
    await tx.run({ sqlite: "", postgres: `GRANT SELECT,INSERT,UPDATE ON plant_members,plant_requests,plant_cmms_dispatch TO ${identifier}` });
    await tx.run({ sqlite: "", postgres: `GRANT SELECT,INSERT ON plant_investigations TO ${identifier}` });
    await tx.run({ sqlite: "", postgres: `GRANT SELECT ON plant_admissions TO ${identifier}` });
    await tx.run({ sqlite: "", postgres: `GRANT INSERT(email,desired_version,updated_at),
      UPDATE(desired_version,updated_at,dispatch_error) ON plant_admissions TO ${identifier}` });
  });
}

export async function grantAdmissionAccess(db: Storage, role: string): Promise<void> {
  if (db.dialect !== "postgres" || !/^[a-zA-Z0-9_.@-]{1,63}$/.test(role)) throw new Error("An explicit admission IAM database role is required.");
  const identifier = `"${role}"`;
  await db.transaction(async tx => {
    await tx.run({ sqlite: "", postgres: `GRANT USAGE ON SCHEMA chaukas TO ${identifier}` });
    await tx.run({ sqlite: "", postgres: `GRANT SELECT ON schema_migrations,plant_members,plant_admissions TO ${identifier}` });
    await tx.run({ sqlite: "", postgres: `GRANT UPDATE(applied_version,state,error,managed,mutation_token,updated_at) ON plant_admissions TO ${identifier}` });
  });
}
