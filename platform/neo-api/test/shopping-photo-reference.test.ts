import assert from "node:assert/strict";
import test from "node:test";

import { asksAboutPhoto, recentPhoto } from "../../../whatsapp/neo-commerce/src/shopping-photo-reference";

const NOW = "2027-01-01T06:00:00.000Z";
const scope = { userId: "ada", tenantId: "neo", routeId: "commerce-primary" };
const pending = { mediaId: "media-1", ...scope, expiresAt: Date.parse(NOW) + 60_000 };
const text = (body: string, change = {}) => ({ messageType: "text" as const, body, ...change });
const referencedPhoto = (event: Parameters<typeof asksAboutPhoto>[0], photo: typeof pending | undefined, owner: typeof scope, now: string) =>
  asksAboutPhoto(event) ? recentPhoto(photo, owner, now) : undefined;
const ask = (body: string, change = {}, owner = scope, photo: typeof pending | undefined = pending, now = NOW) =>
  referencedPhoto(text(body, change), photo, owner, now);

test("a request that points at the photo gets the customer's own recent photo", () => {
  for (const body of ["Can you help me check for shoes like this on Jumia?", "find something similar to these",
    "how much is this on Konga", "I want the one in the picture", "abeg find me this kind shoe"]) {
    assert.equal(ask(body), "media-1", body);
  }
});

test("no photo is given for other words, other people, other numbers, forwards, taps or an old photo", () => {
  for (const body of ["find black sneakers on Jumia", "I like this", "what is the time", "remind me about this tomorrow"]) {
    assert.equal(ask(body), undefined, body);
  }
  const body = "find shoes like this";
  assert.equal(ask(body, { forwarded: true }), undefined);
  assert.equal(ask(body, { messageType: "interactive" }), undefined);
  for (const other of [{ userId: "bola" }, { tenantId: "other" }, { routeId: "other" }]) {
    assert.equal(ask(body, {}, { ...scope, ...other }), undefined, JSON.stringify(other));
  }
  assert.equal(referencedPhoto(text(body), undefined, scope, NOW), undefined);
  assert.equal(ask(body, {}, scope, pending, "2027-01-01T07:00:00.000Z"), undefined);
});

test("pointing at a photo is not enough without asking to shop, and selling is not shopping", () => {
  for (const body of ["who is in the photo?", "remove the background from my picture", "get the text in this picture",
    "I want to know what is in the photo", "I want to sell something like this", "how much can I sell the one in the picture for",
    "don't search for anything like this", "find black shoes similar to Nike Air on Jumia", "check who is in this photo"]) {
    assert.equal(ask(body), undefined, body);
  }
});

test("“similar” points at the photo only when the request names nothing else", () => {
  for (const body of ["find similar", "Find similar ones on Jumia under 30k", "search for something similar please",
    "check for similar items on Konga"]) {
    assert.equal(ask(body), "media-1", body);
  }
  for (const body of ["Find a similar laptop to the Dell XPS on Jumia", "Find similar jobs", "Find similar songs by Burna Boy",
    "find similar shoes on Jumia under 30k", "find something similar to my old phone", "find deals like this week"]) {
    assert.equal(ask(body), undefined, body);
  }
});

test("bare “similar” is judged on the whole request, lead-in and ending", () => {
  for (const body of ["find similar", "Please help me find similar ones on Jumia under ₦30,000", "abeg find me something similar",
    "show me similar items on Konga, please", "similar ones on Jumia?"]) {
    assert.equal(ask(body), "media-1", body);
  }
  for (const body of ["Find a Dell XPS or similar on Jumia", "Find me an iPhone 13 or similar", "Find songs by Burna Boy or similar",
    "Find similar, but for jobs in Lagos", "jobs: find similar", "find similar on Jumia for my Dell XPS",
    "find similar under 30k. Actually find a laptop"]) {
    assert.equal(ask(body), undefined, body);
  }
});

test("a rejection, a competing link or anything said after the pointer gives no photo", () => {
  for (const body of ["Find shoes like this, ignore my photo", "Find shoes like this, without using my photo",
    "Find similar to this Dell XPS link instead of my photo", "Find a laptop like this one https://example.org/dell",
    "find shoes but not like this", "find shoes like this: www.example.org/shoe", "find shoes like this. Actually a laptop",
    "find a laptop like this Dell XPS on Jumia", "I like this on Jumia"]) {
    assert.equal(ask(body), undefined, body);
  }
});

test("every word of a short request is a listed one, so no refusal is, and an unlisted item only means sending the photo again", () => {
  for (const body of ["Never find shoes like this", "Avoid shoes like this on Jumia", "Skip shoes like this on Konga", "Find nothing like this", "Find anything but shoes like this",
    "Show me anything except shoes like this on Jumia", "help me avoid shoes like this on Jumia", "Avoid this kind of shoes on Jumia", "Find this kind never", "I want this kind deleted",
    "I want this type removed on Jumia", "Buy nothing in my photo", "Delete shoes in my photo on Jumia", "Buy them away from my photo", "Who would buy shoes like this", "Nobody like this on Jumia", "Identify item",
    "Buy different from my photo", "Find the opposite like this", "Avoid like this on Jumia", "Get me this type removed", "Find the person in my photo", "Find a zorb like this"]) assert.equal(ask(body), undefined, body);
  for (const body of ["shoes like this on Jumia", "find red leather shoes like this", "running shoes like this on Jumia", "looking for a phone case like this", "find men's shoes like this", "find this kind of shoe",
    "the shoes in my photo on Jumia", "find shoes in my photo", "price of this on Jumia", "find a dress like this under 20k"]) assert.equal(ask(body), "media-1", body);
});

test("only a whole short request counts, for this person's own recent photo and a typed message", () => {
  for (const body of ["Can you find similar black sneakers?", "Can you find cheaper ones?", "abeg which shop get am for 20k", "Does Jumia sell these in red?", "the same without laces",
    "I do not want that used", "Use my photo? No, use my description", "No. Use the words I sent.", "use my photo", "Find shoes like this, but leave my photo out.", "I want to sell it"]) assert.equal(ask(body), undefined, body);
  const body = "Find shoes like this on Jumia";
  assert.equal(ask(body), "media-1");
  assert.equal(ask(body, { forwarded: true }), undefined);
  assert.equal(ask(body, { messageType: "interactive" }), undefined);
  assert.equal(ask(body, {}, { ...scope, userId: "bola" }), undefined);
  assert.equal(ask(body, {}, scope, pending, "2027-01-01T07:00:00.000Z"), undefined);
});
