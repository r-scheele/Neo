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
