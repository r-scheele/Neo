import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import type { Readable } from "node:stream";
import { basename, dirname, extname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { CreateBucketCommand, DeleteObjectCommand, GetObjectCommand, HeadBucketCommand, HeadObjectCommand, PutObjectCommand, S3Client, type BucketLocationConstraint, type GetObjectCommandOutput } from "@aws-sdk/client-s3";

import type { AppDatabase } from "./db";
import type { RuntimeEnv } from "./env";

export type PrivateUploadPurpose = "payment_receipt" | "dispute_evidence" | "seller_product_image";

type PrivateUploadRow = {
  id: string;
  owner_user_id: string;
  order_id: string | null;
  purpose: PrivateUploadPurpose;
  original_name: string;
  content_type: string;
  byte_size: number;
  storage_key: string;
  created_at: string;
};

export type PrivateUploadRecord = {
  id: string;
  ownerUserId: string;
  orderId?: string;
  purpose: PrivateUploadPurpose;
  originalName: string;
  contentType: string;
  byteSize: number;
  storageKey: string;
  createdAt: string;
};

export type IncomingUploadFile = {
  contentType: string;
  data: Buffer;
  fileName: string;
};

export type UploadStorage = {
  get(key: string, signal?: AbortSignal): Promise<Buffer>;
  /** Reads the bytes from start to end, both included, of a file of this size. Undefined when storage answers with anything else. */
  getRange?(key: string, start: number, end: number, size: number, signal?: AbortSignal): Promise<Buffer | undefined>;
  put(key: string, file: { contentType: string; data: Buffer }): Promise<void>;
  remove(key: string, options?: { rollback: true }): Promise<void>;
};

export type MinioCanaryStorage = UploadStorage & {
  bucketExists(): Promise<boolean>;
  objectExists(key: string): Promise<boolean>;
};

/**
 * Object storage gave no usable answer: too late, refused, cut off or a server error. This says nothing about a file: it
 * may be there, and one that was being stored may still arrive. So never treat it as missing, and keep its record.
 * The name and code stay those of the original error, because the queue and the logs decide on them.
 */
export class UploadStorageTimeoutError extends Error {
  readonly code?: string;
  /** The record of a private file that may still arrive. */
  record?: unknown[];
  constructor(cause: unknown = new DOMException("Storage took too long.", "TimeoutError")) {
    super("File storage is not answering. Try again in a few minutes.", { cause });
    const original = cause as { name?: string; code?: unknown };
    this.name = original.name ?? "Error";
    if (typeof original.code === "string") this.code = original.code;
  }
}

export type StorageLimits = { totalMs: number; bytesPerSecond: number };
// `totalMs`, plus the time a file needs at the slowest accepted speed, ends all attempts of one operation together: 15 s
// without a file, 20 s for 5 MB and 35 s for the largest video (20 MB). No idle limit on the socket: over TLS it does not
// see that a large upload still moves, and cuts it.
const STORAGE_LIMITS: StorageLimits = { totalMs: 15_000, bytesPerSecond: 1_000_000 };

const MAX_UPLOAD_BYTES = 5_000_000;
const UPLOAD_TYPES: Record<PrivateUploadPurpose, Record<string, string[]>> = {
  payment_receipt: {
    "application/pdf": [".pdf"],
    "image/jpeg": [".jpg", ".jpeg"],
    "image/png": [".png"],
    "image/webp": [".webp"],
  },
  dispute_evidence: {
    "image/gif": [".gif"],
    "image/jpeg": [".jpg", ".jpeg"],
    "image/png": [".png"],
    "image/webp": [".webp"],
    "video/mp4": [".mp4"],
    "video/quicktime": [".mov"],
    "video/webm": [".webm"],
  },
  seller_product_image: {
    "image/jpeg": [".jpg", ".jpeg"],
    "image/png": [".png"],
    "image/webp": [".webp"],
  },
};

export function createUploadStorageFromEnv(env: RuntimeEnv, limits = STORAGE_LIMITS): UploadStorage {
  return env.MOCK_UPLOAD_PROVIDER || env.UPLOAD_PROVIDER === "local" ? createLocalUploadStorage(env) : createMinioUploadStorage(env, limits);
}

export function createReadOnlyUploadStorageFromEnv(env: RuntimeEnv): Pick<UploadStorage, "get"> {
  if (env.MOCK_UPLOAD_PROVIDER || env.UPLOAD_PROVIDER === "local") return createLocalUploadStorage(env);
  const { bucket, client } = minioClientFromEnv(env, "current");
  return { get: (key) => readMinioObject(client, bucket, key) };
}


export function createMinioCanaryStorageFromEnv(
  env: RuntimeEnv,
  credential: "current" | "invalid" = "current",
): MinioCanaryStorage {
  const { bucket, client } = minioClientFromEnv(env, credential);
  return {
    bucketExists: () => minioBucketExists(client, bucket),
    async objectExists(key) {
      try {
        await client.within(0, (s3, abortSignal) => s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }), { abortSignal }));
        return true;
      } catch (error) {
        if (isMissingMinioObject(error)) return false;
        throw error;
      }
    },
    async get(key) {
      return readMinioObject(client, bucket, key);
    },
    async put(key, file) {
      await putMinioObject(client, bucket, key, file);
    },
    async remove(key) {
      await client.within(0, (s3, abortSignal) => s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }), { abortSignal }));
    },
  };
}

export async function createPrivateUpload(
  db: AppDatabase,
  storage: UploadStorage,
  input: {
    file: IncomingUploadFile;
    orderId?: string;
    ownerUserId: string;
    purpose: PrivateUploadPurpose;
    /** Set by a caller that records the object before writing it. */
    id?: string;
  },
): Promise<PrivateUploadRecord> {
  const id = input.id ?? randomUUID();
  const contentType = normalizeContentType(input.file.contentType);
  const originalName = safeFileName(input.file.fileName);
  const byteSize = input.file.data.byteLength;

  if (byteSize <= 0) {
    throw new Error("Upload file cannot be empty.");
  }

  if (byteSize > MAX_UPLOAD_BYTES) {
    throw new Error("Upload file is too large. Use a file up to 5 MB.");
  }

  if (!looksLikeContentType(input.file.data, contentType)) {
    throw new Error("Upload file content does not match the selected file type.");
  }

  const now = new Date().toISOString();
  const storageKey = privateUploadKey(input.purpose, id, input.file);

  // Recorded before it is stored. A store that fails may still arrive, and erasure finds files by this record.
  const record = [id, input.ownerUserId, input.orderId ?? null, input.purpose, originalName, contentType, byteSize, storageKey, now];
  await recordPrivateUpload(db, record);
  try { await storage.put(storageKey, { contentType, data: input.file.data }); }
  catch (error) {
    if (error instanceof UploadStorageTimeoutError) error.record = record;
    throw error;
  }
  const upload = await findPrivateUpload(db, id).catch(async (error) => {
    // Only a rollback loses the record. A standalone upload already has a committed row.
    if (db.inTransaction) await storage.remove(storageKey, { rollback: true }).catch(() => undefined);
    throw error;
  });
  if (!upload) {
    // The owner was erased while the file was on its way.
    await storage.remove(storageKey);
    throw new Error("The upload was removed before it finished.");
  }

  return upload;
}

/** Call this after a transaction was rolled back: the record of a file that may still arrive went with it. */
export async function keepUnfinishedUpload(db: AppDatabase, error: unknown): Promise<void> {
  if (error instanceof UploadStorageTimeoutError && error.record) await recordPrivateUpload(db, error.record);
}

async function recordPrivateUpload(db: AppDatabase, record: unknown[]): Promise<void> {
  await db.execute(
    `INSERT INTO private_uploads (
      id, owner_user_id, order_id, purpose, original_name, content_type, byte_size, storage_key, created_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (id) DO NOTHING`,
    record,
  );
}

export function privateUploadKey(purpose: PrivateUploadPurpose, id: string, file: Pick<IncomingUploadFile, "fileName" | "contentType">): string {
  return `${purpose}/${id}${uploadExtension(purpose, file.fileName, normalizeContentType(file.contentType))}`;
}

export async function removePrivateUpload(db: AppDatabase, storage: UploadStorage, uploadId: string): Promise<void> {
  const upload = await findPrivateUpload(db, uploadId);

  if (!upload) {
    return;
  }

  // The record goes last: while it exists, erasure still removes a file that could not be removed now.
  try { await storage.remove(upload.storageKey); }
  catch { return; }
  await db.execute("DELETE FROM private_uploads WHERE id = $1", [upload.id]);
}

export function privateUploadPath(upload: Pick<PrivateUploadRecord, "id"> | string): string {
  const id = typeof upload === "string" ? upload : upload.id;
  return `/uploads/${encodeURIComponent(id)}`;
}

export function productImagePath(upload: Pick<PrivateUploadRecord, "id"> | string): string {
  const id = typeof upload === "string" ? upload : upload.id;
  return `/product-images/${encodeURIComponent(id)}`;
}

export function productImageIdFromPath(path: string): string | undefined {
  return /^\/product-images\/([0-9a-f-]{36})$/i.exec(path.trim())?.[1];
}

export async function requirePrivateUpload(
  db: AppDatabase,
  path: string,
  input: {
    label: string;
    orderId?: string;
    ownerUserId?: string;
    purpose: PrivateUploadPurpose;
  },
): Promise<PrivateUploadRecord> {
  const id = privateUploadIdFromPath(path);
  const upload = id ? await findPrivateUpload(db, id) : undefined;

  if (
    !upload ||
    upload.purpose !== input.purpose ||
    (input.ownerUserId && upload.ownerUserId !== input.ownerUserId) ||
    (input.orderId && upload.orderId !== input.orderId)
  ) {
    throw new Error(`${input.label} must be uploaded through Neo private storage.`);
  }

  return upload;
}

export async function findPrivateUpload(db: AppDatabase, id: string): Promise<PrivateUploadRecord | undefined> {
  const row = await db.queryOne<PrivateUploadRow>("SELECT * FROM private_uploads WHERE id = $1", [id]);
  return row ? mapPrivateUpload(row) : undefined;
}

export async function getPrivateUpload(db: AppDatabase, id: string): Promise<PrivateUploadRecord> {
  const upload = await findPrivateUpload(db, id);

  if (!upload) {
    throw new Error(`Private upload not found: ${id}`);
  }

  return upload;
}

export function privateUploadIdFromPath(path: string): string | undefined {
  const match = /^\/uploads\/([0-9a-f-]{36})$/i.exec(path.trim());
  return match?.[1];
}

function createLocalUploadStorage(env: RuntimeEnv): UploadStorage {
  const root = resolve(process.cwd(), env.PRIVATE_UPLOAD_DIR ?? join(tmpdir(), "neo-private-uploads"));

  return {
    async get(key) {
      return readFileSync(localUploadPath(root, key));
    },
    async getRange(key, start, end, size) {
      const file = await open(localUploadPath(root, key));
      try {
        if ((await file.stat()).size !== size) return undefined;
        const data = Buffer.alloc(end - start + 1);
        return (await file.read(data, 0, data.length, start)).bytesRead === data.length ? data : undefined;
      } finally {
        await file.close();
      }
    },
    async put(key, file) {
      const path = localUploadPath(root, key);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, file.data, { flag: "wx" });
    },
    async remove(key) {
      rmSync(localUploadPath(root, key), { force: true });
    },
  };
}

function createMinioUploadStorage(env: RuntimeEnv, limits: StorageLimits): UploadStorage {
  const { bucket, client } = minioClientFromEnv(env, "current", limits);
  const region = env.MINIO_REGION ?? "us-east-1";
  let ready: Promise<void> | undefined;

  async function ensureBucket(): Promise<void> {
    ready ??= minioBucketExists(client, bucket).then(async (exists) => {
      if (!exists) {
        await client.within(0, (s3, abortSignal) => s3.send(new CreateBucketCommand({
          Bucket: bucket,
          ...(region === "us-east-1" ? {} : { CreateBucketConfiguration: { LocationConstraint: region as BucketLocationConstraint } }),
        }), { abortSignal }));
      }
    }).catch((error: unknown) => {
      // Ask again next time, or one failure would switch storage off until a restart.
      ready = undefined;
      throw error;
    });
    await ready;
  }

  return {
    async get(key, signal) {
      await ensureBucket();
      return readMinioObject(client, bucket, key, signal);
    },
    async getRange(key, start, end, size, signal) {
      await ensureBucket();
      return await client.within(end - start + 1, async (s3, deadline) => {
        const abortSignal = signal ? AbortSignal.any([deadline, signal]) : deadline;
        return await exactPart(await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key, Range: `bytes=${start}-${end}` }), { abortSignal }), start, end, size);
      });
    },
    async put(key, file) {
      await ensureBucket();
      await putMinioObject(client, bucket, key, file);
    },
    async remove(key, options) {
      await ensureBucket();
      await client.within(0, async (s3, deadline) => {
        const remove = (abortSignal: AbortSignal) => s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }), { abortSignal });
        // A rollback loses the only record of this new key. Reserve half the same deadline for one more delete.
        if (options?.rollback) {
          const first = AbortSignal.any([deadline, AbortSignal.timeout(Math.floor(limits.totalMs / 2))]);
          try { return await remove(first); }
          catch (error) {
            if (deadline.aborted || (!first.aborted && !gaveNoAnswer(error))) throw error;
          }
        }
        return remove(deadline);
      });
    },
  };
}

function minioClientFromEnv(env: RuntimeEnv, credential: "current" | "invalid", limits = STORAGE_LIMITS): { bucket: string; client: StorageClient } {
  const endpoint = new URL(required(env.MINIO_ENDPOINT, "MINIO_ENDPOINT"));
  const bucket = required(env.MINIO_BUCKET, "MINIO_BUCKET");
  const s3 = new S3Client({
    credentials: {
      accessKeyId: credential === "current" ? required(env.MINIO_ACCESS_KEY, "MINIO_ACCESS_KEY") : "invalid-provider-canary-access",
      secretAccessKey: credential === "current" ? required(env.MINIO_SECRET_KEY, "MINIO_SECRET_KEY") : "invalid-provider-canary-secret",
    },
    endpoint: endpoint.origin,
    region: env.MINIO_REGION ?? "us-east-1",
    forcePathStyle: true,
    // The default of 50 lets requests wait for a socket, and their time would run out while they wait.
    requestHandler: { httpAgent: { maxSockets: 500 }, httpsAgent: { maxSockets: 500 } },
  });
  return { bucket, client: { within: (bytes, run) => withinLimits(limits, bytes, (signal, allow) => run(s3, signal, allow)) } };
}

type StorageWork<T> = (s3: S3Client, abortSignal: AbortSignal, allow: (bytes: number) => void) => Promise<T>;
type StorageClient = { within<T>(bytes: number, run: StorageWork<T>): Promise<T> };

function gaveNoAnswer(error: unknown): boolean {
  const { name, code, $metadata } = (error ?? {}) as { name?: string; code?: unknown; $metadata?: { httpStatusCode?: number } };
  return name === "TimeoutError" || (typeof code === "string" && /^E(?!RR_)/.test(code)) || ($metadata?.httpStatusCode ?? 0) >= 500;
}

/** Covers every attempt of the S3 client and the reading of the answer. The abort closes the socket. */
async function withinLimits<T>(
  limits: StorageLimits, bytes: number, run: (signal: AbortSignal, allow: (bytes: number) => void) => Promise<T>,
): Promise<T> {
  const started = performance.now();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const allow = (size: number) => {
    clearTimeout(timer);
    const limit = limits.totalMs + size / limits.bytesPerSecond * 1_000;
    timer = setTimeout(() => controller.abort(), limit - (performance.now() - started));
  };
  allow(bytes);
  try { return await run(controller.signal, allow); }
  catch (error) {
    if (controller.signal.aborted) throw new UploadStorageTimeoutError();
    throw gaveNoAnswer(error) ? new UploadStorageTimeoutError(error) : error;
  }
  finally { clearTimeout(timer); }
}

function isMissingMinioObject(error: unknown): boolean {
  const code = error instanceof Error ? error.name : "";
  return code === "NoSuchKey" || code === "NotFound";
}

async function minioBucketExists(client: StorageClient, bucket: string): Promise<boolean> {
  try {
    await client.within(0, (s3, abortSignal) => s3.send(new HeadBucketCommand({ Bucket: bucket }), { abortSignal }));
    return true;
  } catch (error) {
    if (isMissingMinioObject(error)) return false;
    throw error;
  }
}

/**
 * The part that was asked for, or undefined when storage answered with anything else, such as the whole file or other bytes.
 * Reading stops at the first byte too many. Leaving the loop, or an abort, closes the connection to storage.
 */
async function exactPart({ Body, ContentLength, ContentRange }: GetObjectCommandOutput, start: number, end: number, size: number): Promise<Buffer | undefined> {
  if (!Body) throw new Error("Object storage returned no body.");
  const body = Body as Readable, length = end - start + 1;
  if (ContentRange !== `bytes ${start}-${end}/${size}` || (ContentLength ?? length) !== length) { body.destroy(); return undefined; }
  const chunks: Buffer[] = [];
  let read = 0;
  for await (const chunk of body) {
    read += chunk.length;
    if (read > length) return undefined;
    chunks.push(chunk);
  }
  return read === length ? Buffer.concat(chunks, length) : undefined;
}

async function putMinioObject(client: StorageClient, bucket: string, key: string, file: { contentType: string; data: Buffer }): Promise<void> {
  await client.within(file.data.byteLength, (s3, abortSignal) =>
    s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: file.data, ContentType: file.contentType }), { abortSignal }));
}

async function readMinioObject(client: StorageClient, bucket: string, key: string, signal?: AbortSignal): Promise<Buffer> {
  return await client.within(0, async (s3, deadline, allow) => {
    const abortSignal = signal ? AbortSignal.any([deadline, signal]) : deadline;
    const { Body, ContentLength } = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }), { abortSignal });
    if (!Body) throw new Error("Object storage returned no body.");
    allow(ContentLength ?? 0);
    return Buffer.from(await Body.transformToByteArray());
  });
}

function localUploadPath(root: string, key: string): string {
  return join(root, ...key.split("/"));
}

function mapPrivateUpload(row: PrivateUploadRow): PrivateUploadRecord {
  return {
    id: row.id,
    ownerUserId: row.owner_user_id,
    orderId: row.order_id ?? undefined,
    purpose: row.purpose,
    originalName: row.original_name,
    contentType: row.content_type,
    byteSize: row.byte_size,
    storageKey: row.storage_key,
    createdAt: row.created_at,
  };
}

function normalizeContentType(value: string): string {
  return required(value.split(";")[0]?.toLowerCase(), "Upload content type");
}

function uploadExtension(purpose: PrivateUploadPurpose, fileName: string, contentType: string): string {
  const allowed = UPLOAD_TYPES[purpose][contentType];

  if (!allowed) {
    throw new Error(
      purpose === "payment_receipt"
        ? "Receipt upload must be a JPG, PNG, WEBP, or PDF file."
        : purpose === "seller_product_image"
          ? "Product photo must be a JPG, PNG, or WEBP file."
          : "Evidence upload must be a supported photo or video file.",
    );
  }

  const extension = extname(fileName).toLowerCase();

  if (extension && !allowed.includes(extension)) {
    throw new Error("Upload file extension does not match the selected file type.");
  }

  return extension || (allowed[0] ?? ".bin");
}

function safeFileName(fileName: string): string {
  return (basename(fileName).replace(/[^A-Za-z0-9._ -]/g, "_").slice(0, 120) || "upload").trim();
}

export function looksLikeContentType(data: Buffer, contentType: string): boolean {
  if (contentType === "application/pdf") return data.subarray(0, 5).toString("ascii") === "%PDF-";
  if (contentType === "image/gif") return ["GIF87a", "GIF89a"].includes(data.subarray(0, 6).toString("ascii"));
  if (contentType === "image/jpeg") return data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
  if (contentType === "image/png") return data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (contentType === "image/webp") return data.subarray(0, 4).toString("ascii") === "RIFF" && data.subarray(8, 12).toString("ascii") === "WEBP";
  if (contentType === "video/mp4" || contentType === "video/quicktime") return data.length > 12 && data.subarray(4, 8).toString("ascii") === "ftyp";
  if (contentType === "video/webm") return data.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
  return false;
}

function required(value: string | undefined, label: string): string {
  const trimmed = value?.trim();

  if (!trimmed) {
    throw new Error(`${label} is required.`);
  }

  return trimmed;
}
