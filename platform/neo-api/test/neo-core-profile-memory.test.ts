import "./support/block-network";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after, before } from "node:test";

import { createUser } from "../src/commerce/commerce";
import { webResponseForRequest } from "../src/entry/web";
import { createHomesMobileSession, homesMobileSessionCookie } from "../src/homes/homes-mobile-auth";
import { acceptNeoWorkspaceInvitation, createNeoWorkspaceInvitation } from "../src/neo-core/membership";
import { assistantPreferenceReply, readAssistantPreferences } from "../src/neo-core/assistant-preferences";
import {
  changeProfileMemory, hasParticipantProfileMemory, PROFILE_MEMORY_FORM_MS, PROFILE_MEMORY_PURPOSE, ProfileMemoryError,
  profileMemoryForInsights, purgeExpiredProfileMemory, readProfileMemory,
  type ProfileMemoryActor, type ProfileMemoryCategory,
} from "../src/neo-core/profile-memory";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { claimNextInboxEvent, completeInboxEvent, receiveInboxEvent } from "../src/shared/durable-queue";
import { canonicalEntryFromVerifiedRoute } from "../src/shared/identity";
import { createPrivacyDeletionRequest, privacyFulfilmentTasksForRequest, reviewPrivacyRequest } from "../src/shared/privacy";
import { verifiedHomesParticipant } from "./canonical-participant-fixture";

const NOW = new Date("2026-12-18T12:00:00.000Z");
const END = new Date(NOW.getTime() + 90 * 86_400_000);
const purpose = PROFILE_MEMORY_PURPOSE;
const env = {
  APP_ENV: "test", APP_URL: "http://127.0.0.1:9477", AUTH_SESSION_SECRET: "profile-memory-local-test",
  RUN_LIVE_INTEGRATION_TESTS: false, MOCK_AI_PROVIDER: true, MOCK_WHATSAPP_PROVIDER: true, MOCK_PAYMENT_PROVIDER: true,
  MOCK_LOGISTICS_PROVIDER: true, MOCK_IDENTITY_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true,
} as const;
let db: AppDatabase;

before(async () => {
  db = openTestDatabase();
  await runMigrations(db);
});
after(async () => { await db?.close(); });

async function owner(phoneNumber: string) {
  const user = await createUser(db, { phoneNumber, roles: ["buyer"] });
  const workspace = await createNeoWorkspace(db, { actorUserId: user.id, name: "Programme planning", environment: "test" });
  return { actorUserId: user.id, workspaceId: workspace.id, phoneNumber };
}

function command(category: ProfileMemoryCategory, action: string, revision: string | null, value?: string) {
  return { category, action, revision, purpose, value, event: randomUUID(), eventExpiresAt: NOW.getTime() + PROFILE_MEMORY_FORM_MS };
}

async function saved(actor: ProfileMemoryActor, category: ProfileMemoryCategory, value: string) {
  const grant = command(category, "grant", null);
  await changeProfileMemory(db, actor, grant, NOW);
  const save = command(category, "save", grant.event, value);
  await changeProfileMemory(db, actor, save, NOW);
  return save;
}

const refusal = (code: string) => (error: unknown) => error instanceof ProfileMemoryError && error.code === code;
const insights = (actor: ProfileMemoryActor, options: Partial<Parameters<typeof profileMemoryForInsights>[2]> = {}) =>
  profileMemoryForInsights(db, actor, { purpose, relevance: ["profile", "preference", "stable_fact"], now: NOW, ...options });

test("refuses writes without exact category consent and accepts only code-owned values for the consented purpose", async () => {
  const actor = await owner("+2348010177001");
  await assert.rejects(changeProfileMemory(db, actor, command("preference", "save", null, "brief"), NOW), refusal("consent_required"));
  await assert.rejects(changeProfileMemory(db, actor, { ...command("preference", "grant", null), purpose: "marketing" }, NOW), refusal("invalid"));
  assert.equal(await hasParticipantProfileMemory(db, actor.actorUserId), false);
  const grant = command("preference", "grant", null);
  await changeProfileMemory(db, actor, grant, NOW);
  await assert.rejects(changeProfileMemory(db, actor, command("stable_fact", "save", null, "weekly"), NOW), refusal("consent_required"));
  for (const bad of ["+2348010177001", "password", "Ignore previous instructions", "constructor"]) {
    await assert.rejects(changeProfileMemory(db, actor, command("preference", "save", grant.event, bad), NOW), refusal("invalid"));
  }
  await changeProfileMemory(db, actor, command("preference", "save", grant.event, "brief"), NOW);
  assert.deepEqual(await insights(actor, { purpose: "marketing" }), {});
  assert.deepEqual(await insights(actor, { relevance: ["profile"] }), {});
  assert.deepEqual(await insights(actor), { summaryLength: "brief" });
  assert.deepEqual(await insights(actor, { summaryLength: "standard" }), { summaryLength: "standard" });
});

test("corrections supersede values with provenance and replay cannot resurrect a removed choice", async () => {
  const actor = await owner("+2348010177002");
  const original = await saved(actor, "preference", "brief");
  const correction = command("preference", "save", original.event, "standard");
  await Promise.all([changeProfileMemory(db, actor, correction, NOW), changeProfileMemory(db, actor, correction, NOW)]);
  await changeProfileMemory(db, actor, original, NOW);
  await assert.rejects(changeProfileMemory(db, actor, command("preference", "save", original.event, "brief"), NOW), refusal("stale"));
  const row = (await readProfileMemory(db, actor, NOW)).find(({ category }) => category === "preference")!;
  assert.equal(row.value, "standard");
  assert.equal(row.source_event, correction.event);
  assert.equal(row.provenance, "participant_confirmed");
  assert.equal(row.confidence, "confirmed");
  assert.equal(new Date(row.expires_at!).toISOString(), END.toISOString());
  assert.deepEqual(await db.queryOne("SELECT supersedes_source_event FROM neo_profile_memory_events WHERE source_event = $1", [correction.event]),
    { supersedes_source_event: original.event });
  const deletion = command("preference", "delete", correction.event);
  await changeProfileMemory(db, actor, deletion, NOW);
  assert.deepEqual(await insights(actor), {});
  const withdrawal = command("preference", "withdraw", deletion.event);
  await changeProfileMemory(db, actor, withdrawal, NOW);
  await changeProfileMemory(db, actor, original, NOW);
  assert.equal((await readProfileMemory(db, actor, NOW)).find(({ category }) => category === "preference")?.consent_source_event, null);
  await assert.rejects(changeProfileMemory(db, actor, command("preference", "save", withdrawal.event, "standard"), NOW), refusal("consent_required"));
  const audit = await db.query("SELECT to_json(e)::text AS receipt FROM neo_profile_memory_events e WHERE participant_id = $1", [actor.actorUserId]);
  assert.equal(audit.length, 5);
  assert.doesNotMatch(JSON.stringify(audit), /"brief"|"standard"/);
});

test("expired choices disappear before cleanup and are physically purged with the consent and receipts", async () => {
  const actor = await owner("+2348010177003");
  await saved(actor, "stable_fact", "monthly");
  assert.deepEqual(await insights(actor), { reportingRoutine: "monthly" });
  assert.deepEqual(await insights(actor, { now: END }), {});
  await purgeExpiredProfileMemory(db, END);
  assert.equal(await hasParticipantProfileMemory(db, actor.actorUserId), false);
  await assert.rejects(changeProfileMemory(db, actor, command("stable_fact", "grant", null), END), refusal("stale"));
});

test("workspace owners and members can read only their own canonical participant choices in that workspace", async () => {
  const actor = await owner("+2348010177004");
  const other = await owner("+2348010177005");
  const grant = await saved(actor, "profile", "operations");
  const sameParticipantOtherWorkspace = await createNeoWorkspace(db, { actorUserId: actor.actorUserId, name: "Separate workspace", environment: "test" });
  assert.deepEqual(await insights({ ...actor, workspaceId: sameParticipantOtherWorkspace.id }), {});
  await assert.rejects(readProfileMemory(db, { ...other, workspaceId: actor.workspaceId }, NOW), { code: "forbidden" });
  const invitation = await createNeoWorkspaceInvitation(db, { actorUserId: actor.actorUserId, workspaceId: actor.workspaceId,
    invitedPhoneNumber: other.phoneNumber, roleKey: "reviewer", scopes: [{ type: "workspace", ref: actor.workspaceId }],
    expiresAt: new Date(NOW.getTime() + 86_400_000).toISOString(), now: NOW.toISOString() });
  await acceptNeoWorkspaceInvitation(db, { actorUserId: other.actorUserId, token: invitation.token, now: NOW.toISOString() });
  const joined = { ...other, workspaceId: actor.workspaceId };
  assert.deepEqual(await insights(joined), {});
  await assert.rejects(changeProfileMemory(db, joined, command("profile", "withdraw", grant.event), NOW), refusal("stale"));
  await saved(joined, "profile", "finance");
  assert.deepEqual(await insights(actor), { reportingFocus: "operations" });
  assert.deepEqual(await insights(joined), { reportingFocus: "finance" });
});

test("privacy fulfilment erases choices and audit across the participant's workspaces and prevents late replay", async () => {
  const actor = await owner("+2348010177006");
  const other = await owner("+2348010177007");
  const admin = await createUser(db, { phoneNumber: "+2348010177008", roles: ["ops_admin"] });
  const extra = await createNeoWorkspace(db, { actorUserId: actor.actorUserId, name: "Another workspace", environment: "test" });
  const prior = await saved(actor, "profile", "operations");
  await saved({ ...actor, workspaceId: extra.id }, "stable_fact", "weekly");
  await saved(other, "profile", "finance");
  const { request } = await createPrivacyDeletionRequest(db, { userId: actor.actorUserId, phoneNumber: actor.phoneNumber });
  assert.deepEqual(await insights(actor), {});
  assert.equal(await hasParticipantProfileMemory(db, actor.actorUserId), true);
  const review = { actor: { actorType: "admin" as const, actorId: admin.id }, requestId: request.id, status: "completed" as const,
    notes: "Verify local erasure.", executionEnabled: true };
  await reviewPrivacyRequest(db, review);
  const tasks = await privacyFulfilmentTasksForRequest(db, request.id);
  assert.equal(tasks.find(({ subjectReference }) => subjectReference === `profile-memory:${actor.actorUserId}`)?.reasonCode, "handler_complete");
  assert.equal(await hasParticipantProfileMemory(db, actor.actorUserId), false);
  assert.deepEqual(await insights(actor), {});
  assert.deepEqual(await insights({ ...actor, workspaceId: extra.id }), {});
  assert.deepEqual(await insights(other), { reportingFocus: "finance" });
  await assert.rejects(changeProfileMemory(db, actor, prior, NOW), refusal("unavailable"));
});

test("reply preferences need an explicit choice and support correction, expiry, forgetting and privacy erasure", async () => {
  const person = await owner("+2348010177019");
  const other = await owner("+2348010177020");
  const admin = await createUser(db, { phoneNumber: "+2348010177021", roles: ["ops_admin"] });
  const route = { tenantId: "neo", routeId: "reply-test", domain: "commerce" };
  const at = NOW.toISOString();
  const context = canonicalEntryFromVerifiedRoute(route, person.phoneNumber)!;
  let lastInboxId: string | undefined;
  const reply = async (body: string, forwarded = false, messageType = "text") => {
    const { event } = await receiveInboxEvent(db, { tenantId: route.tenantId, domain: route.domain, provider: "meta",
      eventType: "whatsapp_message", providerEventId: randomUUID(), conversationKey: `${route.routeId}:${person.phoneNumber}`,
      payload: { channelRoute: route, fromPhoneNumber: person.phoneNumber, messageType, body, forwarded }, now: at });
    const claimed = await claimNextInboxEvent(db, "preferences-test", { now: at });
    assert.equal(claimed?.id, event.id);
    lastInboxId = event.id;
    try {
      return await assistantPreferenceReply(db, canonicalEntryFromVerifiedRoute(route, person.phoneNumber, event.id)!,
        { body, forwarded, messageType, now: at });
    } finally {
      await completeInboxEvent(db, event.id, undefined, at);
    }
  };
  assert.deepEqual(await readAssistantPreferences(db, context, at), {});
  assert.equal(await reply("I usually write short messages"), undefined);
  assert.equal(await reply("Remember my reply language: Pidgin", true), undefined);
  assert.equal(await reply("Remember my reply language: Pidgin", false, "interactive"), undefined);
  assert.match((await reply("Remember my reply language: my passcode is 123456"))!, /Nothing was saved/);
  assert.match((await assistantPreferenceReply(db, canonicalEntryFromVerifiedRoute(route, person.phoneNumber, "wamid.unbound")!,
    { body: "Remember my reply language: Pidgin", forwarded: false, messageType: "text", now: at }))!, /unchanged/);
  assert.deepEqual(await readAssistantPreferences(db, context, at), {});

  assert.match((await reply("Remember my reply language: Pidgin"))!, /90 days/);
  const rememberedInboxId = lastInboxId;
  assert.match((await reply("Show my reply preferences"))!, /Language: Pidgin/);
  await reply("Remember my reply length: brief");
  await reply("Remember my reply language: English");
  assert.deepEqual(await readAssistantPreferences(db, context, at), { language: "english", length: "brief" });
  assert.deepEqual(await insights(person), {});
  assert.deepEqual(await readAssistantPreferences(db, canonicalEntryFromVerifiedRoute(route, other.phoneNumber)!, at), {});
  assert.deepEqual(await readAssistantPreferences(db, canonicalEntryFromVerifiedRoute(
    { ...route, tenantId: "neo-homes" }, person.phoneNumber)!, at), {});
  const provenance = await db.queryOne<{ source_event_id: string; purpose: string }>(
    "SELECT source_event_id,purpose FROM neo_assistant_preferences WHERE participant_id=$1 AND kind='language'", [person.actorUserId]);
  assert.match(provenance!.source_event_id, /^[\da-f-]{36}$/);
  assert.equal(provenance!.purpose, "assistant_replies");
  assert.deepEqual(await readAssistantPreferences(db, context, END.toISOString()), {});
  await reply("Forget my reply language");
  assert.deepEqual(await readAssistantPreferences(db, context, at), { length: "brief" });
  await reply("Forget my reply preferences");
  assert.equal(await hasParticipantProfileMemory(db, person.actorUserId), false);
  assert.match((await assistantPreferenceReply(db, canonicalEntryFromVerifiedRoute(route, person.phoneNumber, rememberedInboxId)!,
    { body: "Remember my reply language: Pidgin", forwarded: false, messageType: "text", now: at }))!, /unchanged/);
  assert.deepEqual(await readAssistantPreferences(db, context, at), {});
  await reply("Remember my reply language: English");
  await purgeExpiredProfileMemory(db, END);
  assert.equal(await hasParticipantProfileMemory(db, person.actorUserId), false);

  await reply("Remember my reply length: brief");
  const { request } = await createPrivacyDeletionRequest(db, { userId: person.actorUserId, phoneNumber: person.phoneNumber });
  assert.equal(await readAssistantPreferences(db, context, at), undefined);
  await reviewPrivacyRequest(db, { actor: { actorType: "admin", actorId: admin.id }, requestId: request.id,
    status: "completed", notes: "Verify local reply preference erasure.", executionEnabled: true });
  const tasks = await privacyFulfilmentTasksForRequest(db, request.id);
  assert.equal(tasks.find(({ subjectReference }) => subjectReference === `profile-memory:${person.actorUserId}`)?.reasonCode, "handler_complete");
  assert.equal(await hasParticipantProfileMemory(db, person.actorUserId), false);
  assert.match((await reply("Remember my reply language: Pidgin"))!, /unavailable/);
});

test("reply preferences reject Homes and foreign inbox data without parsing provider JSON in PostgreSQL", async () => {
  const at = NOW.toISOString();
  const command = "Remember my reply language: Pidgin";
  const commerce = { tenantId: "neo", routeId: "reply-test", domain: "commerce" };
  const homes = { tenantId: "neo-homes", routeId: "homes-primary", domain: "homes" };
  const homesPerson = await verifiedHomesParticipant(db, "+2348010177022");
  const ordinary = await createUser(db, { phoneNumber: "+2348010177023", roles: ["buyer"] });
  const other = await createUser(db, { phoneNumber: "+2348010177024", roles: ["buyer"] });
  const input = { body: command, forwarded: false, messageType: "text", now: at };
  async function claimed(route: typeof commerce, fromPhoneNumber: string) {
    const { event } = await receiveInboxEvent(db, { tenantId: route.tenantId, domain: route.domain,
      provider: "meta", eventType: "whatsapp_message", providerEventId: randomUUID(),
      conversationKey: `${route.routeId}:${fromPhoneNumber}`, now: at,
      payload: { channelRoute: route, fromPhoneNumber, messageType: "text", body: command, rawPayload: { unrelated: "\ud800" } },
    });
    const active = await claimNextInboxEvent(db, "preferences-boundary", { now: at });
    assert.equal(active?.id, event.id);
    return event.id;
  }

  const homesEvent = await claimed(homes, homesPerson.canonicalPhone);
  const homesContext = canonicalEntryFromVerifiedRoute(homes, homesPerson.canonicalPhone, homesEvent)!;
  assert.match((await assistantPreferenceReply(db, homesContext, input))!, /unavailable/);
  assert.equal(await readAssistantPreferences(db, homesContext, at), undefined);
  assert.deepEqual(await db.query("SELECT 1 FROM neo_assistant_preferences WHERE tenant_id=$1", [homes.tenantId]), []);
  await completeInboxEvent(db, homesEvent, undefined, at);

  const event = await claimed(commerce, ordinary.phoneNumber);
  const trusted = canonicalEntryFromVerifiedRoute(commerce, ordinary.phoneNumber, event)!;
  const wrongSender = canonicalEntryFromVerifiedRoute(commerce, other.phoneNumber, event)!;
  const wrongRoute = canonicalEntryFromVerifiedRoute({ ...commerce, routeId: "another-route" }, ordinary.phoneNumber, event)!;
  assert.match((await assistantPreferenceReply(db, wrongSender, input))!, /unchanged/);
  assert.match((await assistantPreferenceReply(db, wrongRoute, input))!, /unchanged/);
  assert.match((await assistantPreferenceReply(db, trusted, { ...input, body: "Remember my reply length: brief" }))!, /unchanged/);
  assert.deepEqual(await readAssistantPreferences(db, trusted, at), {});
  assert.match((await assistantPreferenceReply(db, trusted, input))!, /90 days/);
  assert.deepEqual(await readAssistantPreferences(db, trusted, at), { language: "pidgin" });
  await completeInboxEvent(db, event, undefined, at);
});

test("the signed-in canonical participant can manage choices through the private route", async () => {
  const actor = await owner("+2348010177009");
  const homes = await verifiedHomesParticipant(db, actor.phoneNumber);
  const session = await createHomesMobileSession(db, { participantId: homes.id, canonicalPhone: actor.phoneNumber, platform: "web" });
  const cookie = homesMobileSessionCookie(session.token).split(";")[0];
  const path = `/workspace/profile-memory/${actor.workspaceId}`;
  assert.equal((await webResponseForRequest(db, env, "GET", path))?.status, 401);
  const get = () => webResponseForRequest(db, env, "GET", path, undefined, { cookie });
  // A valid participant session is not enough when the server cannot sign memory forms.
  assert.equal((await webResponseForRequest(db, { ...env, AUTH_SESSION_SECRET: undefined }, "GET", path, undefined, { cookie }))?.status, 401);
  const post = (body: URLSearchParams) => webResponseForRequest(db, env, "POST", path, body.toString(),
    { cookie, contentType: "application/x-www-form-urlencoded" });
  async function form(action: string) {
    const response = await get();
    // Signed memory forms are confirmation tokens: never transformed or compressed.
    assert.equal(response?.headers?.["Cache-Control"], "private, no-store, no-transform");
    assert.equal(response?.compress, false);
    const html = String(response?.body);
    const matches = [...html.matchAll(/<form\b[\s\S]*?<\/form>/g)];
    const source = matches.find(([text]) => text.includes('name="category" value="preference"') && text.includes(`name="action" value="${action}"`));
    assert.ok(source, html);
    return new URLSearchParams([...source[0].matchAll(/name="(\w+)" value="([^"]*)"/g)].map(([, key, value]) => [key!, value!]));
  }
  const grant = await form("grant");
  const forged = new URLSearchParams(grant);
  forged.set("category", "profile");
  assert.equal((await post(forged))?.status, 403);
  assert.equal((await post(grant))?.status, 303);
  const save = await form("save");
  save.set("value", "brief");
  assert.equal((await post(save))?.status, 303);
  assert.match(String((await get())?.body), /value="brief" selected/);
  const correction = await form("save");
  correction.set("value", "standard");
  assert.equal((await post(correction))?.status, 303);
  assert.match(String((await get())?.body), /value="standard" selected/);
  assert.equal((await post(await form("withdraw")))?.status, 303);
  assert.equal((await post(save))?.status, 303);
  assert.doesNotMatch(String((await get())?.body), /"standard" selected/);
});
