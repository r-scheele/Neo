import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { AppDatabase } from '../shared/db';
import type { UploadStorage } from '../shared/uploads';
import { HOMES_MAX_VIDEO_BYTES } from './homes-listings';

const run = promisify(execFile);
const IMAGE_LIMIT = 5_000_000;
const VIDEO_LIMIT = 16_000_000;
const COPY_EDGE = 1_600;
const COPY_STEP_MS = 5_000;
// Each copy may hold a database connection while it is stored, so a rush must not take the whole pool.
const MAX_COPIES_AT_ONCE = 3;
let copiesInProgress = 0;
const COPY_PAUSE_MS = 60_000;
let copiesPausedAt = 0;
const LATE_WRITE_MS = 60 * 60_000;
const MAX_REMEMBERED_ORIGINALS = 5_000;
// Photos whose copy is not better, by content hash, so they are not converted again on every view.
const bestAsStored = new Set<string>();
// Only a successful probe and decode of the original count. A discarded conversion checked its copy instead.
const validatedOriginals = new Set<string>();
const COPY_RETRY_MS = 10 * 60_000;
// When converting a photo last failed, by content hash, so one bad photo cannot slow every view of it.
const conversionFailedAt = new Map<string, number>();
// Turns the pixels the way the EXIF orientation tag asks, because copies carry no metadata.
const UPRIGHT: Record<number, string> = { 2: 'hflip', 3: 'hflip,vflip', 4: 'vflip', 5: 'transpose=0', 6: 'transpose=1', 7: 'transpose=3', 8: 'transpose=2' };
const CHAPTER_SECONDS = 60;
const MAX_CHAPTERS = 20;
export const chapterCount = (seconds: number) => Math.ceil(seconds / CHAPTER_SECONDS);
function readTiff(raw: Buffer) {
  const tiff = raw.subarray(raw.subarray(0, 6).equals(Buffer.from('Exif\0\0')) ? 6 : 0);
  if (tiff.length < 8 || tiff.length > 65_536) return undefined;
  const order = tiff.subarray(0, 2).toString('latin1');
  if (order !== 'II' && order !== 'MM') return undefined;
  const u16 = (offset: number) => order === 'II' ? tiff.readUInt16LE(offset) : tiff.readUInt16BE(offset);
  const u32 = (offset: number) => order === 'II' ? tiff.readUInt32LE(offset) : tiff.readUInt32BE(offset);
  if (u16(2) !== 42) return undefined;
  const entry = (offset: number, tag: number) => {
    if (offset < 8) return undefined;
    const count = u16(offset);
    if (count > 128 || offset + 2 + count * 12 > tiff.length) return undefined;
    for (let i = 0; i < count; i++) { const at = offset + 2 + i * 12; if (u16(at) === tag) return at; }
    return undefined;
  };
  return { tiff, u16, u32, entry };
}

function eachExif(data: Buffer, type: string, readExif: (raw: Buffer) => void): void {
  if (type === 'image/jpeg' && data[0] === 255 && data[1] === 216) {
    for (let offset = 2; offset + 4 <= data.length;) {
      if (data[offset] !== 255) break;
      const marker = data[offset + 1];
      if (marker === 0xda || marker === 0xd9) break;
      const length = data.readUInt16BE(offset + 2), end = offset + 2 + length;
      if (length < 2 || end > data.length) break;
      if (marker === 0xe1 && data.subarray(offset + 4, offset + 10).equals(Buffer.from('Exif\0\0'))) readExif(data.subarray(offset + 4, end));
      offset = end;
    }
  } else if (type === 'image/png' || type === 'image/webp') {
    for (let offset = type === 'image/png' ? 8 : 12; offset + 12 <= data.length;) {
      const png = type === 'image/png';
      const length = png ? data.readUInt32BE(offset) : data.readUInt32LE(offset + 4);
      const kind = data.subarray(offset + (png ? 4 : 0), offset + (png ? 8 : 4)).toString('latin1');
      const at = offset + 8, end = at + length;
      if (end > data.length) break;
      if (kind === (png ? 'eXIf' : 'EXIF')) readExif(data.subarray(at, end));
      offset = end + (png ? 4 : length % 2);
    }
  }
}

function photoOrientation(data: Buffer, type: string): number {
  let orientation = 1;
  eachExif(data, type, raw => {
    try {
      const exif = readTiff(raw), at = exif?.entry(exif.u32(4), 0x0112);
      if (exif && at !== undefined && exif.u16(at + 2) === 3 && exif.u16(at + 8) in UPRIGHT) orientation = exif.u16(at + 8);
    } catch { /* Malformed metadata leaves the photo as stored. */ }
  });
  return orientation;
}

export function photoCaptureDate(data: Buffer, type: string, now = new Date().toISOString()): string | undefined {
  const dates = new Set<string>();
  eachExif(data, type, raw => {
    try {
      const exif = readTiff(raw);
      if (!exif) return;
      const { tiff, u16, u32, entry } = exif;
      const pointer = entry(u32(4), 0x8769);
      if (pointer === undefined || u16(pointer + 2) !== 4 || u32(pointer + 4) !== 1) return;
      const date = entry(u32(pointer + 8), 0x9003);
      if (date === undefined || u16(date + 2) !== 2 || u32(date + 4) !== 20) return;
      const at = u32(date + 8);
      if (at < 8 || at + 20 > tiff.length || tiff[at + 19] !== 0) return;
      const value = tiff.subarray(at, at + 19).toString('latin1');
      if (!/^\d{4}:\d{2}:\d{2} \d{2}:\d{2}:\d{2}$/.test(value)) return;
      const iso = value.slice(0, 10).replaceAll(':', '-') + 'T' + value.slice(11) + 'Z';
      const parsed = new Date(iso);
      if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 19) !== iso.slice(0, 19) || iso < '1900' || iso.slice(0, 10) > now.slice(0, 10)) return;
      dates.add(iso.slice(0, 10));
    } catch { /* Missing or malformed metadata leaves the capture date unknown. */ }
  });
  return dates.size === 1 ? [...dates][0] : undefined;
}
type SourceMedia = { id: string; tenant_id: string; storage_key: string; content_type: string; byte_size: number; content_sha256: string };
export type MediaChapter = { id: string; chapter_index: number; start_seconds: number; duration_seconds: number; total_duration_seconds: number; storage_key: string; byte_size: number; content_sha256: string };

async function registerDerivedKey(db: AppDatabase, media: SourceMedia, key: string, delayMs = 0): Promise<void> {
  await db.execute('INSERT INTO homes_media_cleanup (storage_key,tenant_id,media_id,created_at) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [key, media.tenant_id, media.id, new Date(Date.now() + delayMs).toISOString()]);
}

async function retireDerivedKey(db: AppDatabase, media: SourceMedia, key: string): Promise<void> {
  await db.transaction(async tx => {
    const current = await tx.queryOne<{ status: string }>('SELECT status FROM homes_listing_media WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [media.tenant_id, media.id]);
    const referenced = await tx.queryOne('SELECT storage_key FROM homes_media_images WHERE storage_key=$1 UNION ALL SELECT storage_key FROM homes_media_chapters WHERE storage_key=$1', [key]);
    if (current?.status === 'approved' && referenced) await tx.execute('DELETE FROM homes_media_cleanup WHERE storage_key=$1', [key]);
  });
}

export async function drainHomesMediaCleanup(db: AppDatabase, storage: UploadStorage, limit = 20, minimumAgeMs = 60_000): Promise<number> {
  return await db.transaction(async tx => {
    const rows = await tx.query<{ storage_key: string }>('SELECT storage_key FROM homes_media_cleanup WHERE created_at<=$1 ORDER BY created_at LIMIT $2 FOR UPDATE SKIP LOCKED', [new Date(Date.now() - minimumAgeMs).toISOString(), limit]);
    let removed = 0;
    for (const row of rows) {
      const lock = await tx.queryOne<{ acquired: boolean }>('SELECT pg_try_advisory_xact_lock(hashtext($1)) AS acquired', [`homes-derived:${row.storage_key}`]);
      if (!lock?.acquired) continue;
      const referenced = await tx.queryOne('SELECT storage_key FROM homes_media_images WHERE storage_key=$1 UNION ALL SELECT storage_key FROM homes_media_chapters WHERE storage_key=$1', [row.storage_key]);
      if (!referenced) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([storage.remove(row.storage_key), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Homes media cleanup timed out')), 3_000); })]);
        } catch { continue; }
        finally { if (timer) clearTimeout(timer); }
        removed++;
      }
      await tx.execute('DELETE FROM homes_media_cleanup WHERE storage_key=$1', [row.storage_key]);
    }
    return removed;
  });
}

export function safePhoto(data: Buffer, type: string): Buffer {
  if (!data.length || data.length > IMAGE_LIMIT) throw new Error('Photo exceeds supported size');
  if (type === 'image/png') {
    const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    if (!data.subarray(0, 8).equals(signature)) throw new Error('Invalid PNG');
    const parts: Buffer[] = [signature];
    let offset = 8;
    while (offset + 12 <= data.length) {
      const length = data.readUInt32BE(offset), end = offset + 12 + length;
      if (end > data.length) throw new Error('Invalid PNG');
      const kind = data.subarray(offset + 4, offset + 8).toString('ascii');
      if (['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS'].includes(kind)) parts.push(data.subarray(offset, end));
      offset = end;
      if (kind === 'IEND') return Buffer.concat(parts);
    }
    throw new Error('Incomplete PNG');
  }
  if (type !== 'image/jpeg' || data[0] !== 255 || data[1] !== 216) throw new Error('Unsupported photo');
  const parts: Buffer[] = [data.subarray(0, 2)];
  let offset = 2;
  while (offset < data.length) {
    if (data[offset] !== 255) throw new Error('Invalid JPEG');
    let cursor = offset + 1;
    while (data[cursor] === 255) cursor++;
    const marker = data[cursor];
    if (marker === 0xda) {
      if (cursor + 3 > data.length) throw new Error('Invalid scan');
      const size = data.readUInt16BE(cursor + 1);
      let scan = cursor + 1 + size;
      if (size < 2 || scan > data.length) throw new Error('Invalid scan');
      while (scan < data.length) {
        if (data[scan++] !== 255) continue;
        while (data[scan] === 255) scan++;
        const next = data[scan++];
        if (next === 0 || (next !== undefined && next >= 0xd0 && next <= 0xd7)) continue;
        if (next === 0xd9 && scan === data.length) {
          parts.push(data.subarray(offset));
          return Buffer.concat(parts);
        }
        throw new Error('Unsupported late metadata, extra scan or trailing payload');
      }
      throw new Error('Incomplete JPEG');
    }
    if (marker === 0xd9) {
      parts.push(data.subarray(offset, cursor + 1));
      return Buffer.concat(parts);
    }
    if (marker === undefined || cursor + 3 > data.length) throw new Error('Invalid JPEG');
    const length = data.readUInt16BE(cursor + 1), end = cursor + 1 + length;
    if (length < 2 || end > data.length) throw new Error('Invalid JPEG');
    if (!(marker >= 0xe0 && marker <= 0xef) && marker !== 0xfe) parts.push(data.subarray(offset, end));
    offset = end;
  }
  throw new Error('Incomplete JPEG');
}

async function withMediaFile<T>(data: Buffer, extension: string, action: (input: string, directory: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), 'neo-homes-media-'));
  try {
    const input = join(directory, `source.${extension}`);
    await writeFile(input, data, { mode: 0o600 });
    return await action(input, directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function probe(path: string, format = 'mov'): Promise<{ duration: number; videoCodec: string; audioCodec?: string; width: number; height: number }> {
  const { stdout } = await run('ffprobe', ['-v', 'error', '-protocol_whitelist', 'file', '-format_whitelist', format, '-show_entries', 'format=duration:stream=codec_type,codec_name,width,height', '-of', 'json', path], { timeout: 3_000, maxBuffer: 64_000, windowsHide: true });
  const parsed = JSON.parse(stdout) as { format?: { duration?: string }; streams?: { codec_type?: string; codec_name?: string; width?: number; height?: number }[] };
  const video = parsed.streams?.find(s => s.codec_type === 'video');
  const audio = parsed.streams?.find(s => s.codec_type === 'audio');
  const duration = Number(parsed.format?.duration);
  if (!video || !Number.isFinite(duration) || duration <= 0 || duration > MAX_CHAPTERS * CHAPTER_SECONDS || !video.width || !video.height || video.width > 8192 || video.height > 8192) throw new Error('Video duration or dimensions unavailable or unsupported');
  return { duration, videoCodec: video.codec_name ?? '', audioCodec: audio?.codec_name, width: video.width, height: video.height };
}

type StillType = 'image/jpeg' | 'image/png';
const stillExtension = (type: StillType) => type === 'image/jpeg' ? 'jpg' : 'png';

async function probePhoto(input: string, type: StillType): Promise<{ width: number; height: number; pixels: string }> {
  const { stdout } = await run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,width,height,pix_fmt', '-of', 'json', input], { timeout: 10_000, maxBuffer: 64_000, windowsHide: true });
  const stream = (JSON.parse(stdout) as { streams?: { codec_name?: string; width?: number; height?: number; pix_fmt?: string }[] }).streams?.[0];
  if (stream?.codec_name !== (type === 'image/jpeg' ? 'mjpeg' : 'png') || !stream.width || !stream.height || stream.width > 8192 || stream.height > 8192) throw new Error('Photo dimensions or codec unavailable');
  return { width: stream.width, height: stream.height, pixels: stream.pix_fmt ?? '' };
}

async function decodePhoto(input: string): Promise<void> {
  await run('ffmpeg', ['-nostdin', '-v', 'error', '-xerror', '-i', input, '-frames:v', '1', '-f', 'null', '-'], { timeout: 10_000, maxBuffer: 64_000, windowsHide: true });
}

async function validatePhoto(data: Buffer, type: StillType): Promise<void> {
  await withMediaFile(data, stillExtension(type), async input => {
    await probePhoto(input, type);
    await decodePhoto(input);
  });
}

async function writeCopy(input: string, directory: string, format: string, timeout: number, turn?: string): Promise<Buffer> {
  const output = join(directory, 'converted.jpg');
  await run('ffmpeg', ['-nostdin', '-v', 'error', '-xerror', '-threads', '1', '-protocol_whitelist', 'file', '-f', format, '-i', input, '-frames:v', '1', '-vf', `scale='min(${COPY_EDGE},iw)':'min(${COPY_EDGE},ih)':force_original_aspect_ratio=decrease${turn ? `,${turn}` : ''}`, '-q:v', '5', '-y', output], { timeout, maxBuffer: 64_000, windowsHide: true });
  const copy = safePhoto(await readFile(output), 'image/jpeg');
  await validatePhoto(copy, 'image/jpeg');
  return copy;
}

/** An upright copy of a sanitized JPEG or PNG, or nothing when the photo, now fully decoded, is better sent as it is. */
async function smallerCopy(sanitized: Buffer, type: StillType, orientation: number, validationKey: string): Promise<Buffer | undefined> {
  return await withMediaFile(sanitized, stillExtension(type), async (input, directory) => {
    const photo = await probePhoto(input, type);
    // A JPEG copy cannot keep transparency, and palette or CMYK pixels may change colour.
    const convertible = /^(?:yuvj?4(?:20|22|44|40)p|gray|rgb24)$/.test(photo.pixels);
    if (!convertible || (Math.max(photo.width, photo.height) <= COPY_EDGE && orientation === 1)) {
      await decodePhoto(input);
      rememberValidated(validationKey);
      return undefined;
    }
    const copy = await writeCopy(input, directory, type === 'image/jpeg' ? 'jpeg_pipe' : 'png_pipe', COPY_STEP_MS, UPRIGHT[orientation]);
    // A turned photo is shown upright even in the rare case that its copy is not smaller.
    return orientation !== 1 || copy.length < sanitized.length ? copy : undefined;
  });
}

/**
 * The write happens while a database connection is held, so a silent object store must not keep it. A write that failed or
 * was given up may still land, also after an error, so only `onLateSuccess` tells that the file exists. Storage trouble
 * pauses new copies for a minute.
 */
async function putWithin(storage: UploadStorage, key: string, image: Buffer, limitMs: number, onLateSuccess: () => Promise<unknown>): Promise<void> {
  const write = storage.put(key, { contentType: 'image/jpeg', data: image });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([write, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Photo copy storage timed out')), limitMs); })]);
  } catch (error) {
    copiesPausedAt = Date.now();
    void write.then(onLateSuccess).catch(() => undefined);
    throw error;
  } finally { clearTimeout(timer); }
}

function rememberValidated(key: string): void {
  if (validatedOriginals.has(key)) return;
  const [oldest] = validatedOriginals;
  if (validatedOriginals.size >= 128 && oldest) validatedOriginals.delete(oldest);
  validatedOriginals.add(key);
}

function rememberBestAsStored(contentHash: string): void {
  const [oldest] = bestAsStored;
  if (bestAsStored.size >= MAX_REMEMBERED_ORIGINALS && oldest) bestAsStored.delete(oldest);
  bestAsStored.add(contentHash);
}

function rememberFailedConversion(contentHash: string): void {
  conversionFailedAt.delete(contentHash);
  const [oldest] = conversionFailedAt.keys();
  if (conversionFailedAt.size >= MAX_REMEMBERED_ORIGINALS && oldest) conversionFailedAt.delete(oldest);
  conversionFailedAt.set(contentHash, Date.now());
}

/**
 * Checks a stored photo and names the bytes to show. WebP always gets a JPEG copy. With `renterCopy`, a large or turned
 * JPEG or PNG gets one too; if that copy cannot be made, the original is checked and shown. Leave it off where the
 * original is needed, as inspectors and staff do.
 */
export async function preparedPhoto(db: AppDatabase, storage: UploadStorage, media: SourceMedia, renterCopy = false): Promise<{ storageKey: string; contentType: string; captureDate?: string }> {
  const original = await storage.get(media.storage_key);
  if (original.length !== Number(media.byte_size) || original.length > IMAGE_LIMIT || createHash('sha256').update(original).digest('hex') !== media.content_sha256) throw new Error('Photo bytes changed');
  const captureDate = photoCaptureDate(original, media.content_type);
  if (media.content_type !== 'image/webp') {
    const type = media.content_type as StillType, sanitized = safePhoto(original, type);
    const unchanged = { captureDate, storageKey: media.storage_key, contentType: type };
    const validationKey = `${type}:${media.content_sha256}`;
    if (renterCopy && bestAsStored.has(media.content_sha256)) {
      if (!validatedOriginals.has(validationKey)) {
        await validatePhoto(sanitized, type);
        rememberValidated(validationKey);
      }
      return unchanged;
    }
    if (renterCopy) {
      let started = false;
      try {
        const copy = await storedCopy(db, storage, media, async () => {
          if (copiesInProgress >= MAX_COPIES_AT_ONCE || Math.abs(Date.now() - copiesPausedAt) < COPY_PAUSE_MS || Math.abs(Date.now() - (conversionFailedAt.get(media.content_sha256) ?? 0)) < COPY_RETRY_MS) throw new Error('No photo copy can be made now');
          started = true;
          copiesInProgress++;
          try {
            const copy = await smallerCopy(sanitized, type, photoOrientation(original, type), validationKey);
            conversionFailedAt.delete(media.content_sha256);
            return copy;
          } catch (error) { rememberFailedConversion(media.content_sha256); throw error; }
        }, COPY_STEP_MS);
        if (!copy) rememberBestAsStored(media.content_sha256);
        return copy ? { captureDate, ...copy } : unchanged;
      } catch { /* Without a copy, the original is checked and shown. */
      } finally { if (started) copiesInProgress--; }
    }
    await validatePhoto(sanitized, type);
    return unchanged;
  }
  if (original.length < 16 || original.toString('ascii', 0, 4) !== 'RIFF' || original.toString('ascii', 8, 12) !== 'WEBP') throw new Error('Invalid WebP');
  const copy = await storedCopy(db, storage, media, () => withMediaFile(original, 'webp', (input, directory) => writeCopy(input, directory, 'webp_pipe', 10_000)));
  return { captureDate, ...copy! };
}

/**
 * With `putLimitMs` the caller has the original to fall back on, so nothing may keep it waiting. The cleanup row of its
 * file then starts an hour ahead: a cleanup that ran before a slow write landed would drop the row and lose the file.
 */
async function storedCopy(db: AppDatabase, storage: UploadStorage, media: SourceMedia, make: () => Promise<Buffer | undefined>, putLimitMs?: number): Promise<{ storageKey: string; contentType: string } | undefined> {
  const key = `homes/${media.tenant_id}/native/${media.id}/${randomUUID()}.jpg`;
  let isStored = false;
  // The file exists now, so the cleanup worker may take it if it is not used.
  const dueNow = () => db.execute('UPDATE homes_media_cleanup SET created_at=$1 WHERE storage_key=$2 AND created_at>$1', [new Date().toISOString(), key]);
  const removeLeftovers = async () => {
    // Removing files can take seconds each, so this caller leaves them to the cleanup worker.
    if (putLimitMs === undefined) await drainHomesMediaCleanup(db, storage, 20, 0);
    else if (isStored) await dueNow();
  };
  const existing = await db.queryOne<{ storage_key: string; content_sha256: string }>('SELECT storage_key,content_sha256 FROM homes_media_images WHERE tenant_id=$1 AND media_id=$2', [media.tenant_id, media.id]);
  if (existing) {
    try {
      const bytes = safePhoto(await storage.get(existing.storage_key), 'image/jpeg');
      // The recorded hash is of bytes that were fully decoded before they were stored.
      if (createHash('sha256').update(bytes).digest('hex') !== existing.content_sha256) throw new Error('Converted photo changed');
      return { storageKey: existing.storage_key, contentType: 'image/jpeg' };
    } catch {
      await db.transaction(async tx => {
        await registerDerivedKey(tx, media, existing.storage_key);
        await tx.execute('DELETE FROM homes_media_images WHERE tenant_id=$1 AND media_id=$2', [media.tenant_id, media.id]);
      });
      await removeLeftovers().catch(() => undefined);
    }
  }
  const image = await make();
  if (!image) return undefined;
  // Work that starts after the lock is released must not use the lock's database session.
  const afterLock = AsyncLocalStorage.snapshot();
  try {
    const inserted = await db.withAdvisoryLock(`homes-derived:${key}`, async () => {
      await registerDerivedKey(db, media, key, putLimitMs === undefined ? 0 : LATE_WRITE_MS);
      if (putLimitMs === undefined) await storage.put(key, { contentType: 'image/jpeg', data: image });
      else await putWithin(storage, key, image, putLimitMs, () => afterLock(dueNow));
      isStored = true;
      return await db.transaction(async tx => {
        const current = await tx.queryOne<{ status: string }>('SELECT status FROM homes_listing_media WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [media.tenant_id, media.id]);
        if (current?.status !== 'approved') throw new Error('Photo permission was revoked');
        return await tx.execute('INSERT INTO homes_media_images (tenant_id,media_id,storage_key,byte_size,content_sha256,created_at) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (tenant_id,media_id) DO NOTHING', [media.tenant_id, media.id, key, image.length, createHash('sha256').update(image).digest('hex'), new Date().toISOString()]);
      });
    });
    if (inserted.changes !== 1) {
      await removeLeftovers();
      const winner = await db.queryOne<{ storage_key: string }>('SELECT storage_key FROM homes_media_images WHERE tenant_id=$1 AND media_id=$2', [media.tenant_id, media.id]);
      if (!winner) throw new Error('Photo preparation changed');
      return { storageKey: winner.storage_key, contentType: 'image/jpeg' };
    }
    await retireDerivedKey(db, media, key);
    // Erased in the meantime: the row is still there and should not wait.
    if (putLimitMs !== undefined) await dueNow().catch(() => undefined);
  } catch (error) {
    await removeLeftovers().catch(() => undefined);
    throw error;
  }
  return { storageKey: key, contentType: 'image/jpeg' };
}

export async function preparedChapters(db: AppDatabase, storage: UploadStorage, media: SourceMedia, requestedIndex?: number): Promise<MediaChapter[]> {
  if (!['video/mp4', 'video/quicktime', 'video/webm'].includes(media.content_type)) throw new Error('Unsupported walkthrough');
  const original = await storage.get(media.storage_key);
  if (!original.length || original.length !== Number(media.byte_size) || original.length > HOMES_MAX_VIDEO_BYTES || createHash('sha256').update(original).digest('hex') !== media.content_sha256) throw new Error('Video bytes changed');
  const existing = await db.query<MediaChapter>('SELECT id,chapter_index,start_seconds,duration_seconds,total_duration_seconds,storage_key,byte_size,content_sha256 FROM homes_media_chapters WHERE tenant_id=$1 AND media_id=$2 ORDER BY chapter_index', [media.tenant_id, media.id]);
  if (existing.length && requestedIndex === undefined) {
    const count = chapterCount(Number(existing[0]!.total_duration_seconds));
    if (existing.length === count && existing.every((part, index) => part.chapter_index === index) && (await Promise.all(existing.map(async part => {
      try {
        const bytes = await storage.get(part.storage_key);
        return bytes.length === Number(part.byte_size) && createHash('sha256').update(bytes).digest('hex') === part.content_sha256;
      } catch { return false; }
    }))).every(Boolean)) return existing;
    await db.transaction(async tx => {
      for (const part of existing) await registerDerivedKey(tx, media, part.storage_key);
      await tx.execute('DELETE FROM homes_media_chapters WHERE tenant_id=$1 AND media_id=$2', [media.tenant_id, media.id]);
    });
    await drainHomesMediaCleanup(db, storage, 20, 0).catch(() => undefined);
  }
  if (requestedIndex !== undefined) {
    const part = existing.find(row => row.chapter_index === requestedIndex);
    if (part) {
      try {
        const bytes = await storage.get(part.storage_key);
        if (bytes.length === Number(part.byte_size) && createHash('sha256').update(bytes).digest('hex') === part.content_sha256) return [part];
      } catch { /* Rebuild the missing chapter. */ }
      await db.transaction(async tx => {
        await registerDerivedKey(tx, media, part.storage_key);
        await tx.execute('DELETE FROM homes_media_chapters WHERE tenant_id=$1 AND media_id=$2 AND chapter_index=$3', [media.tenant_id, media.id, requestedIndex]);
      });
      await drainHomesMediaCleanup(db, storage, 20, 0).catch(() => undefined);
    }
  }
  return await withMediaFile(original, media.content_type === 'video/mp4' ? 'mp4' : media.content_type === 'video/quicktime' ? 'mov' : 'webm', async (input, directory) => {
    const sourceFormat = media.content_type === 'video/webm' ? 'matroska,webm' : 'mov';
    const source = await probe(input, sourceFormat);
    const count = chapterCount(source.duration);
    if (requestedIndex !== undefined && (!Number.isInteger(requestedIndex) || requestedIndex < 0 || requestedIndex >= count)) throw new Error('Walkthrough chapter unavailable');
    const chapters: MediaChapter[] = [];
    try {
     for (const index of requestedIndex === undefined ? Array.from({ length: count }, (_, i) => i) : [requestedIndex]) {
      const start = index * CHAPTER_SECONDS;
      const duration = Math.min(CHAPTER_SECONDS, source.duration - start);
      const output = join(directory, `chapter-${index}.mp4`);
      const compatible = original.length <= VIDEO_LIMIT && count === 1 && source.videoCodec === 'h264' && (!source.audioCodec || source.audioCodec === 'aac');
      await run('ffmpeg', ['-nostdin', '-v', 'error', '-xerror', '-threads', '1', '-protocol_whitelist', 'file', '-format_whitelist', sourceFormat, '-ss', String(start), '-i', input, '-t', String(duration), '-map', '0:v:0', '-map', '0:a:0?', '-map_metadata', '-1', '-map_metadata:s', '-1', '-map_chapters', '-1', '-sn', '-dn', ...(compatible ? ['-c:v', 'copy', '-c:a', 'copy'] : ['-vf', "scale='min(1280,iw)':'min(720,ih)':force_original_aspect_ratio=decrease", '-r', '24', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-maxrate', '900k', '-bufsize', '1800k', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '96k']), '-movflags', '+faststart', '-y', output], { timeout: 12_000, maxBuffer: 64_000, windowsHide: true });
      const data = await readFile(output);
      const actual = await probe(output);
      if (!data.length || data.length > VIDEO_LIMIT || actual.videoCodec !== 'h264' || (actual.audioCodec && actual.audioCodec !== 'aac') || actual.duration > CHAPTER_SECONDS + 1 || actual.duration < Math.max(0.01, duration - 2)) throw new Error('Walkthrough output failed codec, size or duration validation');
      await run('ffmpeg', ['-nostdin', '-v', 'error', '-xerror', '-threads', '1', '-protocol_whitelist', 'file', '-format_whitelist', 'mov', '-i', output, '-map', '0:v:0', '-map', '0:a:0?', '-f', 'null', '-'], { timeout: 8_000, maxBuffer: 64_000, windowsHide: true });
      const chapter: MediaChapter = { id: `${media.id}:${index}`, chapter_index: index, start_seconds: start, duration_seconds: actual.duration, total_duration_seconds: source.duration, storage_key: `homes/${media.tenant_id}/native/${media.id}/${randomUUID()}-chapter-${index}.mp4`, byte_size: data.length, content_sha256: createHash('sha256').update(data).digest('hex') };
      chapters.push(chapter);
      const inserted = await db.withAdvisoryLock(`homes-derived:${chapter.storage_key}`, async () => {
        await registerDerivedKey(db, media, chapter.storage_key);
        await storage.put(chapter.storage_key, { contentType: 'video/mp4', data });
        return await db.transaction(async tx => {
          const current = await tx.queryOne<{ status: string }>('SELECT status FROM homes_listing_media WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [media.tenant_id, media.id]);
          if (current?.status !== 'approved') throw new Error('Walkthrough permission was revoked');
          return await tx.execute('INSERT INTO homes_media_chapters (id,tenant_id,media_id,chapter_index,start_seconds,duration_seconds,total_duration_seconds,storage_key,byte_size,content_sha256,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (tenant_id,media_id,chapter_index) DO NOTHING', [chapter.id, media.tenant_id, media.id, index, start, actual.duration, source.duration, chapter.storage_key, data.length, chapter.content_sha256, new Date().toISOString()]);
        });
      });
      if (inserted.changes !== 1) {
        await drainHomesMediaCleanup(db, storage, 20, 0);
        const winner = await db.queryOne<MediaChapter>('SELECT id,chapter_index,start_seconds,duration_seconds,total_duration_seconds,storage_key,byte_size,content_sha256 FROM homes_media_chapters WHERE tenant_id=$1 AND media_id=$2 AND chapter_index=$3', [media.tenant_id, media.id, index]);
        if (!winner) throw new Error('Walkthrough preparation changed');
        chapters[chapters.length - 1] = winner;
      } else await retireDerivedKey(db, media, chapter.storage_key);
     }
    } catch (error) {
      if (requestedIndex === undefined) {
        for (const part of chapters) await registerDerivedKey(db, media, part.storage_key);
        await db.execute('DELETE FROM homes_media_chapters WHERE tenant_id=$1 AND media_id=$2', [media.tenant_id, media.id]);
      }
      await drainHomesMediaCleanup(db, storage, 20, 0).catch(() => undefined);
      throw error;
    }
    return chapters;
  });
}
