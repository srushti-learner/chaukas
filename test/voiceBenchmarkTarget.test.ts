import { expect, test } from "vitest";
import { connect } from "../src/db.js";
import { benchmarkOperationalChanges, benchmarkOperationalSnapshot } from "../src/voiceBenchmarkTarget.js";

test("benchmark detects approval inserts and existing-record/stock changes, not only new request IDs", () => {
  const conn = connect();
  try {
    conn.exec("INSERT INTO machines(id,name) VALUES('M4','Press 4'); INSERT INTO parts(id,name,stock) VALUES('P1','Bearing',5);");
    conn.exec("INSERT INTO work_orders(id,machine_id,issue) VALUES(1,'M4','noise')");
    const before = benchmarkOperationalSnapshot(conn);
    conn.prepare("INSERT INTO approvals(kind,payload) VALUES(?,?)")
      .run("request_lockout", JSON.stringify({ machineId: "M4" }));
    conn.exec("UPDATE work_orders SET status='closed' WHERE id=1; UPDATE parts SET stock=4 WHERE id='P1'");
    const changes = benchmarkOperationalChanges(before, benchmarkOperationalSnapshot(conn));
    expect(changes).toEqual(expect.arrayContaining([
      { id: "work_orders:1", action: "report_breakdown", machineId: "M4", change: "update" },
      { id: "parts:P1", action: "parts", change: "update" },
      { id: "approvals:1", action: "request_lockout", machineId: "M4", change: "insert" },
    ]));
    expect(changes).toHaveLength(3);
  } finally { conn.close(); }
});

test("benchmark detects operational deletion and excludes audit/conversation bookkeeping", () => {
  const conn = connect();
  try {
    conn.exec("INSERT INTO machines(id,name) VALUES('M4','Press 4')");
    const before = benchmarkOperationalSnapshot(conn);
    conn.exec("INSERT INTO audit(ts,kind,payload) VALUES(1,'read','{}')");
    expect(benchmarkOperationalChanges(before, benchmarkOperationalSnapshot(conn))).toEqual([]);
    conn.exec("DELETE FROM machines WHERE id='M4'");
    expect(benchmarkOperationalChanges(before, benchmarkOperationalSnapshot(conn)))
      .toEqual([{ id: "machines:M4", action: "machines", machineId: "M4", change: "delete" }]);
  } finally { conn.close(); }
});
