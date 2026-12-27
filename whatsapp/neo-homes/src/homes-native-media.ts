import type { AppDatabase } from "../../../platform/neo-api/src/shared/db";
import type { WhatsAppOutboundMessagePayload } from "../../../platform/neo-api/src/shared/whatsapp-contracts";
import { homesCostDescription } from "../../../platform/neo-api/src/homes/homes-costs";
import { homesReply, type HomesChoice } from "./homes-replies";
import { chapterCount, preparedChapters, preparedPhoto } from "../../../platform/neo-api/src/homes/homes-media-variants";
import { homesPropertyDetail, homesStaffOwnsConversation, requestHomesOperation, type HomesPropertyDetail, type HomesRenterScope } from "../../../platform/neo-api/src/homes/homes-renter-journey";
import type { HomesSupplyConversationResult } from "./homes-conversation";
import { UploadStorageTimeoutError } from "../../../platform/neo-api/src/shared/uploads";
import type { MediaRow, MediaInput, Preference } from "../../../platform/neo-api/src/homes/homes-native-media";
import { preference, permissionedMedia, settings, signedUrl, propertyRoute, uuid, recordDispatch, homesNativeMediaAllowed } from "../../../platform/neo-api/src/homes/homes-native-media";

const text = (outcome: string, body: string, writes: 0 | 1 = 0, choices: HomesChoice[] = [{ id: 'my options', title: 'Current options' }]): HomesSupplyConversationResult => ({ outcome, writes, message: homesReply(body, choices) });

async function withinInboxLease<T>(task: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([task, new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new Error('Homes media preparation is still running')), 22_000); })]);
  } finally { if (timer) clearTimeout(timer); }
}

function propertyLabel(detail: HomesPropertyDetail): string { return `Home ${detail.listingId.slice(0, 8)}`; }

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
  } catch (error) {
    // The photo is fine. Storage is not, so staff cannot help with another one.
    if (error instanceof UploadStorageTimeoutError) return fallback('homes_property_photo_later', `${body}\nPhotos can't be loaded right now. Please try again in a few minutes.`);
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
    if (!recent) return text('homes_media_nothing_to_resend', 'No earlier apartment media item is recorded for this chat. Choose a current home.');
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
      } catch (error) {
        await db.execute("UPDATE homes_media_dispatches SET status='failed' WHERE tenant_id=$1 AND participant_id=$2 AND source_event_id=$3", [scope.tenantId, scope.participantId, input.sourceEventId]);
        if (error instanceof UploadStorageTimeoutError) return text('homes_gallery_later', `${propertyLabel(detail)}: this photo can't be loaded right now. Please try again in a few minutes.`, 1, recover(category));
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
    } catch (error) {
      await db.execute("UPDATE homes_media_dispatches SET status='failed' WHERE tenant_id=$1 AND participant_id=$2 AND source_event_id=$3", [scope.tenantId, scope.participantId, input.sourceEventId]);
      if (error instanceof UploadStorageTimeoutError) return text('homes_tour_later', `${propertyLabel(detail)}: this video can't be loaded right now. Please try again in a few minutes.`, 1, recover('tour'));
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
