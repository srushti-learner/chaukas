import { createHash } from "node:crypto";
import { validateCloudIdentityPolicy } from "../cloudIdentity.js";
import type { Storage } from "../storage.js";

export async function installCloudPolicy(db: Storage, policy: string, expected: string): Promise<string> {
  if (db.dialect !== "postgres" || expected !== "absent" && !/^[a-f0-9]{64}$/.test(expected)) {
    throw new Error("PostgreSQL and an explicit expected policy version are required.");
  }
  validateCloudIdentityPolicy(policy);
  const version = createHash("sha256").update(policy).digest("hex");
  const result = expected === "absent"
    ? await db.run({ sqlite: "", postgres: "INSERT INTO cloud_policy(singleton,version,policy) VALUES(1,$1,$2) ON CONFLICT DO NOTHING" }, [version, policy])
    : await db.run({ sqlite: "", postgres: "UPDATE cloud_policy SET version=$1,policy=$2 WHERE singleton=1 AND version=$3" }, [version, policy, expected]);
  if (!result.changes) throw new Error("Concurrent identity policy change; inspect live policy/version before retrying.");
  return version;
}
