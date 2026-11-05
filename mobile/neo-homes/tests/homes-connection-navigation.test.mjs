import assert from 'node:assert/strict';
import { test } from 'node:test';

import { connectionDetailPath } from '../src/features/homes/connections/paths.ts';

test('an introduced seeker opens the existing seeker status, not the lister consent endpoint', () => {
  assert.equal(connectionDetailPath({ viewerParty: 'seeker', matchId: 'matched-home', interestId: 'sent-interest' }),
    '/homes/connections/interest/matched-home');
});

test('the lister of the same introduction opens their existing request', () => {
  assert.equal(connectionDetailPath({ viewerParty: 'lister', matchId: 'matched-home', interestId: 'sent-interest' }),
    '/homes/connections/request/sent-interest');
});
