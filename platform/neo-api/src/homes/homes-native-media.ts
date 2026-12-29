import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { Readable } from "node:stream";
import type { AppDatabase } from "../shared/db";
import { applicationUrl, readEnv, type RuntimeEnv } from "../shared/env";
import { normalizeNigerianWhatsAppPhone } from "../shared/phone";
import { createUploadStorageFromEnv, type UploadStorage } from "../shared/uploads";
import type { WebResponse } from "../entry/web";
import type { WhatsAppInboundWebhookEvent } from "../shared/whatsapp-contracts";
import { safePhoto } from "./homes-media-variants";
import { homesPropertyDetail, homesStaffOwnsConversation, type HomesPropertyDetail, type HomesRenterScope } from "./homes-renter-journey";

export type MediaInput = { tenantId: string; conversationIdentity: string; sourceEventId: string; routeId?: string; event: WhatsAppInboundWebhookEvent; uploadStorage?: UploadStorage; mediaConfig?: { baseUrl: string; secret: string } };

export type MediaRow = { id: string; tenant_id: string; listing_id: string; owner_participant_id: string; storage_key: string; content_type: string; byte_size: number; content_sha256: string; classification: string; room_label: string | null; capture_date: string | null; created_at: string; media_type: string };

export type Preference = 'standard' | 'data_light' | 'photos_only' | 'text_only';

type Proof = HomesRenterScope & { matchId: string; listingId: string; mediaId: string; chapterId?: string; routeId: string; expiry: number };

export const uuid = '[0-9a-f-]{36}';

const mediaUnavailable: WebResponse = { status: 404, contentType: 'text/plain; charset=utf-8', body: 'Media unavailable.', headers: { 'Cache-Control': 'private, no-store' } };

/** The signal ends reads from storage once the viewer has gone. */
export type MediaRequest = { head?: boolean; range?: string; ifRange?: string; signal?: AbortSignal };

const PIECE_BYTES = 1_000_000;

/** One byte range, both ends included. Undefined means answer with the whole file, as HTTP asks for a range it cannot use. */
export function requestedRange(request: MediaRequest, size: number, etag: string): { start: number; end: number } | 'unsatisfiable' | undefined {
  const [, first, last] = /^bytes=(\d*)-(\d*)$/i.exec(request.range?.trim() ?? '') ?? [];
  if ((!first && !last) || (request.ifRange !== undefined && request.ifRange !== etag) || (first && last && Number(last) < Number(first))) return undefined;
  const start = first ? Number(first) : Math.max(0, size - Number(last));
  return start >= size ? 'unsatisfiable' : { start, end: first && last ? Math.min(Number(last), size - 1) : size - 1 };
}

/** Reads a piece at a time, so a slow viewer holds neither the whole file nor a storage connection. */
async function* storedPieces(read: (start: number, end: number) => Promise<Buffer | undefined>, start: number, end: number): AsyncGenerator<Buffer> {
  for (let at = start; at <= end; at += PIECE_BYTES) {
    const last = Math.min(end, at + PIECE_BYTES - 1);
    const piece = await read(at, last);
    if (!piece && at === start) return;
    if (piece?.length !== last - at + 1) throw new Error('Homes media changed');
    yield piece;
  }
}

export function settings(input: Pick<MediaInput, 'uploadStorage' | 'mediaConfig'>): { baseUrl: string; secret: string; storage: UploadStorage } {
  if (input.mediaConfig) {
    if (!input.uploadStorage) throw new Error('Homes media storage unavailable');
    return { ...input.mediaConfig, storage: input.uploadStorage };
  }
  const env = readEnv();
  if (!env.AUTH_SESSION_SECRET) throw new Error('Homes media secret unavailable');
  return { baseUrl: applicationUrl(env), secret: env.AUTH_SESSION_SECRET, storage: input.uploadStorage ?? createUploadStorageFromEnv(env) };
}

export function signedUrl(config: { baseUrl: string; secret: string }, proof: Proof): string {
  const payload = Buffer.from(JSON.stringify(proof)).toString('base64url');
  const origin = new URL(config.baseUrl).origin;
  const signature = createHmac('sha256', config.secret).update(`homes-native-media:${origin}:${payload}`).digest('base64url');
  const kind = proof.chapterId ? 'videos' : 'photos';
  return new URL(`/homes/${kind}/${proof.mediaId}?proof=${payload}.${signature}`, config.baseUrl).toString();
}

function parseProof(url: URL, secret: string, allowExpired = false): Proof | undefined {
  const value = url.searchParams.get('proof');
  const [payload, signature, extra] = value?.split('.') ?? [];
  if (!payload || !signature || extra || payload.length > 1800) return undefined;
  const expected = createHmac('sha256', secret).update(`homes-native-media:${url.origin}:${payload}`).digest('base64url');
  const a = Buffer.from(signature), b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return undefined;
  const proof = JSON.parse(Buffer.from(payload, 'base64url').toString()) as Proof;
  if (!proof.tenantId || !proof.participantId || !proof.matchId || !proof.listingId || !proof.mediaId || !proof.routeId || !Number.isFinite(proof.expiry) || (!allowExpired && proof.expiry < Date.now()) || proof.expiry > Date.now() + 5 * 60_000) return undefined;
  if (url.pathname !== `/homes/${proof.chapterId ? 'videos' : 'photos'}/${proof.mediaId}`) return undefined;
  return proof;
}

export async function preference(db: AppDatabase, scope: HomesRenterScope): Promise<Preference> {
  const row = await db.queryOne<{ mode: Preference }>('SELECT mode FROM homes_media_preference WHERE tenant_id=$1 AND participant_id=$2', [scope.tenantId, scope.participantId]);
  return row?.mode ?? 'standard';
}

export async function permissionedMedia(db: AppDatabase, scope: HomesRenterScope, detail: HomesPropertyDetail, mediaId?: string): Promise<MediaRow[]> {
  const rows = await db.query<MediaRow>(`SELECT m.id,m.tenant_id,m.listing_id,m.owner_participant_id,m.storage_key,m.content_type,m.byte_size,m.content_sha256,m.classification,m.room_label,m.capture_date,m.created_at,m.media_type
    FROM homes_listing_media m JOIN homes_listings l ON l.id=m.listing_id AND l.tenant_id=m.tenant_id AND l.owner_participant_id=m.owner_participant_id
    WHERE m.tenant_id=$1 AND m.listing_id=$2 AND m.status='approved' AND ((m.media_type='photo' AND l.matched_media_permission=TRUE) OR (m.media_type='video' AND l.matched_video_permission=TRUE)) AND ($3::text IS NULL OR m.id=$3)
    ORDER BY CASE m.classification WHEN 'interior' THEN 0 WHEN 'exterior' THEN 1 WHEN 'surroundings' THEN 2 ELSE 3 END,m.created_at,m.id`, [scope.tenantId, detail.listingId, mediaId ?? null]);
  return rows;
}

export async function propertyRoute(db: AppDatabase, detail: HomesPropertyDetail): Promise<string> {
  const row = await db.queryOne<{ source_route_id: string }>('SELECT source_route_id FROM homes_listings WHERE id=$1', [detail.listingId]);
  if (!row?.source_route_id) throw new Error('Homes route unavailable');
  return row.source_route_id;
}

export async function recordDispatch(db: AppDatabase, scope: HomesRenterScope, matchId: string, category: string, itemId: string, eventId: string, status: 'prepared' | 'failed' = 'prepared'): Promise<boolean> {
  const inserted = await db.execute('INSERT INTO homes_media_dispatches (tenant_id,participant_id,match_id,category,item_id,status,source_event_id,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING', [scope.tenantId, scope.participantId, matchId, category, itemId, status, eventId, new Date().toISOString()]);
  return inserted.changes === 1;
}

export async function homesNativeMediaAllowed(db: AppDatabase, url: URL, secret: string, recipientPhone?: string, routeId?: string): Promise<{ proof: Proof; media: MediaRow } | undefined> {
  try {
    const proof = parseProof(url, secret);
    if (!proof || (routeId && proof.routeId !== routeId)) return undefined;
    const participant = await db.queryOne<{ canonical_phone: string }>("SELECT canonical_phone FROM homes_participants WHERE tenant_id=$1 AND id=$2 AND canonical_phone NOT LIKE 'deleted:%'", [proof.tenantId, proof.participantId]);
    if (!participant || (recipientPhone && participant.canonical_phone !== normalizeNigerianWhatsAppPhone(recipientPhone))) return undefined;
    const scope = { tenantId: proof.tenantId, participantId: proof.participantId };
    const detail = await homesPropertyDetail(db, scope, proof.matchId, true);
    if (detail.listingId !== proof.listingId || await homesStaffOwnsConversation(db, scope)) return undefined;
    const mode = await preference(db, scope);
    if (mode === 'text_only' || (proof.chapterId && mode !== 'standard')) return undefined;
    const media = (await permissionedMedia(db, scope, detail, proof.mediaId))[0];
    if (!media || (proof.chapterId && media.media_type !== 'video') || (!proof.chapterId && media.media_type !== 'photo')) return undefined;
    const route = await db.queryOne<{ source_route_id: string }>('SELECT source_route_id FROM homes_listings WHERE tenant_id=$1 AND id=$2', [proof.tenantId, detail.listingId]);
    if (!route || route.source_route_id !== proof.routeId) return undefined;
    if (proof.chapterId && !await db.queryOne('SELECT id FROM homes_media_chapters WHERE id=$1 AND tenant_id=$2 AND media_id=$3', [proof.chapterId, proof.tenantId, proof.mediaId])) return undefined;
    return { proof, media };
  } catch { return undefined; }
}

export async function refreshHomesNativeMediaUrl(db: AppDatabase, url: URL, secret: string, recipientPhone: string, routeId: string): Promise<string | undefined> {
  const proof = parseProof(url, secret, true);
  if (!proof || proof.routeId !== routeId) return undefined;
  const refreshed = signedUrl({ baseUrl: url.origin, secret }, { ...proof, expiry: Date.now() + 5 * 60_000 });
  return await homesNativeMediaAllowed(db, new URL(refreshed), secret, recipientPhone, routeId) ? refreshed : undefined;
}

export async function homesNativeMediaResponse(db: AppDatabase, env: RuntimeEnv, url: URL, storage?: UploadStorage, request: MediaRequest = {}): Promise<WebResponse> {
  // Safari's player reads the text of a refused part as video data, and then often cannot go back to what it already has.
  const noMedia = request.range ? { ...mediaUnavailable, body: '' } : mediaUnavailable;
  if (!env.HOMES_ENABLED || !env.AUTH_SESSION_SECRET) return noMedia;
  const allowed = await homesNativeMediaAllowed(db, url, env.AUTH_SESSION_SECRET);
  if (!allowed) return noMedia;
  try {
    const source = storage ?? createUploadStorageFromEnv(env);
    if (allowed.proof.chapterId) {
      const chapter = await db.queryOne<{ storage_key: string; byte_size: number; content_sha256: string }>('SELECT storage_key,byte_size,content_sha256 FROM homes_media_chapters WHERE id=$1 AND tenant_id=$2 AND media_id=$3', [allowed.proof.chapterId, allowed.proof.tenantId, allowed.proof.mediaId]);
      if (!chapter) return noMedia;
      const headers: Record<string, string> = { 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' };
      const size = Number(chapter.byte_size), etag = `"${chapter.content_sha256}"`;
      if (source.getRange) Object.assign(headers, { 'Accept-Ranges': 'bytes', ETag: etag });
      const range = request.head ? { start: 0, end: 0 } : requestedRange(request, size, etag);
      if (source.getRange && range) {
        if (range === 'unsatisfiable') return { status: 416, contentType: 'text/plain; charset=utf-8', body: 'Range not satisfiable.', headers: { ...headers, 'Content-Range': `bytes */${size}` } };
        // The whole file was checked against its hash when this link was prepared. A part can only be checked for size.
        const pieces = storedPieces((start, end) => source.getRange!(chapter.storage_key, start, end, size, request.signal), range.start, range.end);
        const first = await pieces.next();
        // Storage without the exact part leaves nothing here. The viewer then gets the whole checked file below.
        if (!first.done) {
          if (!await homesNativeMediaAllowed(db, url, env.AUTH_SESSION_SECRET)) return noMedia;
          if (request.head) return { status: 200, contentType: 'video/mp4', body: '', headers: { ...headers, 'Content-Length': String(size) } };
          const stream = Readable.from((async function* () { yield first.value; yield* pieces; })());
          return { status: 206, contentType: 'video/mp4', body: '', stream, headers: { ...headers, 'Content-Length': String(range.end - range.start + 1), 'Content-Range': `bytes ${range.start}-${range.end}/${size}` } };
        }
      }
      const bytes = await source.get(chapter.storage_key, request.signal);
      if (!bytes.length || bytes.length !== Number(chapter.byte_size) || bytes.length > 16_000_000 || createHash('sha256').update(bytes).digest('hex') !== chapter.content_sha256) return noMedia;
      if (!await homesNativeMediaAllowed(db, url, env.AUTH_SESSION_SECRET)) return noMedia;
      return { status: 200, contentType: 'video/mp4', body: bytes, headers };
    }
    const image = allowed.media.content_type === 'image/webp'
      ? await db.queryOne<{ storage_key: string; byte_size: number; content_sha256: string }>('SELECT storage_key,byte_size,content_sha256 FROM homes_media_images WHERE tenant_id=$1 AND media_id=$2', [allowed.proof.tenantId, allowed.proof.mediaId])
      : undefined;
    if (allowed.media.content_type === 'image/webp' && !image) return noMedia;
    const key = image?.storage_key ?? allowed.media.storage_key;
    const type = image ? 'image/jpeg' : allowed.media.content_type;
    const original = await source.get(key);
    if (original.length !== Number(image?.byte_size ?? allowed.media.byte_size) || createHash('sha256').update(original).digest('hex') !== (image?.content_sha256 ?? allowed.media.content_sha256)) return noMedia;
    const bytes = safePhoto(original, type);
    if (!await homesNativeMediaAllowed(db, url, env.AUTH_SESSION_SECRET)) return noMedia;
    return { status: 200, contentType: type, body: bytes, headers: { 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' } };
  } catch { return noMedia; }
}
