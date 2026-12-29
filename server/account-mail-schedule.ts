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

const everyMinute = Symbol.for("neander.preview.everyMinute");
type LocalScheduler = { [everyMinute]?: (name: string, run: () => Promise<void>) => boolean };
let warned = false;

function ensureLocalWorker(token: string | null) {
  const register = (process as NodeJS.Process & LocalScheduler)[everyMinute];
  const { AWS_REGION, NEANDER_EMAIL_FROM, AWS_SES_CONFIGURATION_SET } = process.env;
  if (token && AWS_REGION && NEANDER_EMAIL_FROM && AWS_SES_CONFIGURATION_SET &&
      register?.("assent-account-mail", async () => {
        // Keep the bearer in process, even if the preview port is reassigned.
        const { handleAccountMail } = await import("./account-mail-handler");
        const response = await handleAccountMail(new Request("http://localhost/api/jobs/account-mail", {
          method: "POST", headers: { authorization: "Bearer " + token },
        }));
        if (!response.ok) throw new Error("Local mail dispatch failed");
      })) return true;
  if (!warned) {
    console.error("Assent local mail worker unavailable. Check managed email, scheduling and outbox secret bindings, then update and restart Neander Preview.");
    warned = true;
  }
  return false;
}

let reconciledUntil = 0;
let reconciling: Promise<boolean> | undefined;

export function ensureAccountMailSchedule() {
  if (reconciling) return reconciling;
  if (Date.now() < reconciledUntil) return true;
  const { AWS_REGION, AWS_SCHEDULER_GROUP, AWS_SCHEDULER_EXECUTION_ROLE_ARN, ASSENT_ACCOUNT_MAIL_ARN } = process.env;
  const token = authorization();
  if (process.env.NEANDER_PREVIEW_LOCAL_SCHEDULING === "1" ||
      (process.env.NEANDER_PREVIEW_SHARED_SCHEDULING === "1" && process.env.APP_ORIGIN?.startsWith("http://"))) {
    return ensureLocalWorker(token);
  }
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
    const options = { abortSignal: AbortSignal.timeout(4_000) };
    const lookup = () => client.send(new GetScheduleCommand({ Name: schedule.Name, GroupName: schedule.GroupName }), options)
      .catch(error => { if (error?.name === "ResourceNotFoundException") return null; throw error; });
    let current = await lookup();
    if (!current) {
      try {
        await client.send(new CreateScheduleCommand(schedule), options);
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
      await client.send(new UpdateScheduleCommand(schedule), options);
    }
    reconciledUntil = Date.now() + 60_000;
    return true;
  })().catch((error: unknown) => {
    const name = error instanceof Error ? error.name : "";
    const reason = ["CredentialsProviderError", "AccessDeniedException", "ResourceNotFoundException",
      "TimeoutError", "AbortError", "SchedulerRequestError", "ValidationException"].includes(name) ? name : "provider error";
    console.error("Assent account mail schedule could not be reconciled. Check managed scheduling and credentials.", reason);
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
