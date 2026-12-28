import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const typeExports = {};
const moneyExports = {};
const compile = path => ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
new Function('exports', compile('../src/features/homes/listings/format.ts'))(moneyExports);
new Function('exports', 'require', compile('../src/features/homes/connections/types.ts'))(typeExports, name => {
  assert.equal(name, '../listings/format'); return moneyExports;
});
import {
  consentConfirmBody,
  confirmConsentPath,
  interestConfirmBody,
  confirmInterestPath,
  consentDeclineBody,
  declineConsentPath,
  consentReviewBody,
  reviewConsentPath,
  interestReviewBody,
  reviewInterestPath,
  interestWithdrawBody,
  listConnectionsPath,
  listInterestedPeoplePath,
  listInterestRequestsPath,
  newRequestId,
  withdrawInterestPath,
} from '../src/features/homes/connections/paths.ts';
const {
  connectionStatusLabels,
  connectionStatusTone,
  formatAvailability,
  formatRent,
  readInterestConfirmCard,
  readMutualConsentCard,
  isExpiredReview,
} = typeExports;

const listing = {
  matchId: 'match-1',
  listingId: 'listing-1',
  apartmentType: 'Two-bedroom flat',
  areaLabel: 'Gwarinpa, Abuja',
  rentMinorUnits: 350000000,
  rentPeriod: 'annual',
  availabilityDate: '2026-10-01',
  reasons: ['apartment type', 'availability'],
  upfront: { knownMinorUnits: 350000000, complete: true, unknowns: [], lines: [] },
};

test('the client talks to the Homes connection paths', () => {
  assert.equal(listInterestRequestsPath(), '/api/homes/connections/interests');
  assert.equal(listInterestedPeoplePath(), '/api/homes/connections/requests');
  assert.equal(listConnectionsPath(), '/api/homes/connections/connections');
  assert.equal(reviewInterestPath(), '/api/homes/connections/interests/review');
  assert.equal(confirmInterestPath(), '/api/homes/connections/interests/confirm');
  assert.equal(withdrawInterestPath(), '/api/homes/connections/interests/withdraw');
  assert.equal(reviewConsentPath(), '/api/homes/connections/consents/review');
  assert.equal(confirmConsentPath(), '/api/homes/connections/consents/confirm');
  assert.equal(declineConsentPath(), '/api/homes/connections/consents/decline');
});

test('every action carries an idempotency key and the record it acts on', () => {
  assert.deepEqual(interestReviewBody('match-1'), { matchId: 'match-1' });
  assert.deepEqual(interestConfirmBody('token-1', 'request-1'), { token: 'token-1', requestId: 'request-1' });
  assert.deepEqual(interestWithdrawBody('interest-1', 'request-2'), { interestId: 'interest-1', requestId: 'request-2' });
  assert.deepEqual(consentReviewBody('interest-1'), { interestId: 'interest-1' });
  assert.deepEqual(consentConfirmBody('token-2', 'request-3'), { token: 'token-2', requestId: 'request-3' });
  assert.deepEqual(consentDeclineBody('interest-1', 'request-4'), { interestId: 'interest-1', requestId: 'request-4' });
  const first = newRequestId();
  const second = newRequestId();
  assert.ok(first.startsWith('mobile-'));
  assert.notEqual(first, second);
});

test('a status has one wording and one tone', () => {
  assert.equal(connectionStatusLabels.awaiting_confirmation, 'Awaiting your confirmation');
  assert.equal(connectionStatusLabels.awaiting_approval, 'Awaiting approval');
  assert.equal(connectionStatusLabels.introduced, 'Introduced');
  assert.equal(connectionStatusLabels.declined, 'Declined');
  assert.equal(connectionStatusLabels.withdrawn, 'Withdrawn');
  assert.equal(connectionStatusLabels.expired, 'Expired');
  assert.equal(connectionStatusTone('introduced'), 'success');
  assert.equal(connectionStatusTone('awaiting_approval'), 'info');
  assert.equal(connectionStatusTone('awaiting_confirmation'), 'primary');
  assert.equal(connectionStatusTone('withdrawn'), 'promo');
});

test('rent and availability read the way the app writes them', () => {
  assert.equal(formatRent(350000000, 'annual'), '₦3,500,000 a year');
  assert.equal(formatRent(3500000, 'monthly'), '₦35,000 a month');
  assert.equal(formatRent(null, 'annual'), 'Rent not confirmed');
  assert.equal(formatAvailability('2026-10-01'), 'Available from 1 Oct 2026');
  assert.equal(formatAvailability(null), 'Ask before connecting');
});

test('the cards carry the listing and the consent wording', () => {
  const interestCard = {
    id: 'interest-confirm:interest-1',
    type: 'interest_confirm_card',
    title: 'Send your interest',
    version: 1,
    requiresExplicitConfirmation: true,
    data: {
      interestId: 'interest-1',
      matchId: 'match-1',
      listing,
      status: 'awaiting_confirmation',
      reviewExpiresAt: '2026-09-01T10:15:00.000Z',
      consentNote: 'Sending interest shares your contact details only if the person moving out agrees in return.',
    },
    actions: [],
  };
  const interest = readInterestConfirmCard(interestCard);
  assert.equal(interest?.listing.apartmentType, 'Two-bedroom flat');
  assert.match(interest?.consentNote ?? '', /only if the person moving out agrees/);

  const consentCard = {
    id: 'mutual-consent:interest-1',
    type: 'mutual_consent_card',
    title: 'Someone is interested in your listing',
    version: 1,
    data: {
      interestId: 'interest-1',
      matchId: 'match-1',
      listing,
      seeker: { label: 'Searcher 1A2B' },
      status: 'awaiting_approval',
      reviewExpiresAt: null,
      consentNote: 'Both people have to agree before contact details are shared.',
    },
    actions: [],
  };
  const consent = readMutualConsentCard(consentCard);
  assert.equal(consent?.seekerLabel, 'Searcher 1A2B');
  assert.match(consent?.consentNote ?? '', /Both people have to agree/);

  assert.equal(readInterestConfirmCard(consentCard), null);
  assert.equal(readMutualConsentCard(interestCard), null);
  assert.equal(readInterestConfirmCard(null), null);
});


test('request status cards keep the listing visible after send or withdrawal', () => {
  for (const status of ['awaiting_approval', 'withdrawn', 'introduced', 'expired']) {
    const details = readInterestConfirmCard({ type: 'connection_status_card', data: { listing, status }, actions: [] });
    assert.equal(details?.listing.listingId, listing.listingId);
    assert.equal(details?.reviewExpiresAt, null);
  }
});


test('only an expired review offers renewal', () => {
  assert.equal(isExpiredReview(Object.assign(new Error('Expired'), { status: 410 })), true);
  assert.equal(isExpiredReview(Object.assign(new Error('Forbidden'), { status: 403 })), false);
  assert.equal(isExpiredReview(new Error('expired text without an API status')), false);
  assert.equal(isExpiredReview(null), false);
});

const overview = {
  requests: [{ interestId: 'sent', matchId: 'home', listing, status: 'introduced', updatedAt: '2026-08-01' }],
  people: [],
  connections: [{ introductionId: 'met', interestId: 'sent', matchId: 'home', viewerParty: 'seeker', listing, introducedAt: '2026-08-01' }],
};

function overviewClient(apiFetch) {
  const paths = {}, api = {};
  new Function('exports', compile('../src/features/homes/connections/paths.ts'))(paths);
  new Function('exports', 'require', compile('../src/features/homes/connections/api.ts'))(api,
    name => ({ './paths': paths, '@/lib/local-api': { apiFetch } })[name]);
  return api;
}

test('only an unavailable overview route falls back to the three original lists', async () => {
  const calls = [];
  const client = overviewClient(path => {
    const route = path.split('/').at(-1);
    calls.push(route);
    if (route === 'overview') return Response.json({ error: 'homes_route_unavailable' }, { status: 404 });
    const field = { interests: 'requests', requests: 'people', connections: 'connections' }[route];
    return Response.json({ [field]: overview[field] });
  });
  assert.deepEqual(await client.loadConnectionsOverview(), overview);
  assert.deepEqual(calls, ['overview', 'interests', 'requests', 'connections']);
  for (const status of [401, 403, 404, 500]) {
    let count = 0;
    const unavailable = overviewClient(() => {
      count++;
      return Response.json({ error: 'homes_unavailable' }, { status });
    });
    await assert.rejects(unavailable.loadConnectionsOverview(), { status });
    assert.equal(count, 1);
  }
});

function overviewScreen() {
  const state = [], hooks = {};
  let cursor, focus, respond = () => Response.json(overview);
  const modules = {
    react: {
      useState(initial) {
        const index = cursor++;
        if (!(index in state)) state[index] = initial;
        return [state[index], value => { state[index] = typeof value === 'function' ? value(state[index]) : value; }];
      },
      useRef(initial) { return state[cursor++] ??= { current: initial }; },
      useCallback: fn => fn,
    },
    'expo-router': { useFocusEffect: fn => { focus = fn; } },
    './api': overviewClient(() => respond()),
    './types': typeExports,
  };
  new Function('exports', 'require', compile('../src/features/homes/connections/use-connections.ts'))(hooks, name => modules[name]);
  const render = () => { cursor = 0; return hooks.useConnectionsOverview(); };
  render();
  return { render, focus: () => focus(), respondWith: fn => { respond = fn; }, needsSignIn: hooks.needsSignIn };
}

const settle = () => new Promise(resolve => setImmediate(resolve));
const unauthorized = () => Response.json({ error: 'unauthorized' }, { status: 401 });

test('a revoked session clears populated rows when refresh overtakes refocus', async () => {
  const screen = overviewScreen();
  const blur = screen.focus();
  await settle();
  assert.deepEqual(screen.render().overview, overview);
  blur();
  const first = Promise.withResolvers();
  screen.respondWith(() => first.promise);
  screen.focus();
  screen.respondWith(unauthorized);
  await screen.render().refresh();
  first.resolve(unauthorized());
  await settle();
  const result = screen.render();
  assert.equal(result.overview, undefined);
  assert.equal(screen.needsSignIn(result.error), true);
  assert.equal(result.refreshError, null);
  assert.equal(result.refreshing, false);
});

test('failed refresh keeps rows, and older or blurred replies cannot replace current state', async () => {
  const screen = overviewScreen();
  const blur = screen.focus();
  await settle();
  const first = Promise.withResolvers();
  screen.respondWith(() => first.promise);
  const pending = screen.render().refresh();
  screen.respondWith(() => { throw new Error('offline'); });
  await screen.render().refresh();
  first.resolve(unauthorized());
  await pending;
  assert.deepEqual(screen.render().overview, overview);
  assert.equal(screen.render().error, null);
  assert.equal(screen.render().refreshError.message, 'offline');
  screen.respondWith(unauthorized);
  const late = screen.render().refresh();
  blur();
  await late;
  assert.deepEqual(screen.render().overview, overview);
});

test('a sign-in failure on refocus clears rows even if an earlier refresh succeeds later', async () => {
  const screen = overviewScreen();
  const blur = screen.focus();
  await settle();
  assert.deepEqual(screen.render().overview, overview);
  const first = Promise.withResolvers();
  screen.respondWith(() => first.promise);
  const pending = screen.render().refresh();
  blur();
  screen.respondWith(unauthorized);
  screen.focus();
  await settle();
  first.resolve(Response.json(overview));
  await pending;
  assert.equal(screen.render().overview, undefined);
  assert.equal(screen.needsSignIn(screen.render().error), true);
});
