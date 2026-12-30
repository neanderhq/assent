import assert from "node:assert/strict";
import { test } from "node:test";
import { SchedulerClient } from "@aws-sdk/client-scheduler";

async function fixture(t) {
  for (const [key, value] of Object.entries({
    AWS_REGION: "us-east-1", AWS_SCHEDULER_GROUP: "fixture",
    AWS_SCHEDULER_EXECUTION_ROLE_ARN: "arn:aws:iam::111111111111:role/fixture",
    ASSENT_ACCOUNT_MAIL_ARN: "arn:aws:lambda:us-east-1:111111111111:function:fixture",
    ASSENT_OUTBOX_SECRET: "only for isolated scheduler timeout tests",
  })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  let now = 1_000_000;
  t.mock.method(Date, "now", () => now);
  const signals = [];
  t.mock.method(AbortSignal, "timeout", milliseconds => {
    const controller = new AbortController();
    signals.push({ controller, until: now + milliseconds, milliseconds });
    return controller.signal;
  });
  function advance(milliseconds) {
    now += milliseconds;
    for (const { controller, until } of signals) {
      if (now >= until) controller.abort(new DOMException("Fixture timeout", "TimeoutError"));
    }
  }
  // A separate module instance isolates the reconciliation cache in every test.
  const { ensureAccountMailSchedule } = await import(`../server/account-mail-schedule.ts?test=${encodeURIComponent(t.name)}`);
  return { ensureAccountMailSchedule, advance, signals };
}

for (const mode of ["missing", "drift", "conflict"]) {
  test(`slow scheduler ${mode} operations each receive a fresh bounded deadline`, async t => {
    const { ensureAccountMailSchedule, advance, signals } = await fixture(t);
    const calls = [];
    t.mock.method(SchedulerClient.prototype, "send", async (command, options) => {
      calls.push(command.constructor.name);
      assert.equal(options.abortSignal.aborted, false);
      // Each operation fits the helper's 90-second budget, but the combined
      // reconciliation exceeds it. A shared abort signal must fail this test.
      advance(89_000);
      options.abortSignal.throwIfAborted();
      if (command.constructor.name === "GetScheduleCommand") {
        if (mode !== "drift" && calls.length === 1) {
          throw Object.assign(new Error("Fixture missing schedule"), { name: "ResourceNotFoundException" });
        }
        return { State: "DISABLED" };
      }
      if (mode === "conflict" && command.constructor.name === "CreateScheduleCommand") {
        throw Object.assign(new Error("Fixture competing creator"), { name: "ConflictException" });
      }
      return {};
    });
    const operation = ensureAccountMailSchedule();
    assert.equal(ensureAccountMailSchedule(), operation, "concurrent reconciliation stays deduplicated");
    assert.equal(await operation, true);
    assert.deepEqual(calls, mode === "missing"
      ? ["GetScheduleCommand", "CreateScheduleCommand"]
      : mode === "drift" ? ["GetScheduleCommand", "UpdateScheduleCommand"]
        : ["GetScheduleCommand", "CreateScheduleCommand", "GetScheduleCommand", "UpdateScheduleCommand"]);
    assert.equal(new Set(signals.map(item => item.controller.signal)).size, calls.length);
    assert.ok(signals.every(item => item.milliseconds === 90_000));
    assert.equal(ensureAccountMailSchedule(), true, "successful reconciliation keeps its cache");
    assert.equal(signals.length, calls.length);
  });
}

test("an operation exceeding the scheduler deadline still fails without a create or update", async t => {
  const { ensureAccountMailSchedule, advance } = await fixture(t);
  const send = t.mock.method(SchedulerClient.prototype, "send", async (_command, options) => {
    advance(90_001);
    options.abortSignal.throwIfAborted();
  });
  const warning = t.mock.method(console, "error", () => {});
  assert.equal(await ensureAccountMailSchedule(), false);
  assert.equal(send.mock.callCount(), 1);
  assert.deepEqual(warning.mock.calls[0].arguments, ["Assent account mail schedule could not be reconciled."]);
});
