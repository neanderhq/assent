import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { SESv2Client } from "@aws-sdk/client-sesv2";
import pg from "pg";
import { mockMailClaims } from "./mail-claims.mjs";
import { handler } from "../functions/account-mail/dispatch.mjs";

for (const outcome of ["accepted", "unknown"]) {
  test(`a late claimed mail gets a full send deadline and ${outcome} delivery is not retried`, async t => {
    const root = new URL("../server/", import.meta.url).href;
    const hooks = registerHooks({
      resolve(specifier, context, nextResolve) {
        if (context.parentURL?.startsWith(root) && /^\.\/[\w-]+$/.test(specifier)) {
          return nextResolve(specifier + ".ts", context);
        }
        return nextResolve(specifier, context);
      },
      load(url, context, nextLoad) {
        if (url.startsWith(root) && url.endsWith(".ts")) {
          return { format: "module", shortCircuit: true,
            source: stripTypeScriptTypes(readFileSync(new URL(url), "utf8"), { mode: "transform" }) };
        }
        return nextLoad(url, context);
      },
    });
    t.after(() => hooks.deregister());
    const { queueMail, dispatchMail } = await import(root + "mail.ts");
    for (const [key, value] of Object.entries({
      DATABASE_URL: "postgresql:///isolated-timeout-fixture", AWS_REGION: "us-east-1",
      NEANDER_EMAIL_FROM: "sender@example.test", AWS_SES_CONFIGURATION_SET: "fixture",
      ASSENT_OUTBOX_SECRET: "only for isolated mail timeout tests",
    })) {
      const previous = process.env[key];
      process.env[key] = value;
      t.after(() => {
        if (previous === undefined) delete process.env[key];
        else process.env[key] = previous;
      });
    }
    const workspace = randomUUID();
    const jobs = [];
    await queueMail({ query: async (_sql, values) => {
      jobs.push({ id: values[0], kind: values[2], recipient: values[4], payload: values[5], attempts: 0, status: "queued" });
    } }, { kind: "review", recipient: "reviewer@example.test", workspace, key: "fixture-review",
      content: { subject: "Fixture", html: "Fixture", text: "Fixture" }, expires: new Date(Date.now() + 600_000) });
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const updates = [];
    t.mock.method(pg.Pool.prototype, "query", async (sql, parameters) => {
      if (sql.includes("returning kind,related_id")) return { rows: [] };
      if (sql.startsWith("update outbox job")) return {};
      updates.push(parameters);
      jobs[0].status = parameters[1];
      return {};
    });
    mockMailClaims(t, jobs, () => {
      now += 59_000;
      return () => true;
    }, { workspace });
    const durations = [];
    t.mock.method(AbortSignal, "timeout", milliseconds => {
      durations.push(milliseconds);
      return new AbortController().signal;
    });
    const send = t.mock.method(SESv2Client.prototype, "send", async () => {
      now += 59_000;
      if (outcome === "unknown") throw new DOMException("Fixture timeout", "AbortError");
      return { MessageId: "fixture-acknowledgement" };
    });
    t.mock.method(console, "info", () => {});
    await dispatchMail(workspace);
    assert.deepEqual(durations, [60_000], "a late claim must not reduce the send to a one-second deadline");
    assert.equal(send.mock.callCount(), 1);
    assert.equal(jobs[0].attempts, 1);
    assert.equal(updates.at(-1)[1], outcome);
    if (outcome === "accepted") assert.equal(updates.at(-1)[2], "fixture-acknowledgement");
    await dispatchMail(workspace);
    assert.equal(send.mock.callCount(), 1, "an accepted or uncertain send must not be replayed");
  });
}

test("scheduled callback allows recovery plus the claim window and final send, without changing HTTPS validation", async t => {
  const previous = process.env.ASSENT_ACCOUNT_MAIL_ORIGIN;
  t.after(() => {
    if (previous === undefined) delete process.env.ASSENT_ACCOUNT_MAIL_ORIGIN;
    else process.env.ASSENT_ACCOUNT_MAIL_ORIGIN = previous;
  });
  process.env.ASSENT_ACCOUNT_MAIL_ORIGIN = "https://fixture.example.test";
  const durations = [];
  t.mock.method(AbortSignal, "timeout", milliseconds => {
    durations.push(milliseconds);
    return new AbortController().signal;
  });
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 204 }));
  await handler({ token: "x".repeat(43) });
  assert.equal(durations[0], 150_000);
  assert.ok(durations[0] > 10_000 + 60_000 + 60_000);
  assert.equal(fetch.mock.calls[0].arguments[1].redirect, "error");
  process.env.ASSENT_ACCOUNT_MAIL_ORIGIN = "http://fixture.example.test";
  await assert.rejects(handler({ token: "x".repeat(43) }), /bindings are incomplete/);
  assert.equal(fetch.mock.callCount(), 1);
});
