import { Storage, type File as StorageObject } from "@google-cloud/storage";
import { randomUUID } from "node:crypto";
import { AppError } from "./errors";
import { quotePrefix, reserveQuote } from "./quote-quota";

export const quoteLimit = 5 * 1024 * 1024;
export type Quote = {key: string; name: string; type: string};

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
  let object: StorageObject;
  try {
    const storage = bucket();
    object = storage.file(key);
    await reserveQuote(storage, workspace, key, data.length);
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(503, "Private quote storage is unavailable. Try again shortly.");
  }
  try {
    await object.save(data, {
      resumable: false, contentType: type, preconditionOpts: {ifGenerationMatch: 0},
      metadata: { cacheControl: "private, no-store" },
    });
  } catch {
    // A failed acknowledgement can still leave an object. Keep its reservation.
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
