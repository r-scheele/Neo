import assert from 'node:assert/strict';
import { test } from 'node:test';

import { HOMES_LISTINGS_PATH, listingsPaths } from '../src/features/homes/listings/paths.ts';
import {
  feeCadenceLabel,
  formatAvailability,
  formatMinorUnitsForInput,
  formatNaira,
  formatRent,
  isValidAvailabilityDate,
  listingStatusLabel,
  mediaClassificationLabel,
  mediaStatusLabel,
  missingFieldCountLabel,
  missingFieldSentence,
  parseRentToMinorUnits,
  relativeSavedLabel,
} from '../src/features/homes/listings/format.ts';

test('listing money is read and written in naira minor units', () => {
  assert.equal(parseRentToMinorUnits('150000'), 15000000);
  assert.equal(parseRentToMinorUnits('150,000'), 15000000);
  assert.equal(parseRentToMinorUnits('₦150000.50'), 15000050);
  assert.equal(parseRentToMinorUnits(''), undefined);
  assert.equal(parseRentToMinorUnits('free'), undefined);
  assert.equal(parseRentToMinorUnits('0'), undefined);
  assert.equal(parseRentToMinorUnits('-5'), undefined);
  assert.equal(formatMinorUnitsForInput(15000000), '150000');
  assert.equal(formatNaira(15000000), '₦150,000');
  assert.equal(formatNaira(undefined), '—');
  assert.equal(formatRent(15000000, 'monthly'), '₦150,000 a month');
  assert.equal(formatRent(15000000, 'annual'), '₦150,000 a year');
  assert.equal(formatRent(undefined, 'monthly'), 'Rent not set');
});

test('listing statuses and media read as plain words', () => {
  assert.equal(listingStatusLabel('draft'), 'Draft');
  assert.equal(listingStatusLabel('review'), 'In review');
  assert.equal(listingStatusLabel('published'), 'Published');
  assert.equal(listingStatusLabel('withdrawn'), 'Withdrawn');
  assert.equal(listingStatusLabel('rejected'), 'Rejected');
  assert.equal(listingStatusLabel('expired'), 'Expired');
  assert.equal(mediaClassificationLabel('walkthrough'), 'Walkthrough');
  assert.equal(mediaClassificationLabel('surroundings'), 'Surroundings');
  assert.equal(mediaStatusLabel('private_draft'), 'Private draft');
  assert.equal(mediaStatusLabel('approved'), 'Published');
  assert.equal(feeCadenceLabel('one_time'), 'One-off');
  assert.equal(feeCadenceLabel('unknown'), 'Not stated');
});

test('availability dates must be real days in year-month-day order', () => {
  assert.equal(isValidAvailabilityDate('2026-11-01'), true);
  assert.equal(isValidAvailabilityDate('2026-13-01'), false);
  assert.equal(isValidAvailabilityDate('01/11/2026'), false);
  assert.equal(isValidAvailabilityDate(''), false);
  assert.equal(formatAvailability('2026-11-01'), '1 Nov 2026');
  assert.equal(formatAvailability(undefined), 'Availability not set');
});

test('missing fields become a sentence the lister can act on', () => {
  assert.equal(missingFieldCountLabel(0), 'Ready to review');
  assert.equal(missingFieldCountLabel(1), '1 detail left');
  assert.equal(missingFieldCountLabel(3), '3 details left');
  assert.match(missingFieldSentence('canonical location'), /exact location stays private/i);
  assert.match(missingFieldSentence('associated fees'), /or confirm there are none/i);
  assert.equal(missingFieldSentence('safe area label'), 'Give the neighbourhood or district to show publicly.');
});

test('a saved listing says when it was last saved', () => {
  assert.equal(relativeSavedLabel(new Date().toISOString()), 'Saved just now');
  assert.equal(relativeSavedLabel(new Date(Date.now() - 5 * 60_000).toISOString()), 'Saved 5 min ago');
  assert.equal(relativeSavedLabel(new Date(Date.now() - 3 * 3_600_000).toISOString()), 'Saved 3 h ago');
  assert.equal(relativeSavedLabel('not-a-date'), 'Saved');
});

test('the mobile client calls the listing service on the paths the backend owns', () => {
  assert.equal(HOMES_LISTINGS_PATH, '/api/homes/listings');
  assert.equal(listingsPaths.root(), '/api/homes/listings');
  assert.equal(listingsPaths.draft(), '/api/homes/listings/draft');
  assert.equal(listingsPaths.draftById('abc'), '/api/homes/listings/draft/abc');
  assert.equal(listingsPaths.role('abc'), '/api/homes/listings/draft/abc/role');
  assert.equal(listingsPaths.details('abc'), '/api/homes/listings/draft/abc/details');
  assert.equal(listingsPaths.fees('abc'), '/api/homes/listings/draft/abc/fees');
  assert.equal(listingsPaths.fee('abc', 'fee1'), '/api/homes/listings/draft/abc/fees/fee1');
  assert.equal(listingsPaths.confirmNoFees('abc'), '/api/homes/listings/draft/abc/fees/confirm-none');
  assert.equal(listingsPaths.location('abc'), '/api/homes/listings/draft/abc/location');
  assert.equal(listingsPaths.media('abc'), '/api/homes/listings/draft/abc/media');
  assert.equal(listingsPaths.mediaItem('abc', 'm1'), '/api/homes/listings/draft/abc/media/m1');
  assert.equal(listingsPaths.review('abc'), '/api/homes/listings/abc/review');
  assert.equal(listingsPaths.publish('abc'), '/api/homes/listings/abc/publish');
  assert.equal(listingsPaths.cancelPublish('abc'), '/api/homes/listings/abc/publish/cancel');
  assert.equal(listingsPaths.withdraw('abc'), '/api/homes/listings/abc/withdraw');
  // The lane owns one prefix only.
  for (const path of Object.values(listingsPaths).map((make) => make('abc', 'fee1'))) {
    assert.equal(path.startsWith('/api/homes/listings'), true);
  }
});


test('money retains kobo and refuses amounts outside safe integer bounds', () => {
  assert.equal(formatNaira(15000050), '₦150,000.5');
  assert.equal(formatMinorUnitsForInput(15000050), '150000.5');
  assert.equal(parseRentToMinorUnits(formatMinorUnitsForInput(15000050)), 15000050);
  assert.equal(parseRentToMinorUnits('9007199254740992'), undefined);
});

test('availability rejects calendar rollovers', () => {
  assert.equal(isValidAvailabilityDate('2026-02-30'), false);
  assert.equal(isValidAvailabilityDate('2026-04-31'), false);
  assert.equal(isValidAvailabilityDate('2028-02-29'), true);
  assert.equal(isValidAvailabilityDate('2026-02-29'), false);
});

import { listingMediaError } from '../src/features/homes/listings/media-policy.ts';

test('media permits canonical photos and videos at their separate size limits', () => {
  assert.equal(listingMediaError('image/jpeg', 5_000_000), undefined);
  assert.match(listingMediaError('image/jpeg', 5_000_001), /5 MB/);
  assert.equal(listingMediaError('video/mp4', 20_000_000), undefined);
  assert.equal(listingMediaError('video/quicktime', 100), undefined);
  assert.equal(listingMediaError('video/webm', 100), undefined);
  assert.match(listingMediaError('video/mp4', 20_000_001), /20 MB/);
  assert.match(listingMediaError('text/plain', 100), /Choose/);
  assert.match(listingMediaError('image/png', 0), /empty/);
});


import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import * as mediaPolicy from '../src/features/homes/listings/media-policy.ts';
import { listingsPaths as testPaths } from '../src/features/homes/listings/paths.ts';

function loadNativeModule(path, dependencies) {
  const source = readFileSync(new URL(path, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
  const exports = {};
  runInNewContext(outputText, { exports, require(id) { assert(id in dependencies, id); return dependencies[id]; } });
  return exports;
}

function pickerFor({ granted = true, canceled = false, size = 100, type = 'image/jpeg', failure = false } = {}) {
  let reads = 0;
  let launches = 0;
  const picker = loadNativeModule('../src/features/homes/listings/media-picker.native.ts', {
    'react-native': { Platform: { OS: 'ios' } },
    './media-policy': mediaPolicy,
    'expo-image-picker': {
      UIImagePickerPreferredAssetRepresentationMode: { Compatible: 'compatible' },
      async requestMediaLibraryPermissionsAsync() { return { granted }; },
      async launchImageLibraryAsync(options) {
        launches += 1;
        assert.deepEqual(Array.from(options.mediaTypes), ['images', 'videos']);
        if (failure) throw new Error('native picker error');
        return { canceled, assets: [{uri: 'file:///picked-media', fileName: 'original.heic', mimeType: type, type: type.startsWith('video/') ? 'video' : 'image'}] };
      },
    },
    'expo-file-system': { File: class {
      size = size;
      type = type;
      async base64() { reads += 1; return 'aGVsbG8='; }
    } },
  });
  return { pick: picker.pickListingMedia, counts: () => ({reads, launches}) };
}

test('native picker handles permission denial, cancellation and native failures', async () => {
  const denied = pickerFor({granted: false});
  assert.match((await denied.pick()).reason, /Settings/);
  assert.equal(denied.counts().launches, 0);
  const canceled = pickerFor({canceled: true});
  assert.match((await canceled.pick()).reason, /No photo or video/);
  assert.equal(canceled.counts().reads, 0);
  assert.equal((await pickerFor({failure: true}).pick()).ok, false);
});

test('native picker reads bounded photos and videos and keeps the returned encoding extension', async () => {
  const photo = await pickerFor().pick();
  assert.equal(photo.ok, true);
  assert.equal(photo.media.fileName, 'original.jpg');
  assert.equal(photo.media.contentType, 'image/jpeg');
  assert.equal(photo.media.dataBase64, 'aGVsbG8=');
  const video = await pickerFor({type: 'video/quicktime', size: 5_000_001}).pick();
  assert.equal(video.ok, true);
  assert.equal(video.media.fileName, 'original.mov');
  for (const options of [{size: 5_000_001}, {size: 20_000_001, type: 'video/mp4'}, {size: 0}, {type: 'image/heic'}]) {
    const picker = pickerFor(options);
    assert.equal((await picker.pick()).ok, false);
    assert.equal(picker.counts().reads, 0);
  }
});

test('validation and server failures have correction guidance rather than raw codes or photo errors', () => {
  class LocalApiError extends Error { constructor(status, code) { super(code); this.status = status; this.code = code; } }
  const api = loadNativeModule('../src/features/homes/listings/api.ts', {
    '@/lib/local-api': { LocalApiError }, './paths': {listingsPaths: testPaths},
  });
  const validation = api.listingsErrorMessage(new LocalApiError(400, 'invalid_request'), 'fallback');
  assert.match(validation, /Check the answers/);
  assert.equal(validation.includes('photo'), false);
  assert.match(api.listingsErrorMessage(new LocalApiError(500, 'server_error'), 'fallback'), /Refresh/);
});
