import { isAccountMailDispatch } from "@/server/account-mail-schedule";
import { dispatchMail, reportMailFailure } from "@/server/mail";

export async function POST(request: Request) {
  if (!isAccountMailDispatch(request)) return new Response(null, { status: 404 });
  try {
    await Promise.all([dispatchMail(null, undefined, 12, true), dispatchMail(undefined, undefined, 12, true)]);
    return new Response(null, { status: 204 });
  } catch (error) {
    reportMailFailure(error);
    return new Response(null, { status: 503 });
  }
}
