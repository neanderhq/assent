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

export async function takeBudget(db: pg.PoolClient, key: string, seconds: number, max: number) {
  const { rowCount } = await db.query(`
    insert into auth_limits (key, window_start, attempts) values ($1, statement_timestamp(), 1)
    on conflict (key) do update set
      attempts = case when auth_limits.window_start <= excluded.window_start - make_interval(secs => $2)
        then 1 else auth_limits.attempts + 1 end,
      window_start = case when auth_limits.window_start <= excluded.window_start - make_interval(secs => $2)
        then excluded.window_start else auth_limits.window_start end
    where auth_limits.attempts < $3
      or auth_limits.window_start <= excluded.window_start - make_interval(secs => $2)
  `, [key, seconds, max]);
  return rowCount === 1;
}
