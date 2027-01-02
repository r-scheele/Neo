import assert from "node:assert/strict";
import test from "node:test";

import { fixtureIntent, fixtureReply } from "../../../whatsapp/neo-commerce/src/fixture-turn";
import { reminderRequest } from "../../../whatsapp/neo-commerce/src/reminder-request";
import type { WhatsAppInboundWebhookEvent } from "../src/shared/whatsapp-contracts";

const event = (body: string, change: Partial<WhatsAppInboundWebhookEvent> = {}): WhatsAppInboundWebhookEvent =>
  ({ eventId: "e", providerMessageId: "m", fromPhoneNumber: "+2348000000000", messageType: "text", body, rawPayload: {}, ...change });

test("football schedule and follow questions are claimed", () => {
  for (const body of ["When is the next Champions League match?", "Champions League fixtures", "What time is kickoff for the Arsenal game today?",
    "When is Chelsea playing next?", "abeg when Super Eagles dey play next", "Follow Arsenal", "I want to follow Manchester United", "Is there a Premier League match tonight?"]) {
    assert.equal(fixtureIntent(event(body)), true, body);
  }
});

test("other football talk keeps its usual path", () => {
  for (const body of ["Remind me tomorrow at 8pm to watch the Arsenal match", "Remind me before the Arsenal match", "Find Arsenal jersey price today",
    "I need football boots for the next match", "Register my team for the football competition", "Who won the Champions League match?",
    "I love Arsenal", "When is my delivery?", "When is the next meeting?", "Follow up on my order"]) {
    assert.equal(fixtureIntent(event(body)), false, body);
  }
  assert.equal(fixtureIntent(event("When is Arsenal playing?", { forwarded: true })), false);
  assert.equal(fixtureIntent(event("When is Arsenal playing?", { messageType: "interactive" })), false);
});

test("the reply states no date, time or unsupported action", () => {
  const { body } = fixtureReply({ remindersAvailable: true });
  assert.match(body, /no approved fixtures source/);
  assert.doesNotMatch(body, /\d/, "no digit, so no date or time can be read as the fixture");
  assert.doesNotMatch(body, /https?:|View fixtures|Follow a team/);
  assert.ok(body.length <= 1024);
  assert.doesNotMatch(fixtureReply({ remindersAvailable: false }).body, /remind/i);
});

test("the reminder wording it suggests is one the shared reminder parses exactly", () => {
  const suggested = /“(.+)”/.exec(fixtureReply({ remindersAvailable: true }).body)![1];
  const typed = suggested.replace("YYYY-MM-DD", "2027-03-04").replace("HH:MM", "20:00");
  assert.deepEqual(reminderRequest(typed, "2026-12-31T10:00:00.000Z", "Africa/Lagos"),
    { text: "watch the match", date: "2027-03-04", when: { kind: "once", at: "2027-03-04T19:00:00.000Z" } });
});

test("review probes: matches named by shape or competition are claimed; playing and parcel tracking are not", () => {
  for (const body of ["When is Arsenal vs Chelsea?", "What time is the Enyimba versus Rangers match?",
    "When is Arsenal playing?", "When are Arsenal due to play next?", "When is Chelsea going to play?", "When is the next Champions League?",
    "Champions League schedule", "Follow the Premier League"]) {
    assert.equal(fixtureIntent(event(body)), true, body);
  }
  for (const body of ["Where can I play football tonight?", "I want to play football this weekend", "Track my Arsenal shirt", "Track my order from the football shop",
    "Which is better, iPhone vs Samsung?", "When is the election debate, Ade vs Bola?",
    "When is the Joshua vs Fury fight?", "What time is the Python vs Java class?", "Where to play football today?", "Can I play in a football match tomorrow?", "Follow up on my Liverpool jersey"]) {
    assert.equal(fixtureIntent(event(body)), false, body);
  }
});

test("only a leading reminder request, or one with its own time, is left to reminders; video games are shopping", () => {
  for (const body of ["When is Arsenal's next match? Remind me then", "Can you remind me when Arsenal play next?",
    "What time is the Chelsea game? remind me"]) assert.equal(fixtureIntent(event(body)), true, body);
  for (const body of ["Please remind me when Arsenal play next", "Can you remind me at 8pm about the Arsenal match?",
    "Can you remind me next Friday about the Arsenal match?", "Can you remind me at 20:00 when the Arsenal match starts?",
    "Can you remind me in 2 hours to check Arsenal’s next match?", "Can you remind me in an hour about Arsenal’s next match?",
    "Can you remind me tomorrow about Arsenal’s next match?",
    "Cheap football video games today", "PS5 football games today", "Football game download for Xbox today"]) {
    assert.equal(fixtureIntent(event(body)), false, body);
  }
});
