import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { insertAuditLogAsync } from "../shared/audit";
import type { AppDatabase } from "../shared/db";
import type { UploadStorage } from "../shared/uploads";
import type { HomesMobileSession } from "./homes-mobile-auth";
import { safePhoto, storeRecordedFile } from "./homes-media-variants";

const run = promisify(execFile);
const MAX_BYTES = 5_000_000;
type PhotoOwner = Pick<HomesMobileSession, "tenantId" | "participantId">;
type PhotoRow = { version: string; storage_key: string; content_sha256: string; byte_size: number };

export class HomesProfilePhotoError extends Error {}

export function profilePhotoPath(version: string): string {
  return `/api/homes/me/profile/photo?version=${encodeURIComponent(version)}`;
}

/** Only the resized, metadata-free derivative leaves this temporary directory. */
export async function prepareProfilePhoto(input: { contentType?: unknown; dataBase64?: unknown }): Promise<Buffer> {
  const format = input.contentType === "image/jpeg" ? "jpeg_pipe" : input.contentType === "image/png" ? "png_pipe" : input.contentType === "image/webp" ? "webp_pipe" : undefined;
  if (!format || typeof input.dataBase64 !== "string" || !input.dataBase64.length || input.dataBase64.length > Math.ceil(MAX_BYTES / 3) * 4 || (input.dataBase64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(input.dataBase64))) {
    throw new HomesProfilePhotoError("Choose a JPG, PNG or WebP photo up to 5 MB.");
  }
  const data = Buffer.from(input.dataBase64, "base64");
  if (!data.length || data.length > MAX_BYTES) throw new HomesProfilePhotoError("Choose a photo up to 5 MB.");
  const directory = await mkdtemp(join(tmpdir(), "neo-profile-photo-"));
  try {
    const source = join(directory, "source"), output = join(directory, "avatar.jpg");
    await writeFile(source, data, { mode: 0o600 });
    const { stdout } = await run("ffprobe", ["-v", "error", "-protocol_whitelist", "file", "-format_whitelist", format, "-show_entries", "stream=codec_name,width,height", "-of", "json", source], { timeout: 5_000, maxBuffer: 64_000 });
    const stream = JSON.parse(stdout).streams?.[0];
    const codec = input.contentType === "image/jpeg" ? "mjpeg" : input.contentType === "image/png" ? "png" : "webp";
    if (stream?.codec_name !== codec || !stream.width || !stream.height || stream.width > 8192 || stream.height > 8192) throw new Error("Unsupported image dimensions");
    await run("ffmpeg", ["-nostdin", "-v", "error", "-xerror", "-threads", "1", "-protocol_whitelist", "file", "-format_whitelist", format, "-i", source, "-frames:v", "1", "-vf", "scale='min(512,iw)':'min(512,ih)':force_original_aspect_ratio=decrease", "-map_metadata", "-1", "-map_metadata:s", "-1", "-map_chapters", "-1", "-q:v", "4", "-y", output], { timeout: 10_000, maxBuffer: 64_000 });
    return safePhoto(await readFile(output), "image/jpeg");
  } catch {
    throw new HomesProfilePhotoError("That photo could not be read. Choose another JPG, PNG or WebP photo up to 5 MB.");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function saveProfilePhoto(db: AppDatabase, storage: UploadStorage, owner: HomesMobileSession, photo: Buffer): Promise<string> {
  const version = randomUUID();
  const key = `homes/${owner.tenantId}/profiles/${owner.participantId}/${version}.jpg`;
  return await db.withAdvisoryLock(`homes-derived:${key}`, async () => {
    const now = new Date().toISOString();
    await db.execute("INSERT INTO homes_media_cleanup (storage_key,tenant_id,media_id,created_at) VALUES ($1,$2,$3,$4)", [key, owner.tenantId, version, now]);
    await storeRecordedFile(db, storage, key, { contentType: "image/jpeg", data: photo });
    let previous: PhotoRow | undefined;
    try {
      await db.transaction(async tx => {
        // The participant lock also serialises first uploads and replacements.
        const participant = await tx.queryOne("SELECT p.id FROM homes_participants p JOIN homes_mobile_sessions s ON s.participant_id=p.id AND s.tenant_id=p.tenant_id AND s.canonical_phone=p.canonical_phone WHERE p.tenant_id=$1 AND p.id=$2 AND s.id=$3 AND s.revoked_at IS NULL AND s.expires_at>$4 FOR UPDATE OF p,s", [owner.tenantId, owner.participantId, owner.sessionId, new Date().toISOString()]);
        if (!participant) throw new Error("Profile account is unavailable");
        previous = await tx.queryOne<PhotoRow>("SELECT version,storage_key,content_sha256 FROM homes_profile_photos WHERE tenant_id=$1 AND participant_id=$2", [owner.tenantId, owner.participantId]);
        await tx.execute("INSERT INTO homes_profile_photos (tenant_id,participant_id,version,storage_key,content_type,byte_size,content_sha256,updated_at) VALUES ($1,$2,$3,$4,'image/jpeg',$5,$6,$7) ON CONFLICT (tenant_id,participant_id) DO UPDATE SET version=EXCLUDED.version,storage_key=EXCLUDED.storage_key,byte_size=EXCLUDED.byte_size,content_sha256=EXCLUDED.content_sha256,updated_at=EXCLUDED.updated_at", [owner.tenantId, owner.participantId, version, key, photo.length, createHash("sha256").update(photo).digest("hex"), new Date().toISOString()]);
        await tx.execute("DELETE FROM homes_media_cleanup WHERE storage_key=$1", [key]);
        if (previous) await tx.execute("INSERT INTO homes_media_cleanup (storage_key,tenant_id,media_id,created_at) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING", [previous.storage_key, owner.tenantId, previous.version, now]);
        await insertAuditLogAsync(tx, { actor: { actorType: "user", actorId: owner.participantId }, action: "homes.profile_photo.saved", entityType: "homes_participant", entityId: owner.participantId, before: previous ? { version: previous.version } : null, after: { tenantId: owner.tenantId, version } });
      });
    } catch (error) {
      // An uncertain commit must never delete the currently referenced image.
      try {
        const current = await db.queryOne<PhotoRow>("SELECT storage_key FROM homes_profile_photos WHERE tenant_id=$1 AND participant_id=$2", [owner.tenantId, owner.participantId]);
        if (current?.storage_key !== key) {
          await storage.remove(key);
          await db.execute("DELETE FROM homes_media_cleanup WHERE storage_key=$1", [key]);
        }
      } catch { /* Retain an uncertain object rather than deleting a saved photo. */ }
      throw error;
    }
    if (previous) {
      const retired = previous.storage_key;
      await storage.remove(retired).then(() => db.execute("DELETE FROM homes_media_cleanup WHERE storage_key=$1", [retired])).catch(() => {});
    }
    return version;
  });
}

export async function readProfilePhoto(db: AppDatabase, storage: UploadStorage, owner: PhotoOwner, version: string | null): Promise<Buffer | undefined> {
  const row = await db.queryOne<PhotoRow>("SELECT storage_key,content_sha256,byte_size FROM homes_profile_photos WHERE tenant_id=$1 AND participant_id=$2 AND version=$3", [owner.tenantId, owner.participantId, version]);
  if (!row) return undefined;
  const data = await storage.get(row.storage_key);
  if (data.length !== Number(row.byte_size) || createHash("sha256").update(data).digest("hex") !== row.content_sha256) throw new Error("Profile photo bytes changed");
  return data;
}
