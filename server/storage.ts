import { Storage, type File as StorageFile } from "@google-cloud/storage";
import { randomUUID } from "node:crypto";
import { database, transaction } from "./db";
import { AppError } from "./errors";

export const quoteLimit = 5 * 1024 * 1024;
export type Quote = {key: string; name: string; type: string};

const workspaceQuota = { objects: 100, bytes: 100 * 1024 * 1024 };
const deploymentQuota = { objects: 1000, bytes: 1024 * 1024 * 1024 };

async function reserveQuote(workspace: string, key: string, bytes: number) {
  // A separate pool lets the reservation commit while the purchase transaction holds its connection.
  await transaction(async (db) => {
    await db.query("set transaction isolation level read committed");
    await db.query("select pg_advisory_xact_lock(1313161540, 2)");
    // Use a disjoint key namespace in the existing limits table. For quote rows,
    // attempts stores bytes. Older objects have no recorded size, so budget the file limit.
    const { rowCount } = await db.query(`
      with objects as (
        select split_part(key, '/', 2) as workspace, attempts as bytes
        from auth_limits where key like 'quote:quotes/%'
        union all
        select r.workspace_id::text, $1::integer
        from request_revisions v join requests r on r.id=v.request_id
        where v.quote_key is not null and not exists (
          select 1 from auth_limits where key='quote:' || v.quote_key
        )
        group by r.workspace_id,v.quote_key
      )
      insert into auth_limits(key,attempts)
      select $2::text,$3::integer from objects
      having count(*) < $4 and coalesce(sum(bytes),0) + $3 <= $5
        and count(*) filter (where workspace=$6) < $7
        and coalesce(sum(bytes) filter (where workspace=$6),0) + $3 <= $8
    `, [quoteLimit,key,bytes,deploymentQuota.objects,deploymentQuota.bytes,workspace,workspaceQuota.objects,workspaceQuota.bytes]);
    if (rowCount !== 1) throw new AppError(422, "Quote storage is full. Submit without a new quote.");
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
  const key = "quotes/" + workspace + "/" + randomUUID();
  const reservation = "quote:" + key;
  const name = file.name.replace(/[/\\\x00-\x1f\x7f]/g, "_").slice(0, 160) || "Quote";
  await reserveQuote(workspace,reservation,data.length);
  let object: StorageFile | undefined;
  try {
    object = bucket().file(key);
    await object.save(data, {
      resumable: false, contentType: type, preconditionOpts: {ifGenerationMatch: 0},
      metadata: { cacheControl: "private, no-store" },
    });
  } catch (error) {
    try {
      // A failed acknowledgement may leave an object. Release only after cleanup.
      if ((error as { code?: number } | null)?.code !== 412) {
        await object?.delete({ignoreNotFound: true});
        await database("quoteQuota").query("delete from auth_limits where key=$1", [reservation]);
      }
    } catch { /* Keep the reservation when cleanup could not be confirmed. */ }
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
