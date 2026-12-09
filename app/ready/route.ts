import { startupReady } from "../../server/readiness";

export const dynamic = "force-dynamic";

export function GET() {
  return new Response(null, {
    status: startupReady() ? 200 : 503,
    headers: { "Cache-Control": "no-store" },
  });
}
