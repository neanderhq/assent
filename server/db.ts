import pg from "pg";

let connection: pg.Pool | undefined;

export function database() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("Managed PostgreSQL is unavailable.");
  return (connection ??= new pg.Pool({
    connectionString: url,
    max: 8,
    idleTimeoutMillis: 15_000,
    connectionTimeoutMillis: 5_000,
  }));
}

export async function transaction<T>(operation: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await database().connect();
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
