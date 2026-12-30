import migrations from "../drizzle/meta/_journal.json";
import { ensureAccountMailSchedule } from "./account-mail-schedule";
import { database } from "./db";

export async function dependenciesReady() {
  const version = migrations.entries.at(-1)?.when;
  try {
    const probe = {
      text: `select (
        exists (select 1 from drizzle.__drizzle_migrations where created_at = $1)
        and to_regclass('public.workspaces') is not null
        and to_regclass('public.sessions') is not null
        and to_regclass('public.outbox') is not null
        and to_regclass('public.purchase_orders') is not null
        and to_regclass('public.quote_reservations') is not null
        and to_regclass('public.account_enrollments') is not null
        and to_regclass('public.account_enrollment_links') is not null
      ) as ready`,
      values: [version],
      query_timeout: 10_000,
    };
    const { rows: [state] } = await database().query<{ready: boolean}>(probe);
    if(state?.ready !== true)return false;
    if(process.env.NEANDER_EMAIL_FROM && process.env.AWS_SES_CONFIGURATION_SET)return await ensureAccountMailSchedule() === true;
    return true;
  } catch {
    return false;
  }
}

// Next bundles instrumentation and route handlers separately.
const runtime = globalThis as typeof globalThis & { assentStartup?: { started: boolean; ready: boolean } };
const startup = runtime.assentStartup ??= { started: false, ready: false };

export function startReadiness() {
  if (startup.started || !process.env.DATABASE_URL) return;
  startup.started = true;
  void checkStartup();
}

async function checkStartup() {
  if (await dependenciesReady()) {
    startup.ready = true;
    return;
  }
  setTimeout(() => void checkStartup(), 1_000).unref();
}

export function startupReady() {
  return startup.ready;
}
