import { isAccountMailDispatch } from "@/server/account-mail-schedule";
import { reconcileRecoveryPriority } from "@/server/auth";
import { dispatchMail, reportMailFailure } from "@/server/mail";

async function dispatchAccountMail() {
  await reconcileRecoveryPriority().catch(reportMailFailure);
  await dispatchMail(null, undefined, 12, true);
}

export async function POST(request: Request) {
  if (!isAccountMailDispatch(request)) return new Response(null, { status: 404 });
  const outcomes = await Promise.allSettled([
    dispatchAccountMail(),
    dispatchMail(undefined, undefined, 12, true),
  ]);
  const failures = outcomes.filter(outcome => outcome.status === "rejected");
  for (const failure of failures) {
    reportMailFailure(failure.reason);
  }
  return new Response(null, { status: failures.length ? 503 : 204 });
}
