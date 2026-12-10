import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SESv2Client } from "@aws-sdk/client-sesv2";
import { NextRequest } from "next/server.js";
import pg from "pg";

const root = new URL("../", import.meta.url);
const route = new URL("app/api/app/[...parts]/route.ts", root).href;
const routePath = fileURLToPath(route);
const server = new URL("server/", root).href;
const sessionFixture = `
  export const sessionName = "session", sessionSeconds = 1;
  export const sessionActor = (cookie) => cookie === "member"
    ? { uid: "member", email: "member@example.test", verified: true } : null;
  export const applyEmailAction = undefined, authenticate = undefined, endSession = undefined, resetEmail = undefined;
`;

function isWorkspaceRoute(url) {
  // Node may percent-encode the brackets in the catch-all route's file URL.
  return url?.startsWith("file:") && fileURLToPath(url) === routePath;
}

test("workspace GET leaves due mail queued for the administrator drain", async (t) => {
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (isWorkspaceRoute(context.parentURL)) {
        if (specifier === "next/server") return nextResolve("next/server.js", context);
        if (specifier === "@/server/auth") {
          return nextResolve(`data:text/javascript,${encodeURIComponent(sessionFixture)}`, context);
        }
        if (specifier.startsWith("@/server/")) {
          return nextResolve(new URL(specifier.slice(2) + ".ts", root).href, context);
        }
      }
      if (context.parentURL?.startsWith(server) && /^\.\/[\w-]+$/.test(specifier)) {
        return nextResolve(specifier + ".ts", context);
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (isWorkspaceRoute(url) || (url.startsWith(server) && url.endsWith(".ts"))) {
        const source = stripTypeScriptTypes(readFileSync(new URL(url), "utf8"), { mode: "transform" });
        return { format: "module", source, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
  t.after(() => hooks.deregister());
  const { GET, POST } = await import(route);
  const { queueMail } = await import(server + "mail.ts");

  const origin = "https://app.example.test";
  for (const [key, value] of Object.entries({
    APP_ORIGIN: origin,
    DATABASE_URL: "postgresql:///fixture",
    ASSENT_OUTBOX_SECRET: randomUUID(),
    NEANDER_EMAIL_FROM: "sender@example.test",
    AWS_SES_CONFIGURATION_SET: "fixture",
    AWS_REGION: "us-east-1",
  })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }

  const workspace = randomUUID();
  const recipient = "recipient@example.test";
  const member = { id: "member", role: "admin", active: true };
  const updates = [];
  let job;
  const query = t.mock.method(pg.Pool.prototype, "query", async (sql, parameters) => {
    if (sql.includes("from members where workspace_id")) return { rows: [member] };
    if (sql.startsWith("select * from workspaces")) return { rows: [{ name: "Test workspace", po_authority: "assent" }] };
    if (sql.startsWith("select ") && sql.includes("from requests r")) return { rows: [] };
    if (sql.startsWith("insert into outbox")) {
      const [id, workspaceId, kind, , address, payload, expiresAt] = parameters;
      job = { id, workspaceId, kind, recipient: address, payload, expiresAt, nextAt: Date.now(), status: "queued", attempts: 0 };
      return { rows: [] };
    }
    assert.match(sql, /^update outbox /);
    updates.push(sql);
    if (sql.includes("set status='sending'")) {
      assert.equal(parameters[0], job.workspaceId);
      if (job.status !== "queued" || job.nextAt > Date.now() || job.expiresAt <= Date.now()) return { rows: [] };
      job.status = "sending";
      job.attempts++;
      return { rows: [job] };
    }
    if (sql.includes("message_id=$3")) {
      assert.equal(parameters[0], job.id);
      job.status = parameters[1];
      job.messageId = parameters[2];
    }
    return { rows: [] };
  });
  const send = t.mock.method(SESv2Client.prototype, "send", async () => ({ MessageId: "fixture-message" }));
  await queueMail({ query }, {
    workspace, recipient, kind: "invite", key: "test-invite", expires: new Date(Date.now() + 60_000),
    content: { subject: "Invitation", text: "Join the workspace", html: "<p>Join the workspace</p>" },
  });

  const url = `${origin}/api/app/workspaces/${workspace}`;
  const parts = ["workspaces", workspace];
  const response = await GET(new NextRequest(url, { headers: { cookie: "session=member" } }), {
    params: Promise.resolve({ parts }),
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).name, "Test workspace");
  assert.deepEqual(updates, []);
  assert.equal(send.mock.callCount(), 0);
  assert.equal(job.status, "queued");

  function drainMail(headers) {
    return POST(new NextRequest(`${url}/mail`, { method: "POST", headers }), {
      params: Promise.resolve({ parts: [...parts, "mail"] }),
    });
  }

  const cookie = "session=member";
  assert.equal((await drainMail({ cookie })).status, 403);
  member.role = "employee";
  assert.equal((await drainMail({ origin, cookie })).status, 403);
  assert.deepEqual(updates, []);
  assert.equal(send.mock.callCount(), 0);
  assert.equal(job.status, "queued");

  member.role = "admin";
  const drain = await drainMail({ origin, cookie });
  assert.equal(drain.status, 202);
  assert.equal(send.mock.callCount(), 1);
  assert.deepEqual(send.mock.calls[0].arguments[0].input.Destination.ToAddresses, [recipient]);
  assert.equal(job.attempts, 1);
  assert.equal(job.status, "accepted");
  assert.equal(job.messageId, "fixture-message");
});
