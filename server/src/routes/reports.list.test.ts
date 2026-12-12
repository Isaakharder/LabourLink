import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { AddressInfo } from "node:net";
import express from "express";
import cookieParser from "cookie-parser";
import { pool } from "../db";
import { signSession } from "../middleware/auth";
import reportsRouter from "./reports";

async function main() {
  const app = express();
  app.use(cookieParser());
  app.use("/api/reports", reportsRouter);
  const server = app.listen(0, "127.0.0.1");
  const admin = randomUUID();
  const ids = Array.from({ length: 4 }, () => randomUUID()).sort();
  const [first, second, oldest, last] = ids;
  try {
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    await pool.query(
      `insert into employees (id, first_name, last_name, email, security_role_id, team_role_id, settings_pin_hash, is_active)
       select $1, 'QA', 'Reports', $2, s.id, t.id, 'unused', true
       from security_roles s cross join team_roles t
       where s.name = 'Administrator' and t.name = 'Team Member'`,
      [admin, `${admin}@test.local`]
    );
    const token = signSession({ id: admin, firstName: "QA", lastName: "Reports", securityRole: "Administrator", teamRole: "Team Member" });
    await pool.query(
      `insert into saved_reports (id, name, report_type, created_by, created_at, updated_at) values
       ($1, 'Zebra', 'payroll', $5, '2024-01-01', '2025-05-01'),
       ($2, 'alpha', 'payroll', $5, '2024-02-01', '2025-04-01'),
       ($3, 'alpha', 'payroll', $5, '2024-02-01', '2025-03-01'),
       ($4, 'Alpha', 'payroll', $5, '2024-01-01', '2025-02-01')`,
      [last, second, first, oldest, admin]
    );
    async function list() {
      const response = await fetch(`http://127.0.0.1:${port}/api/reports`, {
        headers: { Cookie: `labourlink_session=${token}` },
      });
      assert.equal(response.status, 200);
      const { reports } = await response.json() as { reports: { id: string }[] };
      return reports.map(({ id }) => id).filter(id => ids.includes(id));
    }
    assert.deepEqual(await list(), [oldest, first, second, last]);
    await pool.query("update saved_reports set updated_at = now() where id = $1", [second]);
    assert.deepEqual(await list(), [oldest, first, second, last]);
    await pool.query("update saved_reports set name = 'Aardvark' where id = $1", [last]);
    assert.deepEqual(await list(), [last, oldest, first, second]);
  } finally {
    server.close();
    await pool.query("delete from saved_reports where created_by = $1", [admin]);
    await pool.query("delete from employees where id = $1", [admin]);
  }
}

main().finally(() => pool.end());
