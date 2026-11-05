import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHmac, randomUUID } from 'node:crypto';

// The mobile feature reads the Neo Homes access pass API. This test drives the
// same URLs the app uses, against a running preview backend, and checks the
// rules the app depends on: prices come from records, a payment alone is not
// access, and only the owning participant can read or activate a checkout.
// These checks talk to a running preview backend. Without one they skip
// instead of failing, so the pure checks in
// tests/homes-access-passes-format.test.mjs still run anywhere.
const base = process.env.HOMES_ACCESS_PASSES_API_URL ?? '';
const needsBackend = base ? false : 'Set HOMES_ACCESS_PASSES_API_URL to a running access pass preview backend.';
let token;

async function request(path, { method = 'GET', body, authToken = token } = {}) {
  if (!base) throw new Error('HOMES_ACCESS_PASSES_API_URL is not set.');
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), 'X-Roam-Platform': 'native', ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, data: await response.json() };
}

test('the app reads priced offers, the active pass and the benefit policy from the backend', { skip: needsBackend }, async () => {
  // A fresh disposable identity avoids resetting another preview session.
  const challenge = await request('/api/homes/auth/challenge', { method: 'POST', body: { phone: `+234800${Date.now().toString().slice(-7)}` } });
  assert.equal(challenge.status, 200);
  assert.ok(challenge.data.verificationCodePreview, 'only the local mock verification flow is allowed');
  const verified = await request('/api/homes/auth/verify', { method: 'POST', body: { challengeId: challenge.data.challengeId, code: challenge.data.verificationCodePreview } });
  assert.equal(verified.status, 200);
  token = verified.data.token;
  assert.ok(token);

  const overview = await request('/api/homes/access-passes');
  assert.equal(overview.status, 200);
  assert.ok(overview.data.offers.length >= 1);

  for (const offer of overview.data.offers) {
    assert.ok(offer.id);
    assert.ok(offer.title);
    assert.ok(Number.isInteger(offer.amountMinorUnits) && offer.amountMinorUnits > 0, 'price comes from a record');
    assert.equal(offer.currency, 'NGN');
    assert.ok(offer.benefits.length > 0, 'every offer states the benefits it grants');
    for (const benefit of offer.benefits) {
      assert.ok(benefit.label);
      assert.ok(benefit.detail);
      assert.ok(benefit.effect && Object.keys(benefit.effect).length > 0);
    }
    // A pass describes what it will do, not the viewer's current free tier.
    const instant = offer.benefits.find((benefit) => benefit.code === 'instant_alerts');
    if (instant) assert.equal(instant.effect.alert_delay_minutes, 0);
    const searches = offer.benefits.find((benefit) => benefit.code === 'additional_active_searches');
    if (searches) assert.ok(searches.effect.extra_active_searches > 0);
  }

  assert.ok(overview.data.policy);
  assert.equal(typeof overview.data.policy.standardAlertDelayMinutes, 'number');
  assert.ok(overview.data.capacity.allowed >= 1);
  assert.equal(overview.data.activePass, null, 'no pass is active before a purchase');
  assert.equal(overview.data.openCheckout, null, 'no unfinished checkout before a purchase');
});

test('a checkout stays a real checkout: payment confirms, activation grants, history records', { skip: needsBackend }, async () => {
  const overview = await request('/api/homes/access-passes');
  const offer = overview.data.offers[0];

  const started = await request('/api/homes/access-passes/checkouts', { method: 'POST', body: { offerId: offer.id } });
  assert.equal(started.status, 201);
  const checkout = started.data.checkout;
  assert.equal(checkout.status, 'awaiting_payment');
  assert.equal(checkout.amountMinorUnits, offer.amountMinorUnits);
  assert.equal(checkout.currency, offer.currency);
  assert.ok(checkout.expiresAt);

  // A second tap must not open a second bill.
  const again = await request('/api/homes/access-passes/checkouts', { method: 'POST', body: { offerId: offer.id } });
  assert.equal(again.data.checkout.id, checkout.id);

  // Activation before payment is refused: the app cannot grant itself access.
  const early = await request(`/api/homes/access-passes/checkouts/${checkout.id}/activate`, { method: 'POST' });
  assert.equal(early.status, 409);
  assert.match(early.data.error, /not paid/i);

  // The app can find the unfinished checkout again from the overview.
  const withOpen = await request('/api/homes/access-passes');
  assert.equal(withOpen.data.openCheckout.id, checkout.id);

  // The sandbox provider signs the callback, exactly as a real provider would.
  const paid = await request(`/api/homes/access-passes/sandbox/pay?checkoutId=${checkout.id}`, { method: 'POST' });
  assert.equal(paid.status, 200);
  const afterPayment = await request(`/api/homes/access-passes/checkouts/${checkout.id}`);
  assert.equal(afterPayment.data.checkout.status, 'paid');

  const activated = await request(`/api/homes/access-passes/checkouts/${checkout.id}/activate`, { method: 'POST' });
  assert.equal(activated.status, 200);
  assert.equal(activated.data.checkout.status, 'active');
  assert.ok(activated.data.checkout.grantExpiresAt, 'an active pass states when it ends');

  const history = await request('/api/homes/access-passes/history');
  assert.equal(history.status, 200);
  assert.ok(history.data.checkouts.some((item) => item.id === checkout.id && item.status === 'active'));

  // The offer list now shows the live pass and the free tier is unchanged for
  // everyone else.
  const afterActivation = await request('/api/homes/access-passes');
  assert.ok(afterActivation.data.activePass);
  const activeCodes = afterActivation.data.activePass.benefits.map((benefit) => benefit.code);
  for (const benefit of offer.benefits) {
    assert.ok(activeCodes.includes(benefit.code), `${benefit.code} is live`);
  }
  if (offer.benefits.some((benefit) => benefit.code === 'instant_alerts')) {
    assert.equal(afterActivation.data.policy.instantAlerts, true, 'the live policy reflects the pass');
  }
  if (offer.benefits.some((benefit) => benefit.code === 'additional_active_searches')) {
    assert.ok(afterActivation.data.capacity.allowed > 1, 'the pass adds active search capacity');
  }
});

test('a refund removes the pass and keeps the record', { skip: needsBackend }, async () => {
  const overview = await request('/api/homes/access-passes');
  const offer = overview.data.offers[0];
  const started = await request('/api/homes/access-passes/checkouts', { method: 'POST', body: { offerId: offer.id } });
  const checkout = started.data.checkout;
  await request(`/api/homes/access-passes/sandbox/pay?checkoutId=${checkout.id}`, { method: 'POST' });
  await request(`/api/homes/access-passes/checkouts/${checkout.id}/activate`, { method: 'POST' });
  const refunded = await request(`/api/homes/access-passes/sandbox/refund?checkoutId=${checkout.id}`, { method: 'POST' });
  assert.equal(refunded.status, 200);
  const afterRefund = await request(`/api/homes/access-passes/checkouts/${checkout.id}`);
  assert.equal(afterRefund.data.checkout.status, 'refunded');
  const history = await request('/api/homes/access-passes/history');
  assert.ok(history.data.checkouts.some((item) => item.id === checkout.id && item.status === 'refunded'));
});

test('sandbox controls require POST and the same verified checkout owner', { skip: needsBackend }, async () => {
  const overview = await request('/api/homes/access-passes');
  const started = await request('/api/homes/access-passes/checkouts', { method: 'POST', body: { offerId: overview.data.offers[0].id } });
  const id = started.data.checkout.id;
  const path = `/api/homes/access-passes/sandbox/pay?checkoutId=${id}`;
  assert.equal((await request(path, { method: 'POST', authToken: null })).status, 401);
  assert.equal((await request(path)).status, 405);
  assert.equal((await request(`/api/homes/access-passes/sandbox/unknown?checkoutId=${id}`, { method: 'POST' })).status, 404);
  const challenge = await request('/api/homes/auth/challenge', { method: 'POST', body: { phone: `+234801${Date.now().toString().slice(-7)}` } });
  assert.equal(challenge.status, 200);
  const other = await request('/api/homes/auth/verify', { method: 'POST', body: { challengeId: challenge.data.challengeId, code: challenge.data.verificationCodePreview } });
  assert.equal(other.status, 200);
  assert.equal((await request(path, { method: 'POST', authToken: other.data.token })).status, 404);
  assert.equal((await request(`/api/homes/access-passes/checkouts/${id}`)).data.checkout.status, 'awaiting_payment');
  assert.equal((await request(path, { method: 'POST' })).status, 200);
});


async function callbackTestSession(prefix) {
  const challenge = await request('/api/homes/auth/challenge', { method: 'POST', body: { phone: `+234${prefix}${Date.now().toString().slice(-7)}` } });
  assert.equal(challenge.status, 200);
  assert.ok(challenge.data.verificationCodePreview);
  const verified = await request('/api/homes/auth/verify', { method: 'POST', body: { challengeId: challenge.data.challengeId, code: challenge.data.verificationCodePreview } });
  assert.equal(verified.status, 200);
  assert.ok(verified.data.token);
  return verified.data.token;
}

test('the old public preview signing key cannot bypass the checkout owner', { skip: needsBackend }, async () => {
  const authToken = await callbackTestSession('802');
  const overview = await request('/api/homes/access-passes', { authToken });
  const started = await request('/api/homes/access-passes/checkouts', { method: 'POST', authToken, body: { offerId: overview.data.offers[0].id } });
  assert.equal(started.status, 201);
  const id = started.data.checkout.id;
  const rawBody = JSON.stringify({ eventId: randomUUID(), type: 'payment_reversed', checkoutReference: id, providerReference: `sandbox_${id.replaceAll('-', '').slice(0, 20)}`, occurredAt: new Date().toISOString() });
  const response = await fetch(`${base}/api/homes/access-passes/webhook`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-homes-access-signature': createHmac('sha256', 'homes-access-preview-sandbox').update(rawBody).digest('hex') }, body: rawBody,
  });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /signature does not match/i);
  assert.equal((await request(`/api/homes/access-passes/checkouts/${id}`, { authToken })).data.checkout.status, 'awaiting_payment');
});

const privateSigningKey = process.env.HOMES_ACCESS_PASSES_SIGNING_SECRET;
test('private callbacks verify the original bytes and accept only the valid signature', { skip: needsBackend || (!privateSigningKey && 'Provision a private local preview key for this callback check.') }, async () => {
  const authToken = await callbackTestSession('803');
  const overview = await request('/api/homes/access-passes', { authToken });
  const started = await request('/api/homes/access-passes/checkouts', { method: 'POST', authToken, body: { offerId: overview.data.offers[0].id } });
  assert.equal(started.status, 201);
  const checkout = started.data.checkout;
  const rawBody = JSON.stringify({ eventId: randomUUID(), type: 'payment_confirmed', checkoutReference: checkout.id, providerReference: `sandbox_${checkout.id.replaceAll('-', '').slice(0, 20)}`, amountMinorUnits: checkout.amountMinorUnits, currency: checkout.currency, occurredAt: new Date().toISOString() });
  const signature = createHmac('sha256', privateSigningKey).update(rawBody).digest('hex');
  const send = (body, signed) => fetch(`${base}/api/homes/access-passes/webhook`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(signed ? { 'x-homes-access-signature': signed } : {}) }, body });
  assert.equal((await send(rawBody)).status, 400);
  assert.equal((await send(`${rawBody} `, signature)).status, 400, 'even JSON-equivalent changed bytes must fail');
  assert.equal((await request(`/api/homes/access-passes/checkouts/${checkout.id}`, { authToken })).data.checkout.status, 'awaiting_payment');
  const accepted = await send(rawBody, signature);
  assert.equal(accepted.status, 200);
  assert.equal((await accepted.json()).status, 'paid');
  assert.equal((await request(`/api/homes/access-passes/checkouts/${checkout.id}`, { authToken })).data.checkout.status, 'paid');
  const replay = await send(rawBody, signature);
  assert.equal(replay.status, 200);
  assert.equal((await replay.json()).duplicate, true);
});
