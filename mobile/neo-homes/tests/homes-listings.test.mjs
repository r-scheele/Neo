import { Buffer } from 'node:buffer';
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

// The start, one scan with a byte of picture data, and the end.
const smallJpeg = Uint8Array.from([255, 216, 255, 218, 0, 8, 1, 1, 0, 0, 63, 0, 1, 255, 217]);

function pickerFor({
  granted = true, canceled = false, size = 100, type = 'image/jpeg', failure = false,
  width = 4032, height = 3024, exif = null, resizer = false, broken = null, smallSize = null, smallBytes = smallJpeg, os = 'ios',
} = {}) {
  let reads = 0;
  let launches = 0;
  const files = new Map([['file:///picked-media', { bytes: null, size }]]);
  const resize = { loads: [], saves: [], held: 0 };
  const ref = (extra) => { resize.held += 1; return { ...extra, release() { resize.held -= 1; step('release'); } }; };
  const step = (name) => { if (broken === name) throw new Error(`${name} failed`); };
  class File {
    constructor(uri) { this.uri = uri; }
    get size() { return files.get(this.uri)?.size ?? 0; }
    type = type;
    async bytes() { step('bytes'); return files.get(this.uri).bytes; }
    write(bytes) { step('write'); files.set(this.uri, { bytes, size: smallSize ?? bytes.length }); }
    delete() { files.delete(this.uri); step('delete'); }
    async base64() { reads += 1; const { bytes } = files.get(this.uri); return bytes ? Buffer.from(bytes).toString('base64') : 'aGVsbG8='; }
  }
  const shrink = loadNativeModule('../src/features/homes/listings/shrink-photo.ts', {
    'react-native': { Platform: { OS: os } },
    './media-policy': mediaPolicy,
    'expo-file-system': { File },
    'expo-image': { Image: { async loadAsync(source, options) {
      step('load');
      resize.loads.push({ uri: source.uri, ...options });
      return ref({ loaded: true });
    } } },
    expo: { requireOptionalNativeModule(name) {
      assert.equal(name, 'ExpoImageManipulator');
      return resizer ? { manipulate(source) {
        assert.equal(source.loaded, true, 'the small decoded image is used, not the full-size file');
        return ref({ async renderAsync() {
          step('render');
          return ref({ async saveAsync(options) {
            step('save');
            resize.saves.push(options);
            files.set('file:///small.jpg', { bytes: smallBytes, size: smallSize ?? smallBytes.length });
            return { uri: 'file:///small.jpg' };
          } });
        } });
      } } : null;
    } },
  });
  const picker = loadNativeModule('../src/features/homes/listings/media-picker.native.ts', {
    'react-native': { Platform: { OS: os } },
    './media-policy': mediaPolicy,
    './shrink-photo': shrink,
    'expo-image-picker': {
      UIImagePickerPreferredAssetRepresentationMode: { Compatible: 'compatible' },
      async requestMediaLibraryPermissionsAsync() { return { granted }; },
      async launchImageLibraryAsync(options) {
        launches += 1;
        assert.deepEqual(Array.from(options.mediaTypes), ['images', 'videos']);
        if (failure) throw new Error('native picker error');
        assert.equal(options.quality, 1);
        return { canceled, assets: [{uri: 'file:///picked-media', width, height, exif, fileName: 'original.heic', mimeType: type, type: type.startsWith('video/') ? 'video' : 'image'}] };
      },
    },
    'expo-file-system': { File },
  });
  return { pick: picker.pickListingMedia, counts: () => ({reads, launches}), files, resize };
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

test('a camera photo is sent as a small JPEG, one at a time, and leaves nothing behind', async () => {
  // 12 to 48 megapixels, all over the 5 MB limit that refused them before.
  for (const [width, height, os, compress] of [[4032, 3024, 'ios', 0.6], [3024, 4032, 'android', 0.8], [8064, 6048, 'android', 0.8], [0, 0, 'ios', 0.6]]) {
    const picker = pickerFor({resizer: true, size: 12_000_000, width, height, os});
    const photo = await picker.pick();
    assert.equal(photo.ok, true);
    assert.equal(photo.media.contentType, 'image/jpeg');
    assert.equal(photo.media.fileName, 'original.jpg');
    assert.equal(photo.media.byteSize, smallJpeg.length);
    assert.equal(photo.media.dataBase64, Buffer.from(smallJpeg).toString('base64'));
    assert.deepEqual(picker.resize.loads, [{uri: 'file:///picked-media', maxWidth: 1600, maxHeight: 1600}]);
    assert.deepEqual(picker.resize.saves.map((options) => ({...options})), [{compress}]);
    assert.equal(picker.resize.held, 0);
    assert.deepEqual([...picker.files.keys()], ['file:///picked-media']);
  }
});

test('an iPhone HEIC photo becomes a JPEG at any size', async () => {
  for (const type of ['image/heic', 'image/heif']) {
    const photo = await pickerFor({resizer: true, type, size: 5, width: 800, height: 600}).pick();
    assert.equal(photo.ok, true);
    assert.equal(photo.media.contentType, 'image/jpeg');
    assert.equal(photo.media.fileName, 'original.jpg');
  }
});

test('screenshots, WebP, videos and small photos are sent as they are', async () => {
  for (const options of [{type: 'image/png'}, {type: 'image/webp'}, {type: 'video/mp4'}, {width: 1600, height: 1200}, {width: 900, height: 1600}, {width: 900, height: 1600, exif: {Orientation: 1}}, {width: 900, height: 1600, exif: {Orientation: 0}}]) {
    const picker = pickerFor({resizer: true, ...options});
    const sent = await picker.pick();
    assert.equal(sent.ok, true);
    assert.equal(sent.media.dataBase64, 'aGVsbG8=');
    assert.equal(sent.media.contentType, options.type ?? 'image/jpeg');
    assert.equal(picker.resize.loads.length, 0);
  }
});

test('a small photo that has to be turned is made upright, even when the file grows', async () => {
  for (const Orientation of [2, 3, 4, 5, 6, 7, 8]) {
    const picker = pickerFor({resizer: true, width: 900, height: 1200, size: 5, exif: {Orientation}});
    const {media} = await picker.pick();
    assert.equal(media.dataBase64, Buffer.from(smallJpeg).toString('base64'));
    assert.deepEqual([...picker.files.keys()], ['file:///picked-media']);
  }
  // Without the native module, or when turning fails, the original goes as before.
  for (const options of [{resizer: false}, {resizer: true, broken: 'load'}]) {
    const photo = await pickerFor({...options, width: 900, height: 1200, exif: {Orientation: 6}}).pick();
    assert.equal(photo.media.dataBase64, 'aGVsbG8=');
  }
});

test('the second picture that Android adds to an HDR photo is not sent', async () => {
  const hdr = Uint8Array.from([...smallJpeg, ...smallJpeg]);
  // Also when the phone was full before the second picture was complete.
  for (const smallBytes of [hdr, hdr.slice(0, -3)]) {
    const {media} = await pickerFor({resizer: true, smallBytes}).pick();
    assert.equal(media.dataBase64, Buffer.from(smallJpeg).toString('base64'));
    assert.equal(media.byteSize, smallJpeg.length);
    const dated = await pickerFor({resizer: true, smallBytes, exif: {DateTimeOriginal: '2026:10:06 12:00:00'}}).pick();
    assert.equal(dated.media.byteSize, smallJpeg.length + 74);
  }
});

test('the first picture is found by reading the file, not by looking for its last bytes', () => {
  const {firstPicture} = mediaPolicy;
  const header = [255, 218, 0, 8, 1, 1, 0, 0, 63, 0];
  // Data, a stuffed 255, and a restart marker with and without padding before it.
  const [start, scan, end] = [[255, 216], [...header, 1, 255, 0, 255, 208, 1, 255, 255, 255, 209, 1], [255, 217]];
  const file = (...parts) => Uint8Array.from(parts.flat());
  // An end and a new start inside a comment or an APP part, also between two scans, belong to that part.
  for (const kind of [225, 226, 239, 254]) {
    const part = [255, kind, 0, 6, ...end, ...start];
    for (const whole of [file(start, part, scan, end), file(start, scan, part, scan, end), file(start, [255], part, scan, end)]) {
      assert.equal(firstPicture(whole), whole);
      assert.deepEqual(firstPicture(file([...whole], start, scan, end)), whole);
    }
    assert.equal(firstPicture(file(start, part, scan)), undefined);
    assert.equal(firstPicture(file(start, part).slice(0, 8)), undefined);
  }
  const photo = file(start, scan, end);
  for (let length = 0; length < photo.length; length += 1) assert.equal(firstPicture(photo.slice(0, length)), undefined);
  // A scan without picture data, or with a header that is too short, is not a picture.
  for (const empty of [header, [...header, 255], [...header, 255, 208], [255, 218, 0, 2], [255, 218, 0, 2, 1]]) {
    assert.equal(firstPicture(file(start, empty, end, [5])), undefined);
  }
  // No scan, impossible lengths, stray bytes, another format.
  for (const broken of [file(start, end), file(start, [255, 225, 0, 1], scan, end), file(start, [255, 225, 255, 255], scan, end), file(start, [0], scan, end), file([137, 80, 78, 71])]) {
    assert.equal(firstPicture(broken), undefined);
  }
});

test('an older build, a failed resize or a larger result sends the original as before', async () => {
  const cases = [{resizer: false}, ...['load', 'render', 'save', 'bytes', 'write'].map((broken) => ({broken})), {smallSize: 0},
    {smallBytes: Uint8Array.from([...smallJpeg.slice(0, 7), ...new Uint8Array(100), 255, 217])},
    // No space left: the save, or adding the date, stops half-way without an error.
    {smallBytes: smallJpeg.slice(0, 6)}, {smallBytes: new Uint8Array(0)}, {smallSize: 20}];
  for (const options of cases) {
    const picker = pickerFor({resizer: true, exif: {DateTimeOriginal: '2026:10:06 12:00:00'}, ...options});
    const photo = await picker.pick();
    assert.equal(photo.ok, true, JSON.stringify(options));
    assert.equal(photo.media.dataBase64, 'aGVsbG8=');
    assert.equal(photo.media.byteSize, 100);
    assert.equal(picker.resize.held, 0);
    assert.deepEqual([...picker.files.keys()], ['file:///picked-media']);
  }
  // Without a resize the old limits still answer.
  assert.match((await pickerFor({resizer: true, broken: 'load', size: 5_000_001}).pick()).reason, /5 MB/);
  assert.match((await pickerFor({resizer: false, type: 'image/heic'}).pick()).reason, /JPG, PNG or WebP/);
  // A clean-up that fails does not lose the photo.
  for (const broken of ['delete', 'release']) {
    const photo = await pickerFor({resizer: true, broken}).pick();
    assert.equal(photo.media.byteSize, smallJpeg.length, broken);
  }
});

test('the small photo keeps the date it was taken and not the location', async () => {
  const exif = {DateTimeOriginal: '2026:10:06 12:00:00', GPSLatitude: 6.5244, GPSLongitude: 3.3792, Make: 'Phone'};
  const {media} = await pickerFor({resizer: true, exif}).pick();
  const sent = Buffer.from(media.dataBase64, 'base64');
  assert.equal(media.byteSize, sent.length);
  assert.equal(sent.readUInt16BE(2), 0xffe1);
  const segment = sent.subarray(4, 4 + sent.readUInt16BE(4));
  assert.equal(segment.subarray(2, 8).toString('latin1'), 'Exif\0\0');
  const tiff = segment.subarray(8);
  const directory = tiff.readUInt32BE(tiff.readUInt32BE(4) + 2 + 8);
  assert.equal(tiff.readUInt16BE(directory + 2), 0x9003);
  const at = tiff.readUInt32BE(directory + 2 + 8);
  assert.equal(tiff.subarray(at).toString('latin1'), '2026:10:06 12:00:00\0');
  // The picture itself follows, unchanged.
  assert.deepEqual([...sent.subarray(4 + segment.length)], [...smallJpeg.subarray(2)]);
  for (const taken of [undefined, 20261006, '', '2026-10-06', '2026:10:06 12:00:00\0GPS']) {
    const plain = await pickerFor({resizer: true, exif: {DateTimeOriginal: taken}}).pick();
    assert.equal(plain.media.dataBase64, Buffer.from(smallJpeg).toString('base64'));
  }
  assert.equal(mediaPolicy.withCaptureDate(Uint8Array.from([1, 2, 3]), exif.DateTimeOriginal), undefined);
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
