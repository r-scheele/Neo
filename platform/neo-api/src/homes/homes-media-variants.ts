import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { AppDatabase } from '../shared/db';
import { UploadStorageTimeoutError, type UploadStorage } from '../shared/uploads';
import { HOMES_MAX_VIDEO_BYTES } from './homes-listings';

const run = promisify(execFile);
const IMAGE_LIMIT = 5_000_000;
const VIDEO_LIMIT = 16_000_000;
const CHAPTER_SECONDS = 60;
const MAX_CHAPTERS = 20;
export const chapterCount = (seconds: number) => Math.ceil(seconds / CHAPTER_SECONDS);
export function photoCaptureDate(data: Buffer, type: string, now = new Date().toISOString()): string | undefined {
  const dates = new Set<string>();
  const readExif = (raw: Buffer) => {
    try {
      const tiff = raw.subarray(raw.subarray(0, 6).equals(Buffer.from('Exif\0\0')) ? 6 : 0);
      if (tiff.length < 8 || tiff.length > 65_536) return;
      const order = tiff.subarray(0, 2).toString('latin1');
      if (order !== 'II' && order !== 'MM') return;
      const u16 = (offset: number) => order === 'II' ? tiff.readUInt16LE(offset) : tiff.readUInt16BE(offset);
      const u32 = (offset: number) => order === 'II' ? tiff.readUInt32LE(offset) : tiff.readUInt32BE(offset);
      if (u16(2) !== 42) return;
      const entry = (offset: number, tag: number) => {
        if (offset < 8) return undefined;
        const count = u16(offset);
        if (count > 128 || offset + 2 + count * 12 > tiff.length) return undefined;
        for (let i = 0; i < count; i++) { const at = offset + 2 + i * 12; if (u16(at) === tag) return at; }
        return undefined;
      };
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
  };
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
  return dates.size === 1 ? [...dates][0] : undefined;
}
type SourceMedia = { id: string; tenant_id: string; storage_key: string; content_type: string; byte_size: number; content_sha256: string };
export type MediaChapter = { id: string; chapter_index: number; start_seconds: number; duration_seconds: number; total_duration_seconds: number; storage_key: string; byte_size: number; content_sha256: string };

async function registerDerivedKey(db: AppDatabase, media: SourceMedia, key: string): Promise<void> {
  await db.execute('INSERT INTO homes_media_cleanup (storage_key,tenant_id,media_id,created_at) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [key, media.tenant_id, media.id, new Date().toISOString()]);
}

/**
 * Stores a file that already has a cleanup record. A store that fails may still arrive, so its removal waits a minute
 * more, also for the cleanups that take records of any age.
 */
export async function storeRecordedFile(db: AppDatabase, storage: UploadStorage, key: string, file: { contentType: string; data: Buffer }): Promise<void> {
  try { await storage.put(key, file); }
  catch (error) {
    await db.execute("UPDATE homes_media_cleanup SET created_at=$1 WHERE storage_key=$2", [new Date(Date.now() + 60_000).toISOString(), key]).catch(() => undefined);
    throw error;
  }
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

// Cameras and editors write about ten. A small file with many more can take seconds to open on a phone.
const MAX_SCANS = 30;
// What a JPEG needs between scans: Huffman tables, the next scan, quantization tables, restart interval, the end.
const BETWEEN_SCANS = new Set([0xc4, 0xda, 0xdb, 0xdd, 0xd9]);

/**
 * A photo without its metadata. Progressive JPEGs hold several scans, and HDR phones add a second picture
 * after the end of the first: only the first picture is kept. Metadata hidden between scans is refused.
 */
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
  let scans = 0;
  while (offset < data.length) {
    if (data[offset] !== 255) throw new Error('Invalid JPEG');
    let cursor = offset + 1;
    while (data[cursor] === 255) cursor++;
    const marker = data[cursor];
    if (scans && !(marker !== undefined && BETWEEN_SCANS.has(marker))) throw new Error('Unsupported late metadata');
    if (marker === 0xda) {
      if (++scans > MAX_SCANS) throw new Error('Too many scans');
      if (cursor + 3 > data.length) throw new Error('Invalid scan');
      const size = data.readUInt16BE(cursor + 1);
      let scan = cursor + 1 + size;
      if (size < 2 || scan > data.length) throw new Error('Invalid scan');
      let end: number | undefined;
      while (scan < data.length && end === undefined) {
        const start = scan;
        if (data[scan++] !== 255) continue;
        while (data[scan] === 255) scan++;
        const next = data[scan++];
        if (next !== 0 && !(next !== undefined && next >= 0xd0 && next <= 0xd7)) end = start;
      }
      if (end === undefined) throw new Error('Incomplete JPEG');
      parts.push(data.subarray(offset, end));
      offset = end;
      continue;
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

async function validatePhoto(data: Buffer, type: 'image/jpeg' | 'image/png'): Promise<void> {
  await withMediaFile(data, type === 'image/jpeg' ? 'jpg' : 'png', async input => {
    const { stdout } = await run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,width,height', '-of', 'json', input], { timeout: 10_000, maxBuffer: 64_000, windowsHide: true });
    const stream = (JSON.parse(stdout) as { streams?: { codec_name?: string; width?: number; height?: number }[] }).streams?.[0];
    if (stream?.codec_name !== (type === 'image/jpeg' ? 'mjpeg' : 'png') || !stream.width || !stream.height || stream.width > 8192 || stream.height > 8192) throw new Error('Photo dimensions or codec unavailable');
    await run('ffmpeg', ['-nostdin', '-v', 'error', '-xerror', '-i', input, '-frames:v', '1', '-f', 'null', '-'], { timeout: 10_000, maxBuffer: 64_000, windowsHide: true });
  });
}

export async function preparedPhoto(db: AppDatabase, storage: UploadStorage, media: SourceMedia): Promise<{ storageKey: string; contentType: string; captureDate?: string }> {
  const original = await storage.get(media.storage_key);
  if (original.length !== Number(media.byte_size) || original.length > IMAGE_LIMIT || createHash('sha256').update(original).digest('hex') !== media.content_sha256) throw new Error('Photo bytes changed');
  const captureDate = photoCaptureDate(original, media.content_type);
  if (media.content_type !== 'image/webp') {
    const sanitized = safePhoto(original, media.content_type);
    await validatePhoto(sanitized, media.content_type as 'image/jpeg' | 'image/png');
    return { captureDate, storageKey: media.storage_key, contentType: media.content_type };
  }
  if (original.length < 16 || original.toString('ascii', 0, 4) !== 'RIFF' || original.toString('ascii', 8, 12) !== 'WEBP') throw new Error('Invalid WebP');
  const existing = await db.queryOne<{ storage_key: string; content_sha256: string }>('SELECT storage_key,content_sha256 FROM homes_media_images WHERE tenant_id=$1 AND media_id=$2', [media.tenant_id, media.id]);
  if (existing) {
    try {
      const bytes = safePhoto(await storage.get(existing.storage_key), 'image/jpeg');
      if (createHash('sha256').update(bytes).digest('hex') !== existing.content_sha256) throw new Error('Converted photo changed');
      await validatePhoto(bytes, 'image/jpeg');
      return { captureDate, storageKey: existing.storage_key, contentType: 'image/jpeg' };
    } catch (error) {
      if (error instanceof UploadStorageTimeoutError) throw error;
      await db.transaction(async tx => {
        await registerDerivedKey(tx, media, existing.storage_key);
        await tx.execute('DELETE FROM homes_media_images WHERE tenant_id=$1 AND media_id=$2', [media.tenant_id, media.id]);
      });
      await drainHomesMediaCleanup(db, storage, 20, 0).catch(() => undefined);
    }
  }
  const image = await withMediaFile(original, 'webp', async (input, directory) => {
    const output = join(directory, 'converted.jpg');
    await run('ffmpeg', ['-nostdin', '-v', 'error', '-xerror', '-threads', '1', '-protocol_whitelist', 'file', '-f', 'webp_pipe', '-i', input, '-frames:v', '1', '-vf', "scale='min(1600,iw)':'min(1600,ih)':force_original_aspect_ratio=decrease", '-q:v', '5', '-y', output], { timeout: 10_000, maxBuffer: 64_000, windowsHide: true });
    return safePhoto(await readFile(output), 'image/jpeg');
  });
  await validatePhoto(image, 'image/jpeg');
  const key = `homes/${media.tenant_id}/native/${media.id}/${randomUUID()}.jpg`;
  try {
    const inserted = await db.withAdvisoryLock(`homes-derived:${key}`, async () => {
      await registerDerivedKey(db, media, key);
      await storeRecordedFile(db, storage, key, { contentType: 'image/jpeg', data: image });
      return await db.transaction(async tx => {
        const current = await tx.queryOne<{ status: string }>('SELECT status FROM homes_listing_media WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [media.tenant_id, media.id]);
        if (current?.status !== 'approved') throw new Error('Photo permission was revoked');
        return await tx.execute('INSERT INTO homes_media_images (tenant_id,media_id,storage_key,byte_size,content_sha256,created_at) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (tenant_id,media_id) DO NOTHING', [media.tenant_id, media.id, key, image.length, createHash('sha256').update(image).digest('hex'), new Date().toISOString()]);
      });
    });
    if (inserted.changes !== 1) {
      await drainHomesMediaCleanup(db, storage, 20, 0);
      const winner = await db.queryOne<{ storage_key: string }>('SELECT storage_key FROM homes_media_images WHERE tenant_id=$1 AND media_id=$2', [media.tenant_id, media.id]);
      if (!winner) throw new Error('Photo preparation changed');
      return { captureDate, storageKey: winner.storage_key, contentType: 'image/jpeg' };
    }
    await retireDerivedKey(db, media, key);
  } catch (error) {
    await drainHomesMediaCleanup(db, storage, 20, 0).catch(() => undefined);
    throw error;
  }
  return { captureDate, storageKey: key, contentType: 'image/jpeg' };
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
      } catch (error) {
        if (error instanceof UploadStorageTimeoutError) throw error;
        return false;
      }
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
      } catch (error) {
        if (error instanceof UploadStorageTimeoutError) throw error;
        /* Rebuild the missing chapter. */
      }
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
        await storeRecordedFile(db, storage, chapter.storage_key, { contentType: 'video/mp4', data });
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
