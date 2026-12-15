import { Storage, type Bucket } from "@google-cloud/storage";
import { randomUUID } from "node:crypto";
import { database, transaction } from "./db";
import { AppError } from "./errors";

export const quoteLimit = 5 * 1024 * 1024;
export type Quote = {key: string; name: string; type: string};

const workspaceQuota = { objects: 100, bytes: 100 * 1024 * 1024 };
const deploymentQuota = { objects: 1000, bytes: 1024 * 1024 * 1024 };
const quotePrefix = "quotes/";
const full = () => new AppError(422, "Quote storage is full. Submit without a new quote.");

async function listQuotes(storage: Bucket) {
  const keys: string[] = [];
  const sizes: string[] = [];
  let pageToken: string | undefined;
  do {
    const [files, next] = await storage.getFiles({
      prefix: quotePrefix, autoPaginate: false, maxResults: deploymentQuota.objects, pageToken,
    });
    for (const file of files) {
      const size = String(file.metadata.size);
      if (!/^\d+$/.test(size)) throw new Error("Quote inventory is missing object size.");
      keys.push(file.name);
      sizes.push(size);
    }
    if (keys.length >= deploymentQuota.objects) throw full();
    pageToken = next && "pageToken" in next && typeof next.pageToken === "string" ? next.pageToken : undefined;
  } while (pageToken);
  return { keys, sizes };
}

async function reserveQuote(storage: Bucket, workspace: string, key: string, bytes: number) {
  // A separate pool lets the reservation commit while the purchase transaction holds its connection.
  await transaction(async (db) => {
    await db.query("set transaction isolation level read committed");
    await db.query("select pg_advisory_xact_lock(1313161540, 2)");
    const { keys, sizes } = await listQuotes(storage);
    // Combine the bucket inventory with durable reservations, counting each key once.
    // Reservations also cover writes whose outcome is still unknown.
    const { rowCount } = await db.query(`
      with charges as (
        select substring(key from 7) as object_key, attempts::bigint as bytes
        from auth_limits where key like 'quote:quotes/%'
        union all
        select * from unnest($1::text[], $2::bigint[])
      ), objects as (
        select split_part(object_key, '/', 2) as workspace, max(bytes) as bytes
        from charges group by object_key
      )
      insert into auth_limits(key,attempts)
      select $3::text,$4::integer from objects
      having count(*) < $5 and coalesce(sum(bytes),0) + $4 <= $6
        and count(*) filter (where workspace=$7) < $8
        and coalesce(sum(bytes) filter (where workspace=$7),0) + $4 <= $9
    `, [keys, sizes, "quote:" + key, bytes, deploymentQuota.objects, deploymentQuota.bytes,
      workspace, workspaceQuota.objects, workspaceQuota.bytes]);
    if (rowCount !== 1) throw full();
  }, database("quoteQuota"));
}

function bucket() {
  const name = process.env.NEANDER_STORAGE_BUCKET;
  const projectId = process.env.GOOGLE_CLOUD_PROJECT;
  if (!name || !projectId) throw new AppError(503, "Private quote storage is unavailable. Try again shortly.");
  return new Storage({ projectId, retryOptions: { maxRetries: 2, totalTimeout: 20 } }).bucket(name);
}

export async function saveQuote(workspace: string, file: File): Promise<Quote> {
  if (file.size > quoteLimit) throw new AppError(422, "Quotes can be up to 5 MB.");
  const data = Buffer.from(await file.arrayBuffer());
  const checks: Record<string, (value: Buffer) => boolean> = {
    "application/pdf": (value) => value.subarray(0, 5).equals(Buffer.from("%PDF-")),
    "image/jpeg": (value) => value.subarray(0, 3).equals(Buffer.from([255,216,255])),
    "image/png": (value) => value.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])),
  };
  const type = file.type;
  const check = Object.hasOwn(checks, type) ? checks[type] : undefined;
  if (!check?.(data)) throw new AppError(422, "Choose a valid PDF, PNG, or JPEG quote.");
  const key = quotePrefix + workspace + "/" + randomUUID();
  const name = file.name.replace(/[/\\\x00-\x1f\x7f]/g, "_").slice(0, 160) || "Quote";
  const storage = bucket();
  try {
    await reserveQuote(storage,workspace,key,data.length);
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(503, "Private quote storage is unavailable. Try again shortly.");
  }
  try {
    await storage.file(key).save(data, {
      resumable: false, contentType: type, preconditionOpts: {ifGenerationMatch: 0},
      metadata: { cacheControl: "private, no-store" },
    });
  } catch {
    // The provider may still finish a write after the client receives an error.
    throw new AppError(503, "The quote could not be saved. Your request has not been submitted.");
  }
  return {key, name, type};
}

export async function downloadQuote(key: string) {
  try {
    const [bytes] = await bucket().file(key).download();
    return Uint8Array.from(bytes);
  } catch {
    throw new AppError(503, "The quote could not be opened. Try again shortly.");
  }
}
