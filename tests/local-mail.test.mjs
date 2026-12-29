import assert from "node:assert/strict";
import { test } from "node:test";
import { SchedulerClient } from "@aws-sdk/client-scheduler";
import { ensureAccountMailSchedule, isAccountMailDispatch } from "../server/account-mail-schedule.ts";

test("managed desktop mail requires the local worker and a valid outbox secret", async t => {
  const key = Symbol.for("neander.preview.everyMinute");
  const previous = process.env;
  t.after(() => { delete process[key]; process.env = previous; });
  process.env = {
    APP_ORIGIN: "http://localhost:3000", NEANDER_PREVIEW_SHARED_SCHEDULING: "1",
    AWS_REGION: "us-east-1", AWS_SCHEDULER_GROUP: "fixture", AWS_SCHEDULER_EXECUTION_ROLE_ARN: "fixture",
    ASSENT_ACCOUNT_MAIL_ARN: "fixture", NEANDER_EMAIL_FROM: "sender@example.test",
    AWS_SES_CONFIGURATION_SET: "fixture", ASSENT_OUTBOX_SECRET: "x".repeat(40),
  };
  const send = t.mock.method(SchedulerClient.prototype, "send", async () => assert.fail("unexpected cloud call"));
  const error = t.mock.method(console, "error", () => {});
  assert.equal(await ensureAccountMailSchedule(), false);
  assert.match(error.mock.calls[0].arguments[0], /update and restart/);
  process.env.NEANDER_PREVIEW_LOCAL_SCHEDULING = "1";
  process[key] = t.mock.fn(() => true);
  assert.equal(await ensureAccountMailSchedule(), true);
  assert.equal(process[key].mock.calls[0].arguments[0], "assent-account-mail");
  assert.equal(typeof process[key].mock.calls[0].arguments[1], "function");
  assert.equal(isAccountMailDispatch(new Request("http://localhost/")), false);
  process.env.ASSENT_OUTBOX_SECRET = "";
  assert.equal(await ensureAccountMailSchedule(), false);
  assert.equal(process[key].mock.callCount(), 1);
  assert.equal(send.mock.callCount(), 0);
});
