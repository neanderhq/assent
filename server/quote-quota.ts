import type { Bucket } from "@google-cloud/storage";
import { quoteDatabase, transaction } from "./db";
import { AppError } from "./errors";

export const quotePrefix = "quotes/";
const workspaceLimit = { objects: 100, bytes: 100 * 1024 * 1024 };
const deploymentLimit = { objects: 1_000, bytes: 1024 * 1024 * 1024 };

function quotaExceeded() {
  return new AppError(422, "Quote storage is full. Submit without a new quote.");
}

async function quoteInventory(bucket: Bucket) {
  const keys: string[] = [];
  const sizes: string[] = [];
  let pageToken: string | undefined;
  do {
    const [files, next] = await bucket.getFiles({
      prefix: quotePrefix, autoPaginate: false, maxResults: deploymentLimit.objects, pageToken,
    });
    for (const file of files) {
      const size = String(file.metadata.size);
      if (!/^\d+$/.test(size)) throw new Error("Quote object size is unavailable.");
      keys.push(file.name);
      sizes.push(size);
    }
    if (keys.length >= deploymentLimit.objects) throw quotaExceeded();
    pageToken = next && "pageToken" in next && typeof next.pageToken === "string" ? next.pageToken : undefined;
  } while (pageToken);
  return { keys, sizes };
}

export async function reserveQuote(bucket: Bucket, workspace: string, key: string, bytes: number) {
  await transaction(async (db) => {
    await db.query("set transaction isolation level read committed");
    await db.query("select pg_advisory_xact_lock(1313161540, 2)");
    const { keys, sizes } = await quoteInventory(bucket);
    // Include preexisting and unreferenced objects. A visible reserved key counts once.
    const { rowCount } = await db.query(`
      with charges as (
        select object_key, bytes::bigint from quote_reservations
        union all
        select * from unnest($1::text[], $2::bigint[])
      ), retained as (
        select split_part(object_key, '/', 2) as workspace, max(bytes) as bytes
        from charges group by object_key
      )
      insert into quote_reservations (object_key, bytes)
      select $3::text, $4::integer from retained
      having count(*) < $5
        and coalesce(sum(bytes), 0) + $4 <= $6
        and count(*) filter (where workspace = $7) < $8
        and coalesce(sum(bytes) filter (where workspace = $7), 0) + $4 <= $9
    `, [keys, sizes, key, bytes, deploymentLimit.objects, deploymentLimit.bytes,
      workspace, workspaceLimit.objects, workspaceLimit.bytes]);
    if (rowCount !== 1) throw quotaExceeded();
  }, quoteDatabase());
}
