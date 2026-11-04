import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { AppDatabase } from '../shared/db';
import { applicationUrl, readEnv, type RuntimeEnv } from '../shared/env';
import { normalizeNigerianWhatsAppPhone } from '../shared/phone';
import { createUploadStorageFromEnv, type UploadStorage } from '../shared/uploads';
import type { WebResponse } from '../entry/web';
import type { WhatsAppInboundWebhookEvent, WhatsAppOutboundMessagePayload } from '../shared/whatsapp';
import { homesCostDescription } from './homes-costs';
import { homesReply, type HomesChoice } from './homes-replies';
import { chapterCount, preparedChapters, preparedPhoto, safePhoto } from './homes-media-variants';
import { homesPropertyDetail, homesStaffOwnsConversation, requestHomesOperation, type HomesPropertyDetail, type HomesRenterScope } from './homes-renter-journey';
import type { HomesSupplyConversationResult } from './homes-conversation';

type MediaInput = { tenantId: string; conversationIdentity: string; sourceEventId: string; routeId?: string; event: WhatsAppInboundWebhookEvent; uploadStorage?: UploadStorage; mediaConfig?: { baseUrl: string; secret: string } };
type MediaRow = { id: string; tenant_id: string; listing_id: string; owner_participant_id: string; storage_key: string; content_type: string; byte_size: number; content_sha256: string; classification: string; room_label: string | null; capture_date: string | null; created_at: string; media_type: string };
type Preference = 'standard' | 'data_light' | 'photos_only' | 'text_only';
type Proof = HomesRenterScope & { matchId: string; listingId: string; mediaId: string; chapterId?: string; routeId: string; expiry: number };
const uuid = '[0-9a-f-]{36}';
const noMedia: WebResponse = { status: 404, contentType: 'text/plain; charset=utf-8', body: 'Media unavailable.', headers: { 'Cache-Control': 'private, no-store' } };
const text = (outcome: string, body: string, writes: 0 | 1 = 0, choices: HomesChoice[] = [{ id: 'my options', title: 'Current options' }]): HomesSupplyConversationResult => ({ outcome, writes, message: homesReply(body, choices) });
async function withinInboxLease<T>(task: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([task, new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new Error('Homes media preparation is still running')), 22_000); })]);
  } finally { if (timer) clearTimeout(timer); }
}

function settings(input: Pick<MediaInput, 'uploadStorage' | 'mediaConfig'>): { baseUrl: string; secret: string; storage: UploadStorage } {
  if (input.mediaConfig) {
    if (!input.uploadStorage) throw new Error('Homes media storage unavailable');
    return { ...input.mediaConfig, storage: input.uploadStorage };
  }
  const env = readEnv();
  if (!env.AUTH_SESSION_SECRET) throw new Error('Homes media secret unavailable');
  return { baseUrl: applicationUrl(env), secret: env.AUTH_SESSION_SECRET, storage: input.uploadStorage ?? createUploadStorageFromEnv(env) };
}

function signedUrl(config: { baseUrl: string; secret: string }, proof: Proof): string {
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

async function preference(db: AppDatabase, scope: HomesRenterScope): Promise<Preference> {
  const row = await db.queryOne<{ mode: Preference }>('SELECT mode FROM homes_media_preference WHERE tenant_id=$1 AND participant_id=$2', [scope.tenantId, scope.participantId]);
  return row?.mode ?? 'standard';
}

async function permissionedMedia(db: AppDatabase, scope: HomesRenterScope, detail: HomesPropertyDetail, mediaId?: string): Promise<MediaRow[]> {
  const rows = await db.query<MediaRow>(`SELECT m.id,m.tenant_id,m.listing_id,m.owner_participant_id,m.storage_key,m.content_type,m.byte_size,m.content_sha256,m.classification,m.room_label,m.capture_date,m.created_at,m.media_type
    FROM homes_listing_media m JOIN homes_listings l ON l.id=m.listing_id AND l.tenant_id=m.tenant_id AND l.owner_participant_id=m.owner_participant_id
    WHERE m.tenant_id=$1 AND m.listing_id=$2 AND m.status='approved' AND ((m.media_type='photo' AND l.matched_media_permission=TRUE) OR (m.media_type='video' AND l.matched_video_permission=TRUE)) AND ($3::text IS NULL OR m.id=$3)
    ORDER BY CASE m.classification WHEN 'interior' THEN 0 WHEN 'exterior' THEN 1 WHEN 'surroundings' THEN 2 ELSE 3 END,m.created_at,m.id`, [scope.tenantId, detail.listingId, mediaId ?? null]);
  return rows;
}

function propertyLabel(detail: HomesPropertyDetail): string { return `Home ${detail.listingId.slice(0, 8)}`; }
async function propertyRoute(db: AppDatabase, detail: HomesPropertyDetail): Promise<string> {
  const row = await db.queryOne<{ source_route_id: string }>('SELECT source_route_id FROM homes_listings WHERE id=$1', [detail.listingId]);
  if (!row?.source_route_id) throw new Error('Homes route unavailable');
  return row.source_route_id;
}
function dayLabel(value: string | null): string { return value ? new Date(value).toLocaleDateString('en-NG', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }) : 'not provided'; }
function sourceLabel(media: MediaRow, captureDate = media.capture_date): string { return `The supplier shared this ${media.media_type === 'video' ? 'video' : 'photo'}. ${captureDate ? `Its metadata says it was taken on ${dayLabel(captureDate)}. We haven't verified that date.` : "We don't have a date taken."} Neo hasn't checked it.`; }
function mediaReply(kind: 'image' | 'video', body: string, mediaUrl: string, buttons: { id: string; title: string }[]): WhatsAppOutboundMessagePayload {
  return { messageType: kind, body, mediaUrl, interactive: { type: 'button', body, buttons } };
}
function propertyButtons(matchId: string): { id: string; title: string }[] {
  return [{ id: `homes:media:photos:${matchId}:all`, title: 'See photos' }, { id: `homes:costs:${matchId}`, title: 'View costs' }, { id: `homes:actions:${matchId}`, title: 'More actions' }];
}
export function homesPropertyDescription(detail: HomesPropertyDetail, fullCosts = false): string {
  const apartment = detail.apartmentType.charAt(0).toLowerCase() + detail.apartmentType.slice(1);
  return `Here's a ${apartment} in ${detail.area} (${propertyLabel(detail)}).\n\n${homesCostDescription(detail.costs, fullCosts)}\n\n${detail.availableFrom ? `The supplier says it's available from ${dayLabel(detail.availableFrom)}.` : "The supplier hasn't confirmed when it's available."} They updated the listing on ${dayLabel(detail.observedAt)}. We haven't checked the home's condition or access.`;
}

export async function homesMediaPreview(db: AppDatabase, input: Omit<MediaInput, 'event' | 'conversationIdentity'>, scope: HomesRenterScope, detail: HomesPropertyDetail, mediaId?: string): Promise<HomesSupplyConversationResult> {
  const label = propertyLabel(detail);
  const description = homesPropertyDescription(detail);
  const body = description;
  const fallback = (outcome: string, body: string) => text(outcome, body, 0, propertyButtons(detail.id));
  if (!detail.current) return fallback('homes_property_details', `Changed home. Review current options before relying on availability.\n${body}`);
  if (await homesStaffOwnsConversation(db, scope)) return fallback('homes_media_staff_owned', `${body}\nStaff owns this Homes request. Ask for its media in this chat.`);
  const mode = await preference(db, scope);
  if (mode === 'text_only') return fallback('homes_property_text_preview', `${body}\nText-only preference is on.`);
  if (mode === 'data_light') return fallback('homes_property_text_preview', `${body}\nLess media is on. Photos are sent only when you ask for them.`);
  const photos = (await permissionedMedia(db, scope, detail, mediaId)).filter(m => m.media_type === 'photo' && ['interior', 'exterior', 'surroundings'].includes(m.classification));
  const cover = photos.find(m => m.classification === 'interior') ?? photos[0];
  if (!cover) return fallback('homes_property_no_photo', `${body}\nPhoto unavailable: this unit has no approved, permissioned photo. Ask staff here if you need one.`);
  try {
    const config = settings(input);
    const prepared = await withinInboxLease(preparedPhoto(db, config.storage, cover));
    const caption = `${description}\n\n${sourceLabel(cover, prepared.captureDate ?? null)}`;
    if (caption.length > 1024) return fallback('homes_property_text_preview', `${body}\nFull details are shown here.`);
    return { outcome: 'homes_property_photo_preview', writes: 0, message: mediaReply('image', caption, signedUrl(config, { ...scope, matchId: detail.id, listingId: detail.listingId, mediaId: cover.id, routeId: input.routeId ?? await propertyRoute(db, detail), expiry: Date.now() + 5 * 60_000 }), propertyButtons(detail.id)) };
  } catch {
    await requestHomesOperation(db, scope, { kind: 'question', matchId: detail.id, question: `Approved photo for ${label} could not be prepared. Staff should obtain a usable permitted replacement.`, sourceEventId: input.sourceEventId });
    return text('homes_property_photo_failed', `${body}\nPhoto failed to prepare. Staff has a replacement request; the text details remain available.`, 1, propertyButtons(detail.id));
  }
}

function categoryFrom(body: string): { category: string; matchId?: string } | undefined {
  const explicit = body.match(new RegExp(`^homes:media:photos:(${uuid}):(all|interior|exterior|surroundings|kitchen|bathroom|bedroom|living room)$`, 'i'));
  if (explicit) return { matchId: explicit[1], category: explicit[2]!.toLowerCase() };
  if (/^(?:photos(?:\s+\d+)?|see inside|more photos|next photo|resend photo \d{1,3})$/i.test(body)) return { category: 'all' };
  const room = body.match(/^(?:show (?:me )?(?:the |its )?|more )?(kitchen|bathroom|bedroom|living room|interior|exterior|surroundings)(?: photos?)?$/i);
  if (room) return { category: room[1]!.toLowerCase() };
  return undefined;
}

function mediaMatches(media: MediaRow, category: string): boolean {
  if (category === 'all') return true;
  if (['interior', 'exterior', 'surroundings'].includes(category)) return media.classification === category;
  return media.room_label?.toLowerCase() === category;
}

async function recordDispatch(db: AppDatabase, scope: HomesRenterScope, matchId: string, category: string, itemId: string, eventId: string, status: 'prepared' | 'failed' = 'prepared'): Promise<boolean> {
  const inserted = await db.execute('INSERT INTO homes_media_dispatches (tenant_id,participant_id,match_id,category,item_id,status,source_event_id,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING', [scope.tenantId, scope.participantId, matchId, category, itemId, status, eventId, new Date().toISOString()]);
  return inserted.changes === 1;
}

export async function homesNativeMediaConversation(db: AppDatabase, input: MediaInput, scope: HomesRenterScope, selectedMatchId?: string): Promise<HomesSupplyConversationResult | undefined> {
  if (input.event.messageType !== 'text' && input.event.messageType !== 'interactive') return undefined;
  const body = input.event.body?.trim() ?? '';
  const modes: Record<string, Preference> = { 'text only': 'text_only', 'photos only': 'photos_only', 'stop videos': 'photos_only', 'less media': 'data_light', 'data light': 'data_light', 'normal media': 'standard', 'more media': 'standard' };
  const requestedMode = modes[body.toLowerCase()];
  if (requestedMode) {
    await db.execute('INSERT INTO homes_media_preference (tenant_id,participant_id,mode,updated_at) VALUES ($1,$2,$3,$4) ON CONFLICT (tenant_id,participant_id) DO UPDATE SET mode=$3,updated_at=$4', [scope.tenantId, scope.participantId, requestedMode, new Date().toISOString()]);
    return text('homes_media_preference', requestedMode === 'text_only' ? 'Text only is on. I will describe homes without sending photos or videos.' : requestedMode === 'photos_only' ? 'Photos only is on. Videos will not be sent.' : requestedMode === 'data_light' ? 'Less media is on. Home previews use text; request a photo when needed. Videos stay off.' : 'Normal media is on. Extra photos and videos remain request-only.', 1, [{ id: 'normal media', title: 'Normal media' }, { id: 'photos only', title: 'Photos only' }, { id: 'text only', title: 'Text only' }, { id: 'less media', title: 'Less media' }, { id: 'my options', title: 'Current options' }]);
  }
  const resendAction = body.match(new RegExp(`^homes:media:resend:(${uuid}):(tour|all|interior|exterior|surroundings|kitchen|bathroom|bedroom|living room)$`, 'i'));
  let gallery = resendAction && resendAction[2] !== 'tour' ? { matchId: resendAction[1], category: resendAction[2] } : categoryFrom(body);
  const replayAction = body.match(new RegExp(`^homes:media:replay:(${uuid}):(${uuid}:\\d{1,3})$`, 'i'));
  let tour = resendAction?.[2] === 'tour' || Boolean(replayAction) || /^(?:watch tour|full tour|next chapter|more video|resend chapter \d{1,3})$/i.test(body) || new RegExp(`^homes:media:tour:${uuid}$`, 'i').test(body);
  const resendLast = Boolean(resendAction) || /^resend missing item$/i.test(body);
  if (resendLast && !resendAction) {
    if (!selectedMatchId) return text('homes_media_choose_home', 'Choose a current home before asking to resend its media.');
    const recent = await db.queryOne<{ category: string }>('SELECT category FROM homes_media_dispatches WHERE tenant_id=$1 AND participant_id=$2 AND match_id=$3 ORDER BY created_at DESC,source_event_id DESC LIMIT 1', [scope.tenantId, scope.participantId, selectedMatchId]);
    if (!recent) return text('homes_media_nothing_to_resend', 'No earlier Homes media item is recorded for this chat. Choose a current home.');
    tour = recent.category === 'tour';
    gallery = tour ? undefined : { category: recent.category };
  }
  if (!gallery && !tour) return undefined;
  const explicitMatch = resendAction?.[1] ?? replayAction?.[1] ?? gallery?.matchId ?? body.match(new RegExp(`^homes:media:tour:(${uuid})$`, 'i'))?.[1];
  const matchId = explicitMatch ?? selectedMatchId;
  if (!matchId) return text('homes_media_choose_home', 'Choose a current home before asking for its media.');
  const homeControls = [{ id: `homes:actions:${matchId}`, title: 'More actions' }];
  const recover = (category: string) => [{ id: `homes:media:resend:${matchId}:${category}`, title: category === 'tour' ? 'Replay last part' : 'Resend last photo' }, ...homeControls];
  try {
    const detail = await homesPropertyDetail(db, scope, matchId, true);
    if (await homesStaffOwnsConversation(db, scope)) return text('homes_media_staff_owned', 'Staff owns this Homes request. Ask for this home’s media in the staff chat here.');
    const mode = await preference(db, scope);
    if (mode === 'text_only') return text('homes_media_text_only', `${propertyLabel(detail)}: text-only preference is on.`, 0, [{ id: 'normal media', title: 'Normal media' }, ...homeControls]);
    if (tour && mode !== 'standard') return text('homes_video_disabled', `${propertyLabel(detail)}: videos are off under your ${mode === 'data_light' ? 'less media' : 'photos only'} preference.`, 0, [{ id: 'normal media', title: 'Normal media' }, ...homeControls]);
    const media = await permissionedMedia(db, scope, detail);
    const config = settings(input);
    if (gallery) {
      const category = gallery.category;
      const photos = media.filter(m => m.media_type === 'photo' && mediaMatches(m, category));
      if (!photos.length) {
        await requestHomesOperation(db, scope, { kind: 'question', matchId, question: `Please obtain an approved ${category === 'all' ? 'room' : category} photo of ${propertyLabel(detail)} if permission is available.`, sourceEventId: input.sourceEventId });
        return text('homes_gallery_missing', `${propertyLabel(detail)}: no approved ${category === 'all' ? 'property' : category} photo is available. Staff has the request; another home’s photo will not be used.`, 1);
      }
      const chosen = await db.transaction(async tx => {
        await tx.queryOne('SELECT id FROM homes_participants WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [scope.tenantId, scope.participantId]);
        const prior = await tx.queryOne<{ item_id: string }>('SELECT item_id FROM homes_media_dispatches WHERE tenant_id=$1 AND participant_id=$2 AND source_event_id=$3', [scope.tenantId, scope.participantId, input.sourceEventId]);
        const recorded = await tx.query<{ item_id: string }>('SELECT item_id FROM homes_media_dispatches WHERE tenant_id=$1 AND participant_id=$2 AND match_id=$3 AND category=$4', [scope.tenantId, scope.participantId, matchId, category]);
        const used = new Set(recorded.map(row => row.item_id));
        const numbered = body.match(/^resend photo (\d{1,3})$/i);
        const last = resendLast ? await tx.queryOne<{ item_id: string }>('SELECT item_id FROM homes_media_dispatches WHERE tenant_id=$1 AND participant_id=$2 AND match_id=$3 AND category=$4 ORDER BY created_at DESC,source_event_id DESC LIMIT 1', [scope.tenantId, scope.participantId, matchId, category]) : undefined;
        const resendId = numbered ? photos[Number(numbered[1]) - 1]?.id : last?.item_id;
        const item = prior ? photos.find(m => m.id === prior.item_id) : resendId ? photos.find(m => m.id === resendId && used.has(m.id)) : photos.find(m => !used.has(m.id));
        if (!item) return { result: text('homes_gallery_complete', `${propertyLabel(detail)}: no further approved ${category === 'all' ? 'property' : category} photo is ready.`, 0, recover(category)) };
        if (!prior && !await recordDispatch(tx, scope, matchId, category, item.id, input.sourceEventId)) return text('homes_gallery_conflict', 'This photo request was already processed.', 0, [{ id: `homes:media:photos:${matchId}:${category}`, title: 'More photos' }, ...homeControls]);
        const index = photos.findIndex(m => m.id === item.id) + 1;
        return { item, index, prior: Boolean(prior) };
      });
      if ('result' in chosen) return chosen.result;
      if (!('item' in chosen)) return chosen;
      const { item, index, prior } = chosen;
      let captureDate: string | undefined;
      try {
        const prepared = await withinInboxLease(preparedPhoto(db, config.storage, item));
        captureDate = prepared.captureDate;
        await db.execute("UPDATE homes_media_dispatches SET status='prepared' WHERE tenant_id=$1 AND participant_id=$2 AND source_event_id=$3 AND status='failed'", [scope.tenantId, scope.participantId, input.sourceEventId]);
      } catch {
        await db.execute("UPDATE homes_media_dispatches SET status='failed' WHERE tenant_id=$1 AND participant_id=$2 AND source_event_id=$3", [scope.tenantId, scope.participantId, input.sourceEventId]);
        await requestHomesOperation(db, scope, { kind: 'question', matchId, question: `Approved ${category} photo for ${propertyLabel(detail)} failed native preparation. Obtain a compatible permitted replacement.`, sourceEventId: input.sourceEventId });
        return text('homes_gallery_failed', `${propertyLabel(detail)}: this photo could not be prepared. Staff has a replacement request.`, 1, [{ id: `homes:media:photos:${matchId}:${category}`, title: 'More photos' }, ...homeControls]);
      }
      const mediaUrl = signedUrl(config, { ...scope, matchId, listingId: detail.listingId, mediaId: item.id, routeId: input.routeId ?? await propertyRoute(db, detail), expiry: Date.now() + 5 * 60_000 });
      if (!await homesNativeMediaAllowed(db, new URL(mediaUrl), config.secret, input.event.fromPhoneNumber, input.routeId)) return text('homes_media_unavailable', 'This home or its photo permission changed.');
      const buttons = propertyButtons(matchId);
      if (index < photos.length) buttons[0] = { id: `homes:media:photos:${matchId}:${category}`, title: 'More photos' };
      else if (media.some(item => item.media_type === 'video' && item.classification === 'walkthrough') && mode === 'standard') buttons[0] = { id: `homes:media:tour:${matchId}`, title: 'Watch video' };
      else buttons[0] = { id: `homes:detail:${matchId}`, title: 'Home details' };
      return { outcome: 'homes_native_photo', writes: prior ? 0 : 1, message: mediaReply('image', `Here's photo ${index} of ${photos.length} for ${propertyLabel(detail)}. ${item.room_label ? `The supplier labelled it: ${item.room_label}.` : item.classification === 'interior' ? 'It shows inside the home.' : item.classification === 'exterior' ? 'It shows the outside of the home.' : 'It shows around the home.'}\n\n${sourceLabel(item, captureDate ?? null)}`, mediaUrl, buttons) };
    }
    const videos = media.filter(m => m.media_type === 'video' && m.classification === 'walkthrough');
    if (!videos.length) {
      await requestHomesOperation(db, scope, { kind: 'question', matchId, question: `Please obtain a permitted walkthrough of ${propertyLabel(detail)}.`, sourceEventId: input.sourceEventId });
      return text('homes_tour_missing', `${propertyLabel(detail)}: no approved walkthrough is available. Staff has the request.`, 1);
    }
    const chosen = await db.transaction(async tx => {
      await tx.queryOne('SELECT id FROM homes_participants WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [scope.tenantId, scope.participantId]);
      const prior = await tx.queryOne<{ item_id: string }>('SELECT item_id FROM homes_media_dispatches WHERE tenant_id=$1 AND participant_id=$2 AND source_event_id=$3', [scope.tenantId, scope.participantId, input.sourceEventId]);
      const recorded = await tx.query<{ item_id: string }>('SELECT item_id FROM homes_media_dispatches WHERE tenant_id=$1 AND participant_id=$2 AND match_id=$3 AND category=$4 ORDER BY created_at,source_event_id', [scope.tenantId, scope.participantId, matchId, 'tour']);
      const used = new Set(recorded.map(row => row.item_id));
      const canonical: { video: MediaRow; index: number; id: string }[] = [];
      for (const video of videos) {
        const known = await tx.queryOne<{ total_duration_seconds: number }>('SELECT total_duration_seconds FROM homes_media_chapters WHERE tenant_id=$1 AND media_id=$2 ORDER BY chapter_index LIMIT 1', [scope.tenantId, video.id]);
        for (let index = 0; index < (known ? chapterCount(Number(known.total_duration_seconds)) : 1); index++) canonical.push({ video, index, id: `${video.id}:${index}` });
      }
      const numbered = body.match(/^resend chapter (\d{1,3})$/i);
      const resendId = replayAction ? replayAction[2] : numbered ? canonical[Number(numbered[1]) - 1]?.id : resendLast ? recorded.at(-1)?.item_id : undefined;
      let choice: { video: MediaRow; index: number } | undefined;
      const requestedId = prior?.item_id ?? resendId;
      if (requestedId) {
        const item = canonical.find(part => part.id === requestedId && (!(numbered || replayAction) || used.has(part.id)));
        if (item) choice = { video: item.video, index: item.index };
      } else if (!prior && !resendId && !numbered && !replayAction) choice = canonical.find(part => !used.has(part.id));
      if (!choice) return { result: text('homes_tour_complete', `${propertyLabel(detail)}: no further approved walkthrough part is ready.`, 0, recover('tour')) };
      const { video, index: requestedIndex } = choice;
      if (!prior && !await recordDispatch(tx, scope, matchId, 'tour', `${video.id}:${requestedIndex}`, input.sourceEventId)) return { result: text('homes_tour_conflict', 'This tour request was already processed.', 0, [{ id: `homes:media:tour:${matchId}`, title: 'Next part' }, ...homeControls]) };
      return { video, requestedIndex, prior: Boolean(prior) };
    });
    if ('result' in chosen) return chosen.result;
    const { video, requestedIndex, prior } = chosen;
    let chapter;
    try {
      chapter = (await withinInboxLease(preparedChapters(db, config.storage, video, requestedIndex)))[0];
      if (!chapter) throw new Error('Walkthrough chapter unavailable');
      await db.execute("UPDATE homes_media_dispatches SET status='prepared' WHERE tenant_id=$1 AND participant_id=$2 AND source_event_id=$3 AND status='failed'", [scope.tenantId, scope.participantId, input.sourceEventId]);
    } catch {
      await db.execute("UPDATE homes_media_dispatches SET status='failed' WHERE tenant_id=$1 AND participant_id=$2 AND source_event_id=$3", [scope.tenantId, scope.participantId, input.sourceEventId]);
      await requestHomesOperation(db, scope, { kind: 'question', matchId, question: `Approved walkthrough of ${propertyLabel(detail)} failed native video preparation. Obtain a compatible permitted replacement.`, sourceEventId: input.sourceEventId });
      return text('homes_tour_failed', `${propertyLabel(detail)}: walkthrough clip ${videos.indexOf(video) + 1} could not be prepared. Staff has a replacement request.`, 1, [{ id: `homes:media:tour:${matchId}`, title: 'Next part' }, ...homeControls]);
    }
    const part = chapter.chapter_index + 1, total = chapterCount(Number(chapter.total_duration_seconds));
    const mediaUrl = signedUrl(config, { ...scope, matchId, listingId: detail.listingId, mediaId: video.id, chapterId: chapter.id, routeId: input.routeId ?? await propertyRoute(db, detail), expiry: Date.now() + 5 * 60_000 });
    if (!await homesNativeMediaAllowed(db, new URL(mediaUrl), config.secret, input.event.fromPhoneNumber, input.routeId)) return text('homes_media_unavailable', 'This home or its walkthrough permission changed.');
    const more = part < total || videos.indexOf(video) < videos.length - 1;
    const buttons = [more ? { id: `homes:media:tour:${matchId}`, title: 'Next part' } : { id: `homes:media:photos:${matchId}:all`, title: 'See photos' }, { id: `homes:media:replay:${matchId}:${chapter.id}`, title: 'Replay part' }, { id: `homes:actions:${matchId}`, title: 'More actions' }];
    return { outcome: 'homes_native_video', writes: prior ? 0 : 1, message: mediaReply('video', `Here's video ${videos.indexOf(video) + 1} of ${videos.length} for ${propertyLabel(detail)}. This is part ${part} of ${total}, lasting ${Number(Number(chapter.duration_seconds).toFixed(2))} seconds; the original video is ${Number(Number(chapter.total_duration_seconds).toFixed(2))} seconds.\n\n${sourceLabel(video)} We've split it into short parts. We haven't checked unseen rooms or access.`, mediaUrl, buttons) };
  } catch {
    return text('homes_media_unavailable', 'Media is unavailable for this current Homes match.');
  }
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

export async function homesNativeMediaResponse(db: AppDatabase, env: RuntimeEnv, url: URL, storage?: UploadStorage): Promise<WebResponse> {
  if (!env.HOMES_ENABLED || !env.AUTH_SESSION_SECRET) return noMedia;
  const allowed = await homesNativeMediaAllowed(db, url, env.AUTH_SESSION_SECRET);
  if (!allowed) return noMedia;
  try {
    const source = storage ?? createUploadStorageFromEnv(env);
    if (allowed.proof.chapterId) {
      const chapter = await db.queryOne<{ storage_key: string; byte_size: number; content_sha256: string }>('SELECT storage_key,byte_size,content_sha256 FROM homes_media_chapters WHERE id=$1 AND tenant_id=$2 AND media_id=$3', [allowed.proof.chapterId, allowed.proof.tenantId, allowed.proof.mediaId]);
      if (!chapter) return noMedia;
      const bytes = await source.get(chapter.storage_key);
      if (!bytes.length || bytes.length !== Number(chapter.byte_size) || bytes.length > 16_000_000 || createHash('sha256').update(bytes).digest('hex') !== chapter.content_sha256) return noMedia;
      if (!await homesNativeMediaAllowed(db, url, env.AUTH_SESSION_SECRET)) return noMedia;
      return { status: 200, contentType: 'video/mp4', body: bytes, headers: { 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' } };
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
