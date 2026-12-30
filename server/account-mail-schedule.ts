import { createHmac, timingSafeEqual } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { CreateScheduleCommand, GetScheduleCommand, SchedulerClient, UpdateScheduleCommand } from "@aws-sdk/client-scheduler";

function authorization() {
  const secret = process.env.ASSENT_OUTBOX_SECRET;
  if (!secret || secret.length < 32) return null;
  return createHmac("sha256", secret).update("assent/account-mail/dispatch").digest("base64url");
}

export function isAccountMailDispatch(request: Request) {
  const token = authorization();
  const supplied = request.headers.get("authorization");
  if (!token || !supplied || !/^Bearer [A-Za-z0-9_-]{43}$/.test(supplied)) return false;
  return timingSafeEqual(Buffer.from(supplied.slice(7)), Buffer.from(token));
}

let reconciledUntil = 0;
let reconciling: Promise<boolean> | undefined;

export function ensureAccountMailSchedule() {
  if (reconciling) return reconciling;
  if (Date.now() < reconciledUntil) return true;
  const { AWS_REGION, AWS_SCHEDULER_GROUP, AWS_SCHEDULER_EXECUTION_ROLE_ARN, ASSENT_ACCOUNT_MAIL_ARN } = process.env;
  const token = authorization();
  if (!AWS_REGION || !AWS_SCHEDULER_GROUP || !AWS_SCHEDULER_EXECUTION_ROLE_ARN || !ASSENT_ACCOUNT_MAIL_ARN || !token) return;
  const client = new SchedulerClient({ region: AWS_REGION, maxAttempts: 1 });
  const schedule = {
    Name: "assent-account-mail", GroupName: AWS_SCHEDULER_GROUP, State: "ENABLED" as const,
    ScheduleExpression: "rate(1 minute)", FlexibleTimeWindow: { Mode: "OFF" as const },
    Target: {
      Arn: ASSENT_ACCOUNT_MAIL_ARN, RoleArn: AWS_SCHEDULER_EXECUTION_ROLE_ARN,
      Input: JSON.stringify({ token }), RetryPolicy: { MaximumRetryAttempts: 0 },
    },
  };
  reconciling = (async () => {
    // The managed preview helper allows 90 seconds per operation. A lookup must
    // not consume the deadline needed by a subsequent create or update.
    const options = () => ({ abortSignal: AbortSignal.timeout(90_000) });
    const lookup = () => client.send(new GetScheduleCommand({ Name: schedule.Name, GroupName: schedule.GroupName }), options())
      .catch(error => { if (error?.name === "ResourceNotFoundException") return null; throw error; });
    let current = await lookup();
    if (!current) {
      try {
        await client.send(new CreateScheduleCommand(schedule), options());
      } catch (error) {
        if ((error as { name?: string }).name !== "ConflictException") throw error;
        current = await lookup();
        if (!current) throw error;
      }
    }
    if (current && (current.State !== schedule.State || current.ScheduleExpression !== schedule.ScheduleExpression ||
      current.FlexibleTimeWindow?.Mode !== schedule.FlexibleTimeWindow.Mode ||
      current.Target?.Arn !== schedule.Target.Arn || current.Target?.RoleArn !== schedule.Target.RoleArn ||
      current.Target?.Input !== schedule.Target.Input || current.Target?.RetryPolicy?.MaximumRetryAttempts !== 0)) {
      await client.send(new UpdateScheduleCommand(schedule), options());
    }
    reconciledUntil = Date.now() + 60_000;
    return true;
  })().catch(() => {
    console.error("Assent account mail schedule could not be reconciled.");
    return false;
  })
    .finally(() => { client.destroy(); reconciling = undefined; });
  return reconciling;
}

// Cloud Run supplies CPU during startup. Retry transient registration failures before
// the server starts accepting traffic, then continue while the process has CPU.
export async function startAccountMailSchedule() {
  for (const retryDelay of [0, 500, 1_000]) {
    if (retryDelay) await delay(retryDelay);
    if (await ensureAccountMailSchedule() !== false) return;
  }
  const retry = async () => {
    if (await ensureAccountMailSchedule() === false) setTimeout(() => void retry(), 15_000).unref();
  };
  setTimeout(() => void retry(), 15_000).unref();
}
