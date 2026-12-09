import pg from "pg";

const connections: Partial<Record<"app" | "quoteQuota", pg.Pool>> = {};

export function database(scope: "app" | "quoteQuota" = "app") {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("Managed PostgreSQL is unavailable.");
  return (connections[scope] ??= new pg.Pool({
    connectionString: url,
    max: scope === "app" ? 8 : 1,
    idleTimeoutMillis: 15_000,
    connectionTimeoutMillis: 5_000,
  }));
}

export async function transaction<T>(
  operation: (client: pg.PoolClient) => Promise<T>, pool = database(),
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const result = await operation(client);
    await client.query("commit");
    return result;
  } catch (error) {
    try { await client.query("rollback"); } catch { /* connection may have closed */ }
    throw error;
  } finally {
    client.release();
  }
}
