import pg from "pg";

let connection: pg.Pool | undefined;
let enrollmentConnection: pg.Pool | undefined;

function connectionPool(max: number) {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("Managed PostgreSQL is unavailable.");
  return new pg.Pool({
    connectionString: url,
    max,
    idleTimeoutMillis: 15_000,
    connectionTimeoutMillis: 5_000,
  });
}

export function database() {
  return (connection ??= connectionPool(8));
}

export function enrollmentDatabase() {
  return (enrollmentConnection ??= connectionPool(2));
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
