import migrations from "../../../drizzle/meta/_journal.json";
import { database } from "../../../server/db";

export async function GET() {
  const headers = { "Cache-Control": "no-store" };
  const version = migrations.entries.at(-1)?.when;
  try {
    const probe = {
      text: `select (
        exists (select 1 from drizzle.__drizzle_migrations where created_at = $1)
        and to_regclass('public.workspaces') is not null
        and to_regclass('public.sessions') is not null
        and to_regclass('public.outbox') is not null
        and to_regclass('public.purchase_orders') is not null
      ) as ready`,
      values: [version],
      query_timeout: 2_000,
    };
    const { rows: [state] } = await database().query<{ready: boolean}>(probe);
    if (state?.ready) return Response.json({ status: "ready" }, { headers });
  } catch {
    // The database client can include connection or schema details in its errors.
  }
  return Response.json({ status: "unavailable" }, { status: 503, headers });
}
