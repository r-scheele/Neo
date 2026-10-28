import assert from 'node:assert/strict';
import { test } from 'node:test';

// Pure checks for the app's own pass logic. They need no backend, so they run
// anywhere: `node --experimental-strip-types --test tests/homes-access-passes-format.test.mjs`
import {
  formatPassDuration,
  formatPassPrice,
  formatPassRemaining,
  passStatusLabel,
  passStatusStyle,
} from '../src/features/homes/access-passes/format.ts';
import { CHECKOUT_STEPS, checkoutStepStates } from '../src/features/homes/access-passes/checkout-status.ts';

test('the app formats backend values without inventing them', () => {
  assert.equal(formatPassPrice(500000, 'NGN').replace(/\s/g, ' '), '₦5,000');
  assert.equal(formatPassPrice(250050, 'NGN').replace(/\s/g, ' '), '₦2,500.50');
  assert.equal(formatPassPrice(0, 'NGN').replace(/\s/g, ' '), '₦0');
});

test('a duration in hours never turns into minutes', () => {
  assert.equal(formatPassDuration(24), '24 hours');
  assert.equal(formatPassDuration(48), '2 days');
  assert.equal(formatPassDuration(60), '60 hours');
  assert.equal(formatPassDuration(168), '7 days');
  assert.equal(formatPassDuration(180), '180 hours');
  assert.equal(formatPassDuration(720), '30 days');
});

test('the remaining time reads like a person would say it', () => {
  const now = Date.parse('2026-08-03T10:00:00.000Z');
  assert.equal(formatPassRemaining('2026-08-03T11:30:00.000Z', now), '1h 30m left');
  assert.equal(formatPassRemaining('2026-08-03T10:30:00.000Z', now), '30 min left');
  assert.equal(formatPassRemaining('2026-08-04T10:00:00.000Z', now), '1d 0h left');
  assert.equal(formatPassRemaining('2026-08-03T09:59:00.000Z', now), 'Expired');
  assert.equal(formatPassRemaining(undefined, now), '');
});

test('a paid checkout is not an active pass, and a refunded one is not a live one', () => {
  assert.equal(CHECKOUT_STEPS.length, 3);
  assert.deepEqual(checkoutStepStates('awaiting_payment'), ['done', 'current', 'todo']);
  assert.deepEqual(checkoutStepStates('paid'), ['done', 'done', 'current']);
  assert.deepEqual(checkoutStepStates('active'), ['done', 'done', 'done']);
  assert.deepEqual(checkoutStepStates('refunded'), ['done', 'done', 'failed']);
  assert.deepEqual(checkoutStepStates('failed'), ['done', 'failed', 'todo']);
  assert.deepEqual(checkoutStepStates('expired'), ['done', 'failed', 'todo']);
});

test('every status has a label and a style', () => {
  for (const status of ['pending', 'awaiting_payment', 'paid', 'active', 'failed', 'expired', 'refunded']) {
    assert.ok(passStatusLabel(status).length > 0);
    assert.ok(passStatusStyle(status).container.length > 0);
  }
  assert.equal(passStatusLabel('awaiting_payment'), 'Awaiting payment');
  assert.equal(passStatusLabel('active'), 'Active');
  assert.equal(passStatusStyle('active').tone, 'success');
  assert.equal(passStatusStyle('failed').tone, 'danger');
});
