import assert from "node:assert/strict";
import pg from "pg";

export function mockMailClaims(t, jobs, eligible, { workspace, scheduled = false }) {
  const locked = new Set();
  return t.mock.method(pg.Pool.prototype, "connect", async () => {
    let selected;
    return {
      release() { if (selected) locked.delete(selected.id); },
      async query(sql, parameters) {
        if (sql === "begin" || sql === "commit" || sql === "rollback") return {};
        if (sql.startsWith("select id, kind, recipient, workspace_id,")) {
          assert.match(sql, /for update skip locked/);
          const allowed = eligible(sql, parameters);
          selected = jobs.find((job) => !locked.has(job.id) && ["queued", "retry"].includes(job.status) && allowed(job));
          if (!selected) return { rows: [] };
          locked.add(selected.id);
          return { rows: [{ ...selected, workspace_id: workspace, budget: "workspace" }] };
        }
        if (sql === "savepoint dispatch_budget") return {};
        if (sql.includes("insert into auth_limits")) {
          assert.ok(selected, "Only a selected delivery consumes dispatch budget");
          if (selected.kind === "invite" && parameters[0].startsWith("invite-delivery:")) {
            assert.deepEqual(parameters.slice(1), [900, 1]);
            return { rowCount: 1 };
          }
          if (parameters[0].startsWith("mail-dispatch:workspace:")) {
            assert.deepEqual(parameters, ["mail-dispatch:workspace:" + workspace, 60, scheduled ? 12 : 8]);
            return { rowCount: 1 };
          }
          if (parameters[0] === "mail-dispatch:workspace") {
            assert.deepEqual(parameters, ["mail-dispatch:workspace", 60, scheduled ? 18 : 12]);
            return { rowCount: 1 };
          }
          assert.deepEqual(parameters, ["mail-dispatch:total", 60, 30]);
          return { rowCount: 1 };
        }
        assert.match(sql, /^update outbox set status='sending'/);
        assert.equal(parameters[0], selected.id);
        selected.status = "sending";
        selected.attempts++;
        return { rows: [{ ...selected }] };
      },
    };
  });
}
