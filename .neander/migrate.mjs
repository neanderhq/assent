import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required.");
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const lock = await pool.connect();
try {
  // A single PostgreSQL session holds the lock across Drizzle's migration transaction.
  await lock.query("select pg_advisory_lock(1313161540, 1)");
  await migrate(drizzle(lock), { migrationsFolder: "drizzle" });
} finally {
  await lock.query("select pg_advisory_unlock(1313161540, 1)");
  lock.release();
  await pool.end();
}
