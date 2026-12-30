import pg from "pg";

let connection: pg.Pool | undefined;
let quoteConnection: pg.Pool | undefined;
let enrollmentConnection: pg.Pool | undefined;

function createPool(max: number, applicationName?: string) {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("Managed PostgreSQL is unavailable.");
  return new pg.Pool({
    connectionString: url,
    max,
    application_name: applicationName,
    idleTimeoutMillis: 15_000,
    connectionTimeoutMillis: 30_000,
  });
}

export function database() {
  return (connection ??= createPool(8));
}

export function quoteDatabase() {
  // Purchase transactions hold a connection while the quota reservation commits.
  return (quoteConnection ??= createPool(1));
}

export function enrollmentDatabase() {
  // Mailbox confirmation holds a row lock while the identity provider responds.
  return (enrollmentConnection ??= createPool(2, "assent-enrollment"));
}

export async function transaction<T>(
  operation: (client: pg.PoolClient) => Promise<T>,
  pool = database(),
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

export async function takeBudget(db: pg.PoolClient, key: string, seconds: number, max: number, aligned = false) {
  const start = aligned
    ? "date_bin(make_interval(secs => $2), transaction_timestamp(), timestamptz '2000-01-01 00:00:00 UTC')"
    : "statement_timestamp()";
  const expired = aligned
    ? "auth_limits.window_start < excluded.window_start"
    : "auth_limits.window_start <= excluded.window_start - make_interval(secs => $2)";
  const currentWindow = aligned ? "auth_limits.window_start <= excluded.window_start" : "true";
  const { rowCount } = await db.query(`
    insert into auth_limits (key, window_start, attempts) values ($1, ${start}, 1)
    on conflict (key) do update set
      attempts = case when ${expired}
        then 1 else auth_limits.attempts + 1 end,
      window_start = case when ${expired}
        then excluded.window_start else auth_limits.window_start end
    where ${currentWindow} and (auth_limits.attempts < $3 or ${expired})
  `, [key, seconds, max]);
  return rowCount === 1;
}
