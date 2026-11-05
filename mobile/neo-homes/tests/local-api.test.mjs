import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

// Start the app with LOCAL_DATABASE_PATH pointing at a disposable file first.
if (process.env.TEST_LOCAL_DB_IS_DISPOSABLE !== '1' || !process.env.TEST_LOCAL_BASE_URL) {
  throw new Error('Set TEST_LOCAL_BASE_URL and TEST_LOCAL_DB_IS_DISPOSABLE=1 for a disposable local server.');
}
const base = process.env.TEST_LOCAL_BASE_URL;

async function request(path, { method = 'GET', body, cookie, origin } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
      ...(origin ? { Origin: origin } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, data: await response.json(), cookie: response.headers.get('set-cookie') };
}

test('local account, content, search, policy answers, and session protection', async () => {
  assert.equal((await request('/api/stays')).status, 401);
  assert.equal((await request('/api/account/profile', { method: 'PATCH', body: { firstName: 'Wrong', lastName: '', location: '' } })).status, 401);

  const email = `local-test-${randomUUID()}@example.test`;
  const password = `${randomUUID()}Aa!`;
  const signup = await request('/api/auth/sign-up', { method: 'POST', body: { name: 'Local Guest', email, password } });
  assert.equal(signup.status, 201);
  assert.match(signup.cookie, /HttpOnly/i);
  assert.match(signup.cookie, /SameSite=Lax/i);
  assert.equal(signup.data.user.email, email);
  assert.equal(signup.data.token, undefined);
  const cookie = signup.cookie.split(';')[0];

  const homes = await request('/api/stays?type=all', { cookie });
  assert.equal(homes.data.stays.length, 30);
  const cabins = await request('/api/stays?type=cabin', { cookie });
  assert(cabins.data.stays.length > 0 && cabins.data.stays.every((stay) => stay.type === 'cabin'));
  const slug = homes.data.stays[0].slug;
  const details = await request(`/api/stays/${slug}`, { cookie });
  assert(details.data.stay.photos.length > 0);
  assert(details.data.stay.host?.name);
  assert(details.data.stay.cancellationPolicy?.summary);
  assert.equal((await request('/api/policies', { cookie })).data.policies.length, 8);

  const update = await request('/api/account/profile', { method: 'PATCH', cookie, body: { firstName: 'Updated', lastName: 'Guest', location: 'Lagos' } });
  assert.equal(update.data.user.firstName, 'Updated');
  assert.equal((await request('/api/auth/session', { cookie })).data.user.location, 'Lagos');
  assert.equal((await request('/api/auth/sign-in', { method: 'POST', body: { email, password: 'wrong-password' } })).status, 401);
  assert.equal((await request('/api/auth/sign-in', { method: 'POST', body: { email, password } })).status, 200);

  const search = await request('/api/search', { method: 'POST', cookie, body: { q: 'pet friendly cabin with a hot tub under $300', sort: 'priceAsc' } });
  assert.equal(search.status, 200);
  assert(search.data.stays.length > 0);
  assert(search.data.stays.every((stay) => stay.type === 'cabin' && stay.petsAllowed && stay.pricePerNight <= 300 && stay.amenities.includes('hotTub')));
  const answer = await request('/api/ask', { method: 'POST', cookie, body: { slug, question: 'When can I check in?' } });
  assert.equal(answer.status, 200);
  assert(answer.data.cards.some((card) => card.source));
  const unknown = await request('/api/ask', { method: 'POST', cookie, body: { slug, question: 'What is the square root of seventeen?' } });
  assert(unknown.data.cards.some((card) => card.key === 'none'));

  const limited = `limited-${randomUUID()}@example.test`;
  for (let index = 0; index < 10; index++) {
    assert.equal((await request('/api/auth/sign-in', { method: 'POST', body: { email: limited, password: 'wrong-password' } })).status, 401);
  }
  assert.equal((await request('/api/auth/sign-in', { method: 'POST', body: { email: limited, password: 'wrong-password' } })).status, 429);

  assert.equal((await request('/api/auth/sign-out', { method: 'POST', cookie })).status, 200);
  assert.equal((await request('/api/auth/session', { cookie })).data.user, null);
  assert.equal((await request('/api/account/profile', { method: 'PATCH', cookie, body: { firstName: 'Wrong', lastName: '', location: '' } })).status, 401);
});
