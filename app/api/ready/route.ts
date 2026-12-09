import { dependenciesReady } from "../../../server/readiness";

export async function GET() {
  const ready = await dependenciesReady();
  return Response.json({ status: ready ? "ready" : "unavailable" }, {
    status: ready ? 200 : 503,
    headers: { "Cache-Control": "no-store" },
  });
}
