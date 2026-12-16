import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import pg from "pg";

const server = new URL("../server/", import.meta.url).href;

test("a verified sender shares an invitation budget across workspaces", async (t) => {
  const actor = { uid: "sender", email: "sender@example.test", verified: true };
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith("@/server/")) return nextResolve(server + specifier.slice(9) + ".ts", context);
      if (specifier === "next/server") return nextResolve("next/server.js", context);
      const serverImport = context.parentURL?.startsWith(server) && specifier.startsWith("./");
      return nextResolve(serverImport ? specifier + ".ts" : specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === server + "auth.ts") {
        return {
          format: "module", shortCircuit: true,
          source: `export const sessionName = "fixture";
            export const sessionActor = (cookie) => cookie === "verified" ? ${JSON.stringify(actor)} : null;
            export const applyEmailAction = null, authenticate = null, endSession = null, requestEnrollment = null, resetEmail = null, sessionSeconds = 0;`,
        };
      }
      if (url === server + "errors.ts") {
        return {
          format: "module", shortCircuit: true,
          source: stripTypeScriptTypes(readFileSync(new URL(url), "utf8"), { mode: "transform" }),
        };
      }
      return nextLoad(url, context);
    },
  });
  t.after(() => hooks.deregister());
  const { sendInvite } = await import("../server/workspaces.ts");
  const { POST } = await import("../app/api/app/[...parts]/route.ts");
  const { NextRequest } = await import("next/server.js");

  process.env.DATABASE_URL = "postgresql://localhost/fixture";
  process.env.APP_ORIGIN = "https://assent.example.test";
  process.env.ASSENT_OUTBOX_SECRET = randomBytes(32).toString("hex");

  const budgets = new Map();
  const outbox = [];
  const invites = [];
  const member = (args) => ({ rows: [{ id: "member-" + args[0], role: "admin" }] });
  t.mock.method(pg.Pool.prototype, "query", async (sql, args) => {
    assert.match(sql, /^select id,email,name,role,active from members /);
    return member(args);
  });
  t.mock.method(pg.Pool.prototype, "connect", async () => ({
    release() {},
    async query(sql, args) {
      const statement = sql.trim();
      if (["begin", "commit", "rollback"].includes(statement)) return {};
      if (statement.startsWith("select * from workspaces")) return { rows: [{ id: args[0], name: args[0] }] };
      if (statement.startsWith("select id,email,name,role,active from members")) {
        return member(args);
      }
      if (statement.startsWith("select id from members")) return { rowCount: 0 };
      if (statement.startsWith("select id from invites")) return { rows: [] };
      if (statement.startsWith("insert into auth_limits")) {
        const [key, , max] = args;
        const count = budgets.get(key) ?? 0;
        if (count >= max) return { rowCount: 0 };
        budgets.set(key, count + 1);
        return { rowCount: 1 };
      }
      if (statement.startsWith("insert into invites")) {
        invites.push(args[2]);
        return { rowCount: 1 };
      }
      if (statement.startsWith("insert into outbox")) {
        outbox.push(args[4]);
        return { rowCount: 1 };
      }
      assert.fail("Unexpected database query: " + statement);
    },
  }));

  for (let index = 0; index < 10; index++) {
    await sendInvite("first", actor, { email: `recipient-${index}@example.test`, role: "employee" });
  }
  assert.equal(outbox.length, 10);

  const second = "d105a0c8-cccb-4b1d-9793-57182d811602";
  const parts = ["workspaces", second, "invites"];
  const email = "second-workspace@example.test";
  const response = await POST(new NextRequest(process.env.APP_ORIGIN + "/api/app/" + parts.join("/"), {
    method: "POST",
    headers: { Origin: process.env.APP_ORIGIN, Cookie: "fixture=verified", "Content-Type": "application/json" },
    body: JSON.stringify({ email, role: "employee" }),
  }), { params: Promise.resolve({ parts }) });
  assert.equal(response.status, 429);
  assert.equal(outbox.filter((recipient) => recipient === email).length, 0);
  assert.equal(invites.includes(email), false);
});
