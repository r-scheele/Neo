import "./support/block-network";
import { homesErasureAuthority } from "./homes-erasure-fixture";
import { confirmFixtureRentalCosts } from "./homes-rental-cost-fixture";
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { openTestDatabase, runMigrations } from '../src/shared/db';
import { createUser } from '../src/commerce/commerce';
import { HOMES_MAX_VIDEO_BYTES, createOrResumeHomesListingDraft, addHomesListingMedia, publishHomesListing, setHomesListingLocation, stageHomesListingPublication, updateHomesListingDetails } from '../src/homes/homes-listings';
import { createOrResumeHomesSearchDraft, updateHomesSearch, stageHomesSearchAction, confirmHomesSearchAction } from '../src/homes/homes-searches';
import { evaluateHomesSearchMatches } from '../src/homes/homes-matching';
import { deleteHomesParticipantData, } from '../src/homes/homes-privacy';
import { homesPhotoResponse } from '../src/homes/homes-photos';
import { homesNativeMediaAllowed } from '../src/homes/homes-native-media';
import { drainHomesMediaCleanup, photoCaptureDate, preparedChapters, preparedPhoto, safePhoto } from '../src/homes/homes-media-variants';
import { processHomesConversation } from "../../../whatsapp/neo-homes/src/homes-conversation";
import { createOutboxWhatsAppProvider, createRuntimeWorkerHandlers, deliverWhatsAppOutboxCommand, type WhatsAppSendCommandPayload } from '../src/shared/provider-runtime';
import { getOutboxCommand, receiveInboxEvent } from '../src/shared/durable-queue';
import { mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import { type WhatsAppOutboundMessage } from "../src/shared/whatsapp-contracts";
import { mockPaymentProvider } from '../src/shared/payments';
import { mockLogisticsProvider } from '../src/shared/shipments';
import { UploadStorageTimeoutError } from '../src/shared/uploads';

const run = promisify(execFile);
const phone = '+2348000000911';
const supplierPhone = '+2348000000910';
const now = new Date().toISOString();
const expiry = new Date(Date.now() + 30 * 86400_000).toISOString();
function deferred() { let resolve: () => void = () => undefined; const promise = new Promise<void>(done => { resolve = () => { done(); }; }); return { promise, resolve }; }
function videoChapterId(url: string): string { return JSON.parse(Buffer.from(new URL(url).searchParams.get('proof')!.split('.')[0], 'base64url').toString()).chapterId; }
function exifDate(value: string, little = true, tag = 0x9003): Buffer {
  const tiff = Buffer.alloc(84); tiff.write(little ? 'II' : 'MM');
  const u16 = (v: number, at: number) => little ? tiff.writeUInt16LE(v, at) : tiff.writeUInt16BE(v, at);
  const u32 = (v: number, at: number) => little ? tiff.writeUInt32LE(v, at) : tiff.writeUInt32BE(v, at);
  u16(42, 2); u32(8, 4); u16(1, 8); u16(0x8769, 10); u16(4, 12); u32(1, 14); u32(26, 18);
  u16(1, 26); u16(tag, 28); u16(2, 30); u32(20, 32); u32(44, 36); tiff.write(value, 44); tiff.write('PRIVATE_GPS_MARKER', 64);
  return Buffer.concat([Buffer.from('Exif\0\0'), tiff]);
}
function jpegExif(exif: Buffer): Buffer { const header = Buffer.alloc(4); header[0]=255; header[1]=225; header.writeUInt16BE(exif.length+2,2); return Buffer.concat([header,exif]); }

test('Photo dates use only valid original EXIF dates, tolerate malformed metadata and never expose private tags', () => {
  const now = '2026-10-07T12:00:00.000Z';
  for (const little of [true,false]) {
    const exif=exifDate('2026:10:06 23:30:12',little);const jpeg=Buffer.concat([Buffer.from([255,216]),jpegExif(exif),Buffer.from([255,217])]);
    assert.equal(photoCaptureDate(jpeg,'image/jpeg',now),'2026-10-06');assert.equal(safePhoto(jpeg,'image/jpeg').includes(Buffer.from('PRIVATE_GPS_MARKER')),false);
    const tiff=exif.subarray(6);const pngHeader=Buffer.alloc(8);pngHeader.writeUInt32BE(tiff.length);pngHeader.write('eXIf',4);const png=Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),pngHeader,tiff,Buffer.alloc(4)]);assert.equal(photoCaptureDate(png,'image/png',now),'2026-10-06');
    const webpHeader=Buffer.alloc(8);webpHeader.write('EXIF');webpHeader.writeUInt32LE(exif.length,4);const webp=Buffer.concat([Buffer.from('RIFF\0\0\0\0WEBP'),webpHeader,exif]);assert.equal(photoCaptureDate(webp,'image/webp',now),'2026-10-06');
  }
  for(const value of ['2026:02:30 12:00:00','2026:10:08 12:00:00','2026:10:06 25:00:00','0000:00:00 00:00:00'])assert.equal(photoCaptureDate(Buffer.concat([Buffer.from([255,216]),jpegExif(exifDate(value)),Buffer.from([255,217])]),'image/jpeg',now),undefined);
  assert.equal(photoCaptureDate(Buffer.concat([Buffer.from([255,216]),jpegExif(exifDate('2026:10:06 12:00:00',true,0x9004)),Buffer.from([255,217])]),'image/jpeg',now),undefined,'digitization is not date taken');
  const valid=Buffer.concat([Buffer.from([255,216]),jpegExif(exifDate('2026:10:06 12:00:00')),Buffer.from([255,217])]);for(let n=0;n<valid.length;n++)assert.doesNotThrow(()=>photoCaptureDate(valid.subarray(0,n),'image/jpeg',now));
  const nonAscii=exifDate('2026:10:06 12:00:00');nonAscii[6+44]! |= 0x80;assert.equal(photoCaptureDate(Buffer.concat([Buffer.from([255,216]),jpegExif(nonAscii)]),'image/jpeg',now),undefined,'non-ASCII bytes cannot become valid date digits');
  const corrupt=exifDate('2026:10:06 12:00:00');corrupt.writeUInt32LE(0xffffffff,6+18);assert.equal(photoCaptureDate(Buffer.concat([Buffer.from([255,216]),jpegExif(corrupt)]),'image/jpeg',now),undefined);
  assert.equal(photoCaptureDate(Buffer.from([255,216,255,217]),'image/jpeg',now),undefined);
  assert.equal(photoCaptureDate(Buffer.concat([Buffer.from([255,216]),jpegExif(exifDate('2026:10:06 12:00:00')),jpegExif(exifDate('2026:10:05 12:00:00')),Buffer.from([255,217])]),'image/jpeg',now),undefined,'conflicting original dates stay unknown');
});

// A 32x24 test picture saved as a progressive JPEG, as web tools and photo editors do. ffmpeg cannot write one.
const progressive = Buffer.from('/9j/2wBDAAgQEBMQExYWFhYWFhoYGhsbGxoaGhobGxsdHR0iIiIdHR0bGx0dICAiIiUmJSMjIiMmJigoKDAwLi44ODpFRVP/wgARCAAYACADASIAAhEAAxEA/8QAGAAAAwEBAAAAAAAAAAAAAAAAAAMFBAb/xAAXAQADAQAAAAAAAAAAAAAAAAADBAUB/9oADAMBAAIQAxAAAAHlrGSgk9zVNbqIZzAn5O1hXB//xAAcEAADAAEFAAAAAAAAAAAAAAAAAQIhAxARMUL/2gAIAQEAAQUCzyr1EZlzdiPLJH2tkf/EACIRAAECBQQDAAAAAAAAAAAAAAEAAgMREjOBITJCUZGhsf/aAAgBAwEBPwF8IV6nbVI+pBFgLHM49YB84Ue8c/SjbK//xAAgEQABBAIBBQAAAAAAAAAAAAABAAIRIQNBBDFScYGR/9oACAECAQE/AeRmOY22poG4lOzPLZk/T3RPjfVa9Jy//8QAIRAAAAQFBQAAAAAAAAAAAAAAAAECIRARMYHBIEFxobH/2gAIAQEABj8CYV8g2AouGEurhBUN7TMK3zp//8QAIhAAAgIBAwQDAAAAAAAAAAAAAREAITEQQVFhcYGhscHw/9oACAEBAAE/IbkO7b5MPEDY8KuWkpUdHOxz6lxvX2i8xL9SzARhvPNWXdeYaRUSR6wOXU2JBrgbU/fjQM6P/9oADAMBAAIAAwAAABDwd1z/xAAdEQEAAgICAwAAAAAAAAAAAAABABExQSGhYYGx/9oACAEDAQE/EMyL7C3CaUL4b8RAKpF1UoJWwG16nek7p9J//8QAHREAAgICAwEAAAAAAAAAAAAAASERMQBBEFFx0f/aAAgBAgEBPxBAiHQUSS4QqgFeS8Q0yLQmE+m8NfHD/8QAHxABAAICAgIDAAAAAAAAAAAAAQARITFBUWGhgZGx/9oACAEBAAE/EF46LaABauAPKyrAo3MC/oLqeOFHAgwiWh7Lj0cNugC8qKCNNGIWpLsD3XBnqexu+Vej6TVlkF0C2joy3mtkWmrJc9uK2ZKzWibfiOU1TlP/2Q==', 'base64');

test('Progressive photos and photos with an HDR second picture are shown, without metadata or the second picture', async () => {
  const start = progressive.subarray(0, 2), picture = progressive.subarray(2), privateTags = jpegExif(exifDate('2026:10:06 12:00:00'));
  const second = Buffer.concat([start, privateTags, picture]);
  assert.ok(progressive.toString('latin1').split('\xff\xda').length > 3, 'the sample has several scans');
  for (const photo of [Buffer.concat([start, privateTags, picture]), Buffer.concat([start, privateTags, picture, second]), Buffer.concat([progressive, Buffer.from('PRIVATE_GPS_MARKER')])]) {
    assert.deepEqual(safePhoto(photo, 'image/jpeg'), progressive);
    const media = { id: 'photo', tenant_id: 'neo-homes', storage_key: 'photo', content_type: 'image/jpeg', byte_size: photo.length, content_sha256: createHash('sha256').update(photo).digest('hex') };
    const storage = { get: async () => photo, put: async () => assert.fail('no copy is stored'), remove: async () => assert.fail('nothing is removed') };
    assert.equal((await preparedPhoto({} as never, storage, media)).storageKey, 'photo');
  }
});

test('Photos with metadata between scans, too many scans or no end are still refused', () => {
  const lastScan = progressive.lastIndexOf(Buffer.from([255, 218]));
  const hidden = (segment: Buffer) => Buffer.concat([progressive.subarray(0, lastScan), segment, progressive.subarray(lastScan)]);
  assert.deepEqual(safePhoto(hidden(Buffer.alloc(0)), 'image/jpeg'), progressive);
  const applicationTags = Array.from({ length: 16 }, (_, n) => Buffer.from([255, 0xe0 + n, 0, 6, 71, 80, 83, 0]));
  for (const segment of [jpegExif(exifDate('2026:10:06 12:00:00')), ...applicationTags, Buffer.from([255, 254, 0, 6, 71, 80, 83, 0]), Buffer.from([255, 192, 0, 4, 0, 0])]) assert.throws(() => safePhoto(hidden(segment), 'image/jpeg'), /late metadata/);
  const scan = progressive.subarray(lastScan, -2);
  assert.throws(() => safePhoto(hidden(Buffer.concat(Array.from({ length: 31 }, () => scan))), 'image/jpeg'), /Too many scans/);
  for (let length = 0; length < progressive.length; length++) assert.throws(() => safePhoto(progressive.subarray(0, length), 'image/jpeg'));
});

test('Homes native preview, complete requested gallery, preference, video chapters and send-time permission', { timeout: 120_000 }, async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const blobs = new Map<string, Buffer>();
  const storage = { async get(key: string) { const data = blobs.get(key); if (!data) throw new Error('Media absent'); return data; }, async put(key: string, input: { data: Buffer }) { if (blobs.has(key)) throw new Error('Storage is write once'); blobs.set(key, input.data); }, async remove(key: string) { blobs.delete(key); } };
  const directory = await mkdtemp(join(tmpdir(), 'neo-homes-test-'));
  try {
    const videoPath = join(directory, 'source.mp4');
    const secondVideoPath = join(directory, 'second.mp4');
    const photoPath = join(directory, 'synthetic-room.jpg');
    await run('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=32x32:r=25:d=60.2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-y', videoPath], { timeout: 30_000, maxBuffer: 64_000 });
    await run('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=24', '-t', '11', '-metadata', 'comment=PRIVATE_CONTACT_MARKER', '-metadata', 'location=+09.1000+007.1000/', '-c:v', 'libx264', '-threads', '1', '-preset', 'ultrafast', '-crf', '0', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-y', secondVideoPath], { timeout: 10_000, maxBuffer: 64_000 });
    await run('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=gray:s=64x48', '-frames:v', '1', '-c:v', 'mjpeg', '-y', photoPath], { timeout: 10_000, maxBuffer: 64_000 });
    const video = await readFile(videoPath);
    const shortVideo = await readFile(secondVideoPath);
    assert.ok(shortVideo.length > 16_000_000 && shortVideo.length < HOMES_MAX_VIDEO_BYTES, 'real video payload exceeds the native output limit');
    const padding = Buffer.alloc(HOMES_MAX_VIDEO_BYTES - shortVideo.length);
    padding.writeUInt32BE(padding.length, 0);
    padding.write('free', 4, 'ascii');
    const secondVideo = Buffer.concat([shortVideo, padding]);
    assert.equal(secondVideo.length, HOMES_MAX_VIDEO_BYTES, 'a playable walkthrough at the upload boundary');
    const jpeg = await readFile(photoPath);
    const datedJpeg = Buffer.concat([jpeg.subarray(0,2),jpegExif(exifDate('2026:10:06 23:30:12')),jpeg.subarray(2)]);
    const webp = await readFile(new URL('../assets/seed/catalogue/category-10/product-02.webp', import.meta.url));
    const listingDraft = await createOrResumeHomesListingDraft(db, { tenantId: 'neo-homes', phoneNumber: supplierPhone, actorId: supplierPhone, conversationIdentity: 'homes:supplier', sourceRouteId: 'homes-primary', sourceEventId: 'native-listing', traceId: 'native-listing', now });
    const ls = { tenantId: 'neo-homes', ownerParticipantId: listingDraft.participant.id, actorId: supplierPhone, listingId: listingDraft.listing.id, conversationIdentity: 'homes:supplier' };
    let listing = await setHomesListingLocation(db, { ...ls, expectedVersion: 1, latitude: 9.1, longitude: 7.1, source: 'whatsapp_shared_location', sourceEventId: 'native-location', traceId: 'native-location', now });
    listing = await updateHomesListingDetails(db, { ...ls, expectedVersion: listing.version, apartmentType: 'Two-bedroom flat', rentMinorUnits: 300_000_000, rentPeriod: 'annual', rentPeriodsDueUpfront: 1, feesConfirmed: true, areaLabel: 'Gwarinpa', availabilityDate: now.slice(0, 10), sourceEventId: 'native-details', traceId: 'native-details', now });
    const photoIds: string[] = [];
    for (const [index, category] of (['interior', 'exterior', 'surroundings'] as const).entries()) {
      const added = await addHomesListingMedia(db, storage, { ...ls, expectedVersion: listing.version, classification: category, provider: 'mock', providerMediaId: `native-photo-${index}`, providerMessageId: `native-photo-${index}`, sourceEventId: `native-photo-${index}`, traceId: `native-photo-${index}`, file: { contentType: 'image/jpeg', fileName: `${category}.jpg`, data: index === 0 ? datedJpeg : jpeg }, now });
      listing = added.listing;
      photoIds.push(added.media.id);
    }
    await db.execute('UPDATE homes_listing_media SET room_label=$1 WHERE id=$2', ['kitchen', photoIds[0]]);
    await db.execute('UPDATE homes_listing_media SET created_at=$1 WHERE id=$2', [new Date(Date.parse(now)-1000).toISOString(), photoIds[0]]);
    const addedWebp = await addHomesListingMedia(db, storage, { ...ls, expectedVersion: listing.version, classification: 'interior', provider: 'mock', providerMediaId: 'native-webp', providerMessageId: 'native-webp', sourceEventId: 'native-webp', traceId: 'native-webp', file: { contentType: 'image/webp', fileName: 'bedroom.webp', data: webp }, now });
    listing = addedWebp.listing;
    await db.execute('UPDATE homes_listing_media SET room_label=$1 WHERE id=$2', ['bedroom', addedWebp.media.id]);
    const addedVideo = await addHomesListingMedia(db, storage, { ...ls, expectedVersion: listing.version, classification: 'walkthrough', provider: 'mock', providerMediaId: 'native-video', providerMessageId: 'native-video', sourceEventId: 'native-video', traceId: 'native-video', file: { contentType: 'video/mp4', fileName: 'synthetic-codec-test.mp4', data: video }, now });
    listing = addedVideo.listing;
    const addedSecondVideo = await addHomesListingMedia(db, storage, { ...ls, expectedVersion: listing.version, classification: 'walkthrough', provider: 'mock', providerMediaId: 'native-video-second', providerMessageId: 'native-video-second', sourceEventId: 'native-video-second', traceId: 'native-video-second', file: { contentType: 'video/mp4', fileName: 'second-synthetic-codec-test.mp4', data: secondVideo }, now: new Date(Date.parse(now) + 1000).toISOString() });
    listing = addedSecondVideo.listing;
    listing = await confirmFixtureRentalCosts(db, ls, now);
    const review = await stageHomesListingPublication(db, { ...ls, expectedVersion: listing.version, sourceEventId: 'native-review', traceId: 'native-review', expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(), now });
    listing = await publishHomesListing(db, { ...ls, token: review.token, confirmationEventId: 'native-publish', traceId: 'native-publish', now });
    const searchDraft = await createOrResumeHomesSearchDraft(db, { tenantId: 'neo-homes', phoneNumber: phone, actorId: phone, conversationIdentity: 'homes:renter', sourceRouteId: 'homes-primary', sourceEventId: 'native-search', traceId: 'native-search', now });
    const ss = { tenantId: 'neo-homes', participantId: searchDraft.participant.id, actorId: phone, subscriptionId: searchDraft.subscription.id, conversationIdentity: 'homes:renter' };
    let search = await updateHomesSearch(db, { ...ss, expectedVersion: 1, apartmentType: 'Two-bedroom flat', areaLabel: 'Gwarinpa', maxUpfrontMinorUnits: 400_000_000, moveInStart: now.slice(0, 10), notificationConsent: true, notificationPreference: 'standard', expiresAt: expiry, sourceEventId: 'native-criteria', traceId: 'native-criteria', now });
    const searchReview = await stageHomesSearchAction(db, { ...ss, action: 'activate_search', expectedVersion: search.version, sourceEventId: 'native-search-review', traceId: 'native-search-review', expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(), now });
    search = await confirmHomesSearchAction(db, { ...ss, action: 'activate_search', token: searchReview.token, confirmationEventId: 'native-search-activate', traceId: 'native-search-activate', now });
    const matched = await evaluateHomesSearchMatches(db, { tenantId: 'neo-homes', subscriptionId: search.id, routeId: 'homes-primary', channelAddress: { businessAccountId: 'waba', phoneNumberId: 'homes' }, sourceEventId: 'native-match', traceId: 'native-match', now });
    const match = matched.eligible[0]!;
    assert.ok(match);
    // This preview case exercises a legacy disclosure with unconfirmed charges.
    await db.execute('UPDATE homes_listings SET fees_confirmed=FALSE,rental_costs_json=NULL WHERE id=$1', [listing.id]);
    let sequence = 0;
    const turn = (body: string, eventId = `native-turn-${++sequence}`) => processHomesConversation(db, { tenantId: 'neo-homes', conversationIdentity: 'homes:renter', routeId: 'homes-primary', sourceEventId: eventId, traceId: eventId, provider: mockWhatsAppProvider, uploadStorage: storage, mediaConfig: { baseUrl: 'http://127.0.0.1:3290', secret: 'native-secret' }, event: { eventId, providerMessageId: eventId, fromPhoneNumber: phone, messageType: 'text', body, rawPayload: {} } });
    const supplierTurn = (body: string) => { const eventId=`native-supplier-${++sequence}`; return processHomesConversation(db, { tenantId: 'neo-homes', conversationIdentity: ls.conversationIdentity, routeId: 'homes-primary', sourceEventId: eventId, traceId: eventId, provider: mockWhatsAppProvider, uploadStorage: storage, mediaConfig: { baseUrl: 'http://127.0.0.1:3290', secret: 'native-secret' }, event: { eventId, providerMessageId: eventId, fromPhoneNumber: supplierPhone, messageType: 'text', body, rawPayload: {} } }); };
    const permissionToken = (result: Awaited<ReturnType<typeof supplierTurn>>) => { assert.equal(result.message.interactive?.type, 'button'); return result.message.interactive!.type === 'button' ? result.message.interactive!.buttons[0]!.id : ''; };
    const env = { HOMES_ENABLED: true, AUTH_SESSION_SECRET: 'native-secret' } as Parameters<typeof homesPhotoResponse>[1];
    const malformed = Buffer.from([255, 216, 255, 218, 0, 2, 255, 217]);
    await assert.rejects(() => preparedPhoto(db, { ...storage, get: async () => malformed }, { id: photoIds[0]!, tenant_id: 'neo-homes', storage_key: 'broken', content_type: 'image/jpeg', byte_size: malformed.length, content_sha256: createHash('sha256').update(malformed).digest('hex') }), /Photo dimensions|ffprobe|Invalid data/);
    const absent = await turn(`homes:detail:${match.id}`);
    assert.equal(absent.message.messageType, 'interactive');
    assert.match(absent.message.body ?? '', /Photo unavailable|no approved/i);
    const photoPermission = await supplierTurn('share listing photos with matched renters');
    assert.match(photoPermission.message.body ?? '', /photos only/);
    await supplierTurn(permissionToken(photoPermission));
    const photoOnlyVideo = await turn('full tour');
    assert.equal(photoOnlyVideo.message.messageType, 'interactive');
    assert.equal((await db.queryOne<{matched_video_permission:boolean}>('SELECT matched_video_permission FROM homes_listings WHERE id=$1', [listing.id]))?.matched_video_permission, false);
    assert.equal((await db.query('SELECT id FROM homes_media_chapters')).length, 0);
    const [raceOne, raceTwo] = await Promise.all([turn(`homes:media:photos:${match.id}:bedroom`), turn(`homes:media:photos:${match.id}:bedroom`)]);
    assert.deepEqual([raceOne.message.messageType, raceTwo.message.messageType].sort(), ['image', 'interactive']);
    assert.equal((await db.query('SELECT * FROM homes_media_images WHERE media_id=$1', [addedWebp.media.id])).length, 1);
    const preview = await turn(`homes:detail:${match.id}`);
    assert.equal(preview.message.messageType, 'image');
    assert.match(preview.message.body ?? '', /Here's a two-bedroom flat in Gwarinpa \(Home [a-f0-9]{8}\)/);
    assert.match(preview.message.body ?? '', /Total package not confirmed.*₦3,000,000/s);
    assert.match(preview.message.body ?? '', /Lister to confirm:.*other mandatory fees/i);
    assert.match(preview.message.body ?? '', /metadata says it was taken on 6 Oct 2026.*haven't verified that date/s);
    assert.equal((await db.queryOne<{capture_date:string|null}>('SELECT capture_date FROM homes_listing_media WHERE id=$1',[photoIds[0]]))?.capture_date,null,'date comes from the private original without storing another metadata record');
    assert.match((await turn(`homes:detail:${match.id}`)).message.body ?? '', /metadata says it was taken on 6 Oct 2026/,'existing uploads read their original metadata too');
    assert.doesNotMatch(preview.message.body ?? '', /https?:\/\//);
    assert.ok((preview.message.body ?? '').length < 700, 'production preview is readable without hiding unknown costs');
    assert.equal(preview.message.interactive?.type, 'button');
    if (preview.message.interactive?.type === 'button') {
      assert.equal(preview.message.interactive.body, preview.message.body);
      assert.deepEqual(preview.message.interactive.buttons, [
        { id: `homes:media:photos:${match.id}:all`, title: 'See photos' },
        { id: `homes:costs:${match.id}`, title: 'View costs' },
        { id: `homes:actions:${match.id}`, title: 'More actions' },
      ]);
    }
    assert.match((await turn(`homes:costs:${match.id}`)).message.body ?? '', /annual|year/i);
    assert.doesNotMatch((await supplierTurn(`homes:costs:${match.id}`)).message.body ?? '', /₦3,000,000/);
    assert.match((await turn('costs')).message.body ?? '', /annual|year/i);
    assert.match((await turn('details')).message.body ?? '', /Two-bedroom flat|Gwarinpa/);
    const previewUrl = new URL(preview.message.mediaUrl!);
    assert.equal((await homesPhotoResponse(db, env, previewUrl, storage)).status, 200);
    assert.equal(Buffer.from((await homesPhotoResponse(db, env, previewUrl, storage)).body).includes(Buffer.from('PRIVATE_GPS_MARKER')),false);
    const recoveryMessages: WhatsAppOutboundMessage[] = [];
    const recoveryProvider = { ...mockWhatsAppProvider, sendMessage(message: WhatsAppOutboundMessage) { recoveryMessages.push(message); return { providerMessageId: 'native-recovery', rawPayload: {} }; } };
    const recovery = await receiveInboxEvent(db, { tenantId: 'neo-homes', domain: 'homes', eventContractVersion: 'neo-homes-provider-events-v1', provider: 'mock', eventType: 'whatsapp_message', providerEventId: 'native-recovery', conversationKey: 'homes:renter', traceId: 'native-recovery', payload: { eventId: 'native-recovery', providerMessageId: 'native-recovery', fromPhoneNumber: phone, messageType: 'interactive', body: `homes:detail:${match.id}`, rawPayload: {}, channelRoute: { routeId: 'homes-primary', domain: 'homes' } } });
    const recoveryHandlers = createRuntimeWorkerHandlers(db, { whatsappProvider: recoveryProvider, paymentProvider: mockPaymentProvider, logisticsProvider: mockLogisticsProvider, conversationPlanner: mockConversationPlanner, whatsappDeliveryMode: 'direct', paymentDeliveryMode: 'outbox', logisticsDeliveryMode: 'outbox', automatedCommerceWritesEnabled: false, homesEnabled: true, homesSupplyEnabled: true, homesDemandEnabled: true, homesMatchingEnabled: true, appUrl: 'http://127.0.0.1:3290', uploadStorage: storage });
    await recoveryHandlers.inbox(recovery.event);
    assert.equal(recoveryMessages.length, 1);
    assert.equal(recoveryMessages[0]!.mediaUrl, undefined, 'unavailable send authorization must not deliver media');
    assert.doesNotMatch(recoveryMessages[0]!.body ?? '', /Send [“]|https?:/);
    assert.equal(recoveryMessages[0]!.interactive?.type, 'button');
    if (recoveryMessages[0]!.interactive?.type === 'button') assert.deepEqual(recoveryMessages[0]!.interactive.buttons, [{ id: 'my options', title: 'Current options' }]);
    assert.ok(await homesNativeMediaAllowed(db, previewUrl, 'native-secret', phone, 'homes-primary'));
    assert.equal(await homesNativeMediaAllowed(db, previewUrl, 'native-secret', supplierPhone, 'homes-primary'), undefined);
    assert.equal(await homesNativeMediaAllowed(db, previewUrl, 'native-secret', phone, 'wrong-route'), undefined);
    for (const revoke of ['preference', 'permission'] as const) {
      const entered = deferred(), release = deferred();
      const blocked = homesPhotoResponse(db, env, previewUrl, { ...storage, async get(key: string) { entered.resolve(); await release.promise; return storage.get(key); } });
      await entered.promise;
      if (revoke === 'preference') await db.execute("INSERT INTO homes_media_preference (tenant_id,participant_id,mode,updated_at) VALUES ($1,$2,'text_only',$3) ON CONFLICT (tenant_id,participant_id) DO UPDATE SET mode='text_only',updated_at=$3", ['neo-homes', ss.participantId, now]);
      else await db.execute('UPDATE homes_listings SET matched_media_permission=FALSE,matched_video_permission=FALSE WHERE id=$1', [listing.id]);
      release.resolve();
      assert.equal((await blocked).status, 404);
      if (revoke === 'preference') await db.execute("UPDATE homes_media_preference SET mode='standard' WHERE tenant_id=$1 AND participant_id=$2", ['neo-homes', ss.participantId]);
      else await db.execute('UPDATE homes_listings SET matched_media_permission=TRUE,matched_video_permission=FALSE WHERE id=$1', [listing.id]);
    }
    const first = await turn('photos', 'gallery-first');
    const duplicate = await turn('photos', 'gallery-first');
    assert.equal(new URL(first.message.mediaUrl!).pathname, new URL(duplicate.message.mediaUrl!).pathname);
    assert.match(first.message.body ?? '', /photo 1 of 4/);
    const acceptedQueue = createOutboxWhatsAppProvider(db, mockWhatsAppProvider, { sourceEventId: 'gallery-first', aggregateId: 'homes:renter', traceId: 'gallery-first', tenantId: 'neo-homes', domain: 'homes', commandContractVersion: 'neo-homes-provider-commands-v1' });
    const acceptedReference = await acceptedQueue.sendMessage({ toPhoneNumber: phone, ...first.message, channelAddress: { businessAccountId: 'waba', phoneNumberId: 'homes', routeId: 'homes-primary' } } as WhatsAppOutboundMessage);
    const acceptedCommand = await getOutboxCommand<WhatsAppSendCommandPayload>(db, acceptedReference.providerMessageId.slice('outbox:'.length));
    assert.ok(acceptedCommand);
    let acceptedSends = 0;
    const acceptedDelivery = await deliverWhatsAppOutboxCommand(db, acceptedCommand!, { ...mockWhatsAppProvider, sendMessage() { acceptedSends++; return { providerMessageId: 'wamid.accepted-photo', rawPayload: { accepted: true } }; } }, 'native-secret');
    assert.equal(acceptedSends, 1);
    assert.equal(acceptedDelivery.providerReference, 'wamid.accepted-photo');
    assert.equal((await db.queryOne<{ status: string }>('SELECT status FROM homes_media_dispatches WHERE source_event_id=$1', ['gallery-first']))?.status, 'accepted');
    const second = await turn('more photos');
    const third = await turn('more photos');
    const fourth = await turn('more photos');
    assert.equal(second.message.messageType, 'image');
    assert.equal(third.message.messageType, 'image');
    assert.equal(fourth.message.messageType, 'image');
    assert.notEqual(first.message.mediaUrl, second.message.mediaUrl);
    assert.notEqual(second.message.mediaUrl, third.message.mediaUrl);
    assert.notEqual(third.message.mediaUrl, fourth.message.mediaUrl);
    const delayedQueue = createOutboxWhatsAppProvider(db, mockWhatsAppProvider, { sourceEventId: `native-turn-${sequence - 2}`, aggregateId: 'homes:renter', traceId: 'delayed-photo', tenantId: 'neo-homes', domain: 'homes', commandContractVersion: 'neo-homes-provider-commands-v1' });
    const delayedReference = await delayedQueue.sendMessage({ toPhoneNumber: phone, ...second.message, channelAddress: { businessAccountId: 'waba', phoneNumberId: 'homes', routeId: 'homes-primary' } } as WhatsAppOutboundMessage);
    const delayedCommand = await getOutboxCommand<WhatsAppSendCommandPayload>(db, delayedReference.providerMessageId.slice('outbox:'.length));
    assert.ok(delayedCommand);
    const originalClock = Date.now;
    let refreshedUrl: string | undefined;
    try {
      Date.now = () => originalClock() + 6 * 60_000;
      const delayedDelivery = await deliverWhatsAppOutboxCommand(db, delayedCommand!, { ...mockWhatsAppProvider, sendMessage(message) { refreshedUrl = message.mediaUrl; return { providerMessageId: 'wamid.delayed-photo', rawPayload: { accepted: true } }; } }, 'native-secret');
      assert.equal(delayedDelivery.providerReference, 'wamid.delayed-photo');
    } finally { Date.now = originalClock; }
    assert.ok(refreshedUrl && refreshedUrl !== second.message.mediaUrl);
    assert.equal((await db.query('SELECT * FROM homes_media_images WHERE media_id=$1', [addedWebp.media.id])).length, 1);
    for (const item of [first, second, third, fourth]) assert.equal((await homesPhotoResponse(db, env, new URL(item.message.mediaUrl!), storage)).status, 200);
    assert.equal((await turn('more photos')).outcome, 'homes_gallery_complete');
    const room = await turn('show the kitchen');
    assert.equal(room.message.messageType, 'image');
    assert.match(room.message.body ?? '', /kitchen/);
    assert.equal((await turn('show kitchen photo')).outcome, 'homes_gallery_complete');
    const resendPhoto = await turn('resend missing item');
    assert.equal(new URL(resendPhoto.message.mediaUrl!).pathname, new URL(room.message.mediaUrl!).pathname);
    assert.equal((await turn('less media')).outcome, 'homes_media_preference');
    const lightPreview = await turn(`homes:detail:${match.id}`);
    assert.equal(lightPreview.message.messageType, 'interactive');
    assert.match(lightPreview.message.body ?? '', /Less media is on/);
    assert.equal((await turn('resend photo 1')).message.messageType, 'image');
    assert.equal((await turn('watch tour')).outcome, 'homes_video_disabled');
    assert.equal(await homesNativeMediaAllowed(db, previewUrl, 'native-secret', phone, 'homes-primary') !== undefined, true);
    await turn('normal media');
    const videoPermission = await supplierTurn('share listing videos with matched renters');
    assert.match(videoPermission.message.body ?? '', /walkthrough videos, including audio/);
    const videoToken = permissionToken(videoPermission);
    const wrongSupplier = await turn(videoToken);
    assert.match(wrongSupplier.message.body ?? '', /not yours|No published listing/);
    assert.equal((await db.queryOne<{ matched_video_permission: boolean }>('SELECT matched_video_permission FROM homes_listings WHERE id=$1', [listing.id]))?.matched_video_permission, false);
    assert.equal((await turn('watch tour')).message.messageType, 'interactive');
    await supplierTurn(videoToken);
    assert.equal((await db.queryOne<{ matched_video_permission: boolean }>('SELECT matched_video_permission FROM homes_listings WHERE id=$1', [listing.id]))?.matched_video_permission, true);
    const chapterOne = await turn('watch tour');
    assert.equal(chapterOne.message.messageType, 'video');
    assert.ok((chapterOne.message.body ?? '').length < 400, 'production video caption stays concise');
    const videoGrantUrl=new URL(chapterOne.message.mediaUrl!);
    await db.execute('UPDATE homes_listings SET matched_video_permission=FALSE WHERE id=$1',[listing.id]);
    assert.equal((await homesPhotoResponse(db,env,videoGrantUrl,storage)).status,404);
    assert.equal(await homesNativeMediaAllowed(db,videoGrantUrl,'native-secret',phone,'homes-primary'),undefined);
    assert.equal((await homesPhotoResponse(db,env,previewUrl,storage)).status,200,'video revocation preserves photo-only permission');
    await db.execute('UPDATE homes_listings SET matched_video_permission=TRUE WHERE id=$1',[listing.id]);
    assert.match(chapterOne.message.body ?? '', /video 1 of 2.*part 1 of 2.*original video is 60.2 seconds/s);
    assert.equal(chapterOne.message.interactive?.type, 'button');
    const replayId = chapterOne.message.interactive!.type === 'button' ? chapterOne.message.interactive!.buttons[1]!.id : '';
    assert.equal(replayId, `homes:media:replay:${match.id}:${videoChapterId(chapterOne.message.mediaUrl!)}`);
    assert.equal(videoChapterId((await turn(replayId)).message.mediaUrl!), videoChapterId(chapterOne.message.mediaUrl!));
    const forwarded = await supplierTurn(replayId);
    assert.equal(forwarded.message.messageType, 'interactive');
    assert.equal((await turn(`homes:media:replay:${match.id}:00000000-0000-4000-8000-000000000000:0`)).message.messageType, 'interactive');
    assert.doesNotMatch(chapterOne.message.body ?? '', /https?:\/\//);
    assert.equal((await homesPhotoResponse(db, env, new URL(chapterOne.message.mediaUrl!), storage)).status, 200);
    const repeatedFirst = await turn('resend chapter 1');
    assert.equal(videoChapterId(repeatedFirst.message.mediaUrl!), videoChapterId(chapterOne.message.mediaUrl!));
    const chapterTwo = await turn('next chapter');
    const chapterTwoEventId = `native-turn-${sequence}`;
    assert.equal(chapterTwo.message.messageType, 'video');
    assert.equal(chapterTwo.message.interactive?.type, 'button');
    assert.match(chapterTwo.message.body ?? '', /part 2 of 2/);
    assert.match(chapterTwo.message.body ?? '', /0\.[1-9]\d* seconds; the original video is 60\.2 seconds/);
    assert.notEqual(videoChapterId(chapterTwo.message.mediaUrl!), videoChapterId(chapterOne.message.mediaUrl!));
    assert.equal(videoChapterId((await turn('resend chapter 2')).message.mediaUrl!), videoChapterId(chapterTwo.message.mediaUrl!));
    const nextClip = await turn('next chapter');
    assert.equal(nextClip.message.messageType, 'video');
    assert.match(nextClip.message.body ?? '', /video 2 of 2.*part 1 of 1/);
    assert.equal((await turn('next chapter')).outcome, 'homes_tour_complete');
    const secondChapter = await db.queryOne<{ duration_seconds: number; total_duration_seconds: number }>('SELECT duration_seconds,total_duration_seconds FROM homes_media_chapters WHERE media_id=$1 AND chapter_index=1', [addedVideo.media.id]);
    assert.ok(Number(secondChapter?.duration_seconds) > 0 && Number(secondChapter?.duration_seconds) < 1);
    assert.ok(Number(secondChapter?.total_duration_seconds) > 60 && Number(secondChapter?.total_duration_seconds) < 61);
    const sanitizedKey = (await db.queryOne<{ storage_key: string }>('SELECT storage_key FROM homes_media_chapters WHERE media_id=$1', [addedSecondVideo.media.id]))!.storage_key;
    const sanitized = blobs.get(sanitizedKey)!;
    assert.ok(sanitized.length <= 16_000_000, 'large short walkthroughs are compressed for native delivery');
    assert.notDeepEqual(sanitized, secondVideo);
    assert.equal(sanitized.includes(Buffer.from('PRIVATE_CONTACT_MARKER')), false);
    assert.equal(sanitized.includes(Buffer.from('+09.1000+007.1000/')), false);
    const sanitizedPath = join(directory, 'sanitized.mp4');
    await writeFile(sanitizedPath, sanitized);
    const tags = (await run('ffprobe', ['-v', 'error', '-show_entries', 'format_tags:stream_tags:chapter_tags', '-of', 'json', sanitizedPath], { timeout: 10_000, maxBuffer: 64_000 })).stdout;
    assert.doesNotMatch(tags, /PRIVATE_CONTACT_MARKER|\+09\.1000\+007\.1000/);
    assert.equal(videoChapterId((await turn('resend chapter 1')).message.mediaUrl!), videoChapterId(chapterOne.message.mediaUrl!));
    assert.equal((await db.query('SELECT * FROM homes_media_chapters WHERE media_id=$1', [addedVideo.media.id])).length, 2);
    // Storage that does not answer says nothing about the files: none is retired, and staff are not asked for a new one.
    const prepared = async () => await db.queryOne(`SELECT (SELECT COUNT(*) FROM homes_media_images) AS images,(SELECT COUNT(*) FROM homes_media_chapters) AS chapters,
      (SELECT COUNT(*) FROM homes_media_cleanup) AS cleanup,(SELECT COUNT(*) FROM homes_operations_tasks) AS staff_tasks`);
    const source = async (id: string) => (await db.queryOne<Parameters<typeof preparedPhoto>[2]>('SELECT id,tenant_id,storage_key,content_type,byte_size,content_sha256 FROM homes_listing_media WHERE id=$1', [id]))!;
    const beforeSilence = await prepared(), filesBeforeSilence = [...blobs.keys()], workingGet = storage.get;
    const [webpRow, videoRow] = [await source(addedWebp.media.id), await source(addedVideo.media.id)];
    try {
      storage.get = async key => { if (key === webpRow.storage_key || key === videoRow.storage_key) return await workingGet(key); throw new UploadStorageTimeoutError(); };
      await assert.rejects(preparedPhoto(db, storage, webpRow), UploadStorageTimeoutError);
      await assert.rejects(preparedChapters(db, storage, videoRow), UploadStorageTimeoutError);
      await assert.rejects(preparedChapters(db, storage, videoRow, 0), UploadStorageTimeoutError);
      storage.get = async () => { throw new UploadStorageTimeoutError(); };
      for (const [body, outcome] of [[`homes:detail:${match.id}`, 'homes_property_photo_later'], ['resend photo 1', 'homes_gallery_later'], ['resend chapter 1', 'homes_tour_later']] as const) {
        const answer = await turn(body);
        assert.equal(answer.outcome, outcome);
        assert.match(answer.message.body ?? '', /can't be loaded right now\. Please try again in a few minutes\./);
      }
    } finally { storage.get = workingGet; }
    assert.deepEqual(await prepared(), beforeSilence);
    assert.deepEqual([...blobs.keys()], filesBeforeSilence);
    assert.equal(videoChapterId((await turn('resend chapter 1')).message.mediaUrl!), videoChapterId(chapterOne.message.mediaUrl!), 'the same file works again');
    const missing = await db.queryOne<{ storage_key: string }>('SELECT storage_key FROM homes_media_chapters WHERE media_id=$1 AND chapter_index=1', [addedVideo.media.id]);
    await db.execute('DELETE FROM homes_media_chapters WHERE media_id=$1 AND chapter_index=1', [addedVideo.media.id]);
    blobs.delete(missing!.storage_key);
    const recovered = await turn('resend chapter 2');
    assert.equal(recovered.message.messageType, 'video');
    assert.equal((await db.query('SELECT * FROM homes_media_chapters WHERE media_id=$1', [addedVideo.media.id])).length, 2);
    assert.equal((await homesPhotoResponse(db, env, new URL(recovered.message.mediaUrl!), storage)).status, 200);
    const secondManifest = await db.queryOne<{ storage_key: string }>('SELECT storage_key FROM homes_media_chapters WHERE media_id=$1', [addedSecondVideo.media.id]);
    await db.execute('DELETE FROM homes_media_chapters WHERE media_id=$1', [addedSecondVideo.media.id]);
    blobs.delete(secondManifest!.storage_key);
    const mdat = secondVideo.indexOf(Buffer.from('mdat'));
    assert.ok(mdat > 0);
    const brokenVideo = Buffer.from(secondVideo);
    brokenVideo.fill(0, mdat + 4);
    const secondSource = (await db.queryOne<{ id: string; tenant_id: string; storage_key: string; content_type: string; byte_size: number; content_sha256: string }>('SELECT id,tenant_id,storage_key,content_type,byte_size,content_sha256 FROM homes_listing_media WHERE id=$1', [addedSecondVideo.media.id]))!;
    assert.equal(Number(secondSource.byte_size), HOMES_MAX_VIDEO_BYTES);
    const oversized = Buffer.concat([secondVideo, Buffer.from([0])]);
    await assert.rejects(() => preparedChapters(db, { ...storage, get: async key => key === 'oversized-fixture' ? oversized : storage.get(key) }, { ...secondSource, storage_key: 'oversized-fixture', byte_size: oversized.length, content_sha256: createHash('sha256').update(oversized).digest('hex') }, 0), /Video bytes changed/);
    const brokenSource = { ...secondSource, storage_key: 'damaged-fixture', byte_size: brokenVideo.length, content_sha256: createHash('sha256').update(brokenVideo).digest('hex') };
    await assert.rejects(() => preparedChapters(db, { ...storage, get: async key => key === 'damaged-fixture' ? brokenVideo : storage.get(key) }, brokenSource, 0));
    const hostile = Buffer.from('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nhttp://127.0.0.1:9/private\n');
    await assert.rejects(() => preparedChapters(db, { ...storage, get: async key => key === 'hostile-fixture' ? hostile : storage.get(key) }, { ...brokenSource, storage_key: 'hostile-fixture', byte_size: hostile.length, content_sha256: createHash('sha256').update(hostile).digest('hex') }, 0));
    assert.equal((await db.query('SELECT * FROM homes_media_chapters WHERE media_id=$1', [addedSecondVideo.media.id])).length, 0);
    assert.equal((await preparedChapters(db, storage, secondSource, 0)).length, 1);
    const queued = createOutboxWhatsAppProvider(db, mockWhatsAppProvider, { sourceEventId: chapterTwoEventId, aggregateId: 'homes:renter', traceId: chapterTwoEventId, tenantId: 'neo-homes', domain: 'homes', commandContractVersion: 'neo-homes-provider-commands-v1' });
    const response = await queued.sendMessage({ toPhoneNumber: phone, ...chapterTwo.message, channelAddress: { businessAccountId: 'waba', phoneNumberId: 'homes', routeId: 'homes-primary' } } as WhatsAppOutboundMessage);
    const command = await getOutboxCommand<WhatsAppSendCommandPayload>(db, response.providerMessageId.slice('outbox:'.length));
    assert.ok(command);
    await turn('stop videos');
    let sent = 0;
    const guarded = await deliverWhatsAppOutboxCommand(db, command!, { ...mockWhatsAppProvider, sendMessage() { sent++; return { providerMessageId: 'sent', rawPayload: {} }; } }, 'native-secret');
    assert.equal(sent, 0);
    assert.match(guarded.providerReference, /^superseded:/);
    assert.equal((await db.queryOne<{ status: string }>('SELECT status FROM homes_media_dispatches WHERE source_event_id=$1', [chapterTwoEventId]))?.status, 'failed');
    assert.equal((await homesPhotoResponse(db, env, new URL(chapterTwo.message.mediaUrl!), storage)).status, 404);
    await turn('text only');
    assert.equal((await homesPhotoResponse(db, env, previewUrl, storage)).status, 404);
    const textPreview = await turn(`homes:detail:${match.id}`);
    assert.equal(textPreview.message.messageType, 'interactive');
    await turn('normal media');
    const resendChapter = await turn('resend missing item');
    assert.equal(resendChapter.message.messageType, 'video');
    const staff = await createUser(db, { phoneNumber: '+2348000000999', name: 'Test staff', roles: ['ops_admin'] });
    await db.execute("INSERT INTO homes_operations_tasks (id,tenant_id,participant_id,match_id,kind,status,owner_user_id,context_json,question,reply,version,source_event_id,created_at,updated_at) VALUES ($1,$2,$3,$4,'support','claimed',$5,'{}','Media help','',1,$6,$7,$7)", ['00000000-0000-4000-8000-000000000087', 'neo-homes', ss.participantId, match.id, staff.id, 'staff-media', now]);
    assert.equal((await homesPhotoResponse(db, env, previewUrl, storage)).status, 404);
    await db.execute("UPDATE homes_operations_tasks SET status='resolved' WHERE source_event_id='staff-media'");
    await db.execute('UPDATE homes_listings SET matched_media_permission=FALSE,matched_video_permission=FALSE WHERE id=$1', [listing.id]);
    assert.equal((await homesPhotoResponse(db, env, previewUrl, storage)).status, 404);
    await db.execute('UPDATE homes_listings SET matched_media_permission=TRUE,matched_video_permission=TRUE WHERE id=$1', [listing.id]);
    const derived = await db.query<{ storage_key: string }>('SELECT storage_key FROM homes_media_images UNION ALL SELECT storage_key FROM homes_media_chapters');
    assert.ok(derived.length >= 3);
    const deletion = await stageHomesSearchAction(db, { ...ss, action: 'delete_search', expectedVersion: search.version, sourceEventId: 'native-delete-search-review', traceId: 'native-delete-search-review', expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(), now });
    await confirmHomesSearchAction(db, { ...ss, action: 'delete_search', token: deletion.token, confirmationEventId: 'native-delete-search', traceId: 'native-delete-search', now });
    assert.equal((await db.query('SELECT * FROM homes_media_dispatches WHERE participant_id=$1', [ss.participantId])).length, 0);
    await deleteHomesParticipantData(db, { tenantId: 'neo-homes', participantId: ss.participantId, actorId: phone, sourceEventId: 'native-delete', traceId: 'native-delete', authority: await homesErasureAuthority(db, 'neo-homes', ss.participantId) });
    assert.equal((await db.query('SELECT * FROM homes_media_dispatches WHERE participant_id=$1', [ss.participantId])).length, 0);
    assert.equal((await db.query('SELECT * FROM homes_media_preference WHERE participant_id=$1', [ss.participantId])).length, 0);
    assert.equal((await homesPhotoResponse(db, env, previewUrl, storage)).status, 404);
    const retainedVideoPermission = await db.queryOne<{ status: string; actor_id: string }>("SELECT status,actor_id FROM platform_pending_confirmations WHERE subject_id=$1 AND action_type='permit_matched_videos' AND status='completed'", [listing.id]);
    assert.equal(retainedVideoPermission?.actor_id, supplierPhone, 'renter deletion preserves supplier consent');
    await supplierTurn('share listing videos with matched renters');
    const beforeSupplierDeletion = await db.query<{ status: string }>("SELECT status FROM platform_pending_confirmations WHERE subject_id=$1 AND action_type='permit_matched_videos'", [listing.id]);
    assert.ok(beforeSupplierDeletion.some(row => row.status === 'awaiting_confirmation'));
    assert.ok(beforeSupplierDeletion.some(row => row.status === 'completed'));
    const staleWebp = await db.queryOne<{ storage_key: string }>('SELECT storage_key FROM homes_media_images WHERE media_id=$1', [addedWebp.media.id]);
    await db.execute('DELETE FROM homes_media_images WHERE media_id=$1', [addedWebp.media.id]);
    blobs.delete(staleWebp!.storage_key);
    const enteredPut = deferred(), releasePut = deferred();
    let pendingKey = '';
    let failureKey = '', removalFailed = false, blockRemoval = true;
    const slowStorage = { ...storage, async put(key: string, file: { data: Buffer }) { if (key.includes(addedWebp.media.id)) { pendingKey = key; enteredPut.resolve(); await releasePut.promise; } return storage.put(key, file); }, async remove(key: string) { if (blockRemoval && key === failureKey) { removalFailed = true; throw new Error('Transient storage failure'); } return storage.remove(key); } };
    const webpSource = (await db.queryOne<{ id: string; tenant_id: string; storage_key: string; content_type: string; byte_size: number; content_sha256: string }>('SELECT id,tenant_id,storage_key,content_type,byte_size,content_sha256 FROM homes_listing_media WHERE id=$1', [addedWebp.media.id]))!;
    const pendingPreparation = preparedPhoto(db, slowStorage, webpSource);
    await enteredPut.promise;
    assert.ok(await db.queryOne('SELECT storage_key FROM homes_media_cleanup WHERE storage_key=$1', [pendingKey]));
    await deleteHomesParticipantData(db, { tenantId: 'neo-homes', participantId: ls.ownerParticipantId, actorId: supplierPhone, sourceEventId: 'native-delete-supplier', traceId: 'native-delete-supplier', authority: await homesErasureAuthority(db, 'neo-homes', ls.ownerParticipantId) });
    const erasedPermissions = await db.query<{ status: string; canonical_payload_json: string; displayed_summary: string; actor_id: string; session_id: string; result_json: string | null }>("SELECT status,canonical_payload_json,displayed_summary,actor_id,session_id,result_json FROM platform_pending_confirmations WHERE subject_id=$1 AND action_type IN ('permit_matched_media','permit_matched_videos')", [listing.id]);
    assert.ok(erasedPermissions.length >= 3);
    for (const permission of erasedPermissions) {
      assert.equal(permission.status, 'invalidated');
      assert.equal(permission.canonical_payload_json, '{}');
      assert.equal(permission.result_json, null);
      assert.equal(permission.displayed_summary, 'Homes personal data deleted');
      assert.match(permission.actor_id, /^deleted:/);
      assert.match(permission.session_id, /^deleted:/);
      assert.doesNotMatch(JSON.stringify(permission), new RegExp(supplierPhone.replace('+', '\\+')));
    }
    const cleanupKeys = await db.query<{ storage_key: string }>('SELECT storage_key FROM homes_media_cleanup WHERE storage_key<>$1', [pendingKey]);
    failureKey = cleanupKeys[0]!.storage_key;
    const racingCleanup = drainHomesMediaCleanup(db, slowStorage, 20, 0);
    let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
    try { await Promise.race([racingCleanup, new Promise<never>((_, reject) => { cleanupTimer = setTimeout(() => reject(new Error('Cleanup blocked on an active write')), 5_000); })]); }
    finally { if (cleanupTimer) clearTimeout(cleanupTimer); }
    assert.ok(await db.queryOne('SELECT storage_key FROM homes_media_cleanup WHERE storage_key=$1', [pendingKey]));
    releasePut.resolve();
    await assert.rejects(pendingPreparation, /revoked/);
    assert.equal(removalFailed, true);
    assert.ok((await db.query('SELECT * FROM homes_media_cleanup')).length > 0);
    blockRemoval = false;
    await drainHomesMediaCleanup(db, storage, 20, 0);
    assert.equal(blobs.has(pendingKey), false);
    assert.equal((await db.query('SELECT * FROM homes_media_images')).length, 0);
    assert.equal((await db.query('SELECT * FROM homes_media_chapters')).length, 0);
    assert.equal((await db.query('SELECT * FROM homes_media_cleanup')).length, 0);
    for (const item of derived) assert.equal(blobs.has(item.storage_key), false);
    assert.equal(blobs.has(addedVideo.media.storageKey), true);
    const orphanKey = `homes/neo-homes/native/${addedVideo.media.id}/interrupted.mp4`;
    await db.execute('INSERT INTO homes_media_cleanup (storage_key,tenant_id,media_id,created_at) VALUES ($1,$2,$3,$4)', [orphanKey, 'neo-homes', addedVideo.media.id, now]);
    await storage.put(orphanKey, { data: Buffer.from('interrupted') });
    await drainHomesMediaCleanup(db, storage, 20, 0);
    assert.equal(blobs.has(orphanKey), false);
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
