import assert from "node:assert/strict";
import test from "node:test";

import { CAPABILITIES } from "../city/config.js";
import { MAX_INPUT, extractSlots, normalise, routeIntent } from "../city/intent.js";

const expectMatch = (input, capability, district) => {
  const result = routeIntent(input);
  assert.equal(result.kind, "match", `${input} → ${JSON.stringify(result)}`);
  assert.equal(result.capability, capability, `${input} → ${result.capability}`);
  if (district) assert.equal(result.district, district, input);
  return result;
};

test("routes every section 28 example to its district", () => {
  expectMatch("Find me a house", "homes", "homes");
  expectMatch("I want to sell clothes", "sell", "shopping");
  expectMatch("I want to organise a football competition", "competition", "stadium");
  expectMatch("I run a school", "academy", "academy");
  expectMatch("I want to organise a trip", "travel", "travel");
  expectMatch("I want to collect payments", "payments", "business");
  expectMatch("I want to sell tickets", "events", "events");
});

test("routes the conversation examples from the WhatsApp demonstration", () => {
  expectMatch("Find me a house in Abuja", "homes");
  expectMatch("Help me sell my products", "sell");
  expectMatch("Collect payments from my students", "academy");
  expectMatch("Organise a football competition", "competition");
  assert.equal(expectMatch("Show me my pending orders", "sell").entry, "orders");
  assert.equal(expectMatch("Remind customers about outstanding payments", "payments").entry, "reminders");
  expectMatch("I need a pair of white sneakers under ₦40,000", "shop");
  expectMatch("Find me a two-bedroom apartment in Gwarinpa under ₦4 million a year", "homes");
  expectMatch("I want to organise a football competition for 32 teams. Each team should register 18 players and pay ₦100,000.", "competition");
  expectMatch("I'm starting a training academy for 200 students. Each student will pay ₦150,000 in three instalments.", "academy");
  expectMatch("I'm organising a group trip to Zanzibar for 40 people. I want everyone to upload their documents and pay in instalments.", "travel");
  expectMatch("I want every new client to complete an onboarding form, submit their documents and receive a confirmation after my team approves them.", "onboarding", "business");
});

test("understands common Nigerian expressions, Pidgin and chat shorthand", () => {
  expectMatch("Abeg find me house for Lekki", "homes");
  expectMatch("I dey find self con for Yaba", "homes");
  expectMatch("I wan buy shoe", "shop");
  expectMatch("How I go take sell my market for WhatsApp", "sell");
  expectMatch("I dey sell okrika", "sell");
  expectMatch("i get boutique, how una fit help me", "sell");
  expectMatch("We wan do five a side tournament for our estate", "competition");
  expectMatch("Make I pay my pikin school fees", "academy");
  expectMatch("I dey plan owambe for my mama 60th", "events");
  expectMatch("My ajo members never pay their contribution", "payments");
  expectMatch("abeg where my rider dey with my package", "delivery");
  expectMatch("We dey plan excursion to Obudu for the youth fellowship", "travel");
  expectMatch("pls i need mini flat for gbagada o", "homes");
  expectMatch("How far, I need room and parlour for Surulere", "homes");
  expectMatch("i wnt to sell aso ebi", "sell");
});

test("separates meanings that share a word", () => {
  expectMatch("I want to sell my house", "homes");
  assert.equal(routeIntent("I want to list my flat for rent").entry, "list");
  expectMatch("Sell tickets for my concert", "events");
  expectMatch("Collect school fees in instalments", "academy");
  expectMatch("I want to buy a football jersey", "shop");
  expectMatch("Track my order", "delivery");
  expectMatch("Register 32 football teams", "competition");
  expectMatch("Guest list and check-in for my wedding", "events");
  expectMatch("Organise a conference for 300 guests", "events");
});

test("asks a question instead of guessing when a request is vague", () => {
  for (const input of ["I want to organise something", "payments", "something about money", "help my business", "I want to start a business", "I want to buy or sell"]) {
    const result = routeIntent(input);
    assert.equal(result.kind, "ambiguous", `${input} → ${JSON.stringify(result)}`);
    assert.ok(result.options.length >= 2 && result.options.length <= 4, input);
    for (const option of result.options) assert.ok(CAPABILITIES[option], `${input}: unknown option ${option}`);
    assert.ok(result.prompt, input);
  }
});

test("routes a generic registration to the registration builder, which asks who registers", () => {
  expectMatch("create a registration form", "registration", "stadium");
  expectMatch("I need a sign up form", "registration");
});

test("greets, declines unsupported services and admits when it does not understand", () => {
  for (const greeting of ["Hi", "hello neo", "How far", "good morning o", "Hey there", "abeg hi"]) {
    assert.equal(routeIntent(greeting).kind, "greeting", greeting);
  }
  assert.deepEqual(routeIntent("buy airtime for me").kind, "unsupported");
  assert.equal(routeIntent("pay my NEPA bill").topic, "bill payments");
  assert.equal(routeIntent("I need a loan").kind, "unsupported");
  for (const input of ["asdfgh", "🙂🙂", "what is the meaning of life", "1234"]) {
    assert.equal(routeIntent(input).kind, "none", input);
  }
  assert.equal(routeIntent("").kind, "empty");
  assert.equal(routeIntent("   ").kind, "empty");
  assert.equal(routeIntent(undefined).kind, "empty");
});

test("extracts the details a demonstration can echo back", () => {
  const homes = routeIntent("Find me a two-bedroom apartment in Gwarinpa under ₦4 million a year");
  assert.equal(homes.slots.place, "Gwarinpa");
  assert.equal(homes.slots.bedrooms, 2);
  assert.equal(homes.slots.budget, 4_000_000);
  assert.equal(homes.slots.budgetLabel, "₦4m");
  const shop = routeIntent("white sneakers under ₦40,000");
  assert.equal(shop.slots.budget, 40_000);
  const competition = routeIntent("football competition for 32 teams, 18 players each, ₦100,000 per team");
  assert.equal(competition.slots.teams, 32);
  assert.equal(competition.slots.players, 18);
  assert.equal(competition.slots.budget, 100_000);
  assert.equal(routeIntent("academy for 200 students paying 150k").slots.students, 200);
  assert.equal(routeIntent("academy for 200 students paying 150k").slots.budget, 150_000);
  assert.equal(routeIntent("trip to Zanzibar for forty people").slots.people, 40);
  assert.equal(routeIntent("trip to Zanzibar for forty people").slots.place, "Zanzibar");
  assert.equal(routeIntent("house in Port Harcourt for 2.5m").slots.budget, 2_500_000);
  assert.equal(extractSlots(normalise("tournament in 2026")).budget, undefined);
});

test("explains each match with the visitor's own words and stays bounded", () => {
  const result = routeIntent("Find me a house in Abuja");
  assert.ok(result.matched.includes("house"), JSON.stringify(result.matched));
  const long = `${"I want to sell clothes ".repeat(40)}`;
  assert.equal(normalise(long).length <= MAX_INPUT, true);
  assert.equal(routeIntent(long).capability, "sell");
  const hostile = routeIntent('<img src=x onerror="alert(1)"> find me a house');
  assert.equal(hostile.capability, "homes");
  for (const term of hostile.matched) assert.doesNotMatch(term, /[<>"=]/);
});

test("is deterministic", () => {
  const inputs = ["I want to sell clothes", "organise something", "Abeg find me house for Lekki"];
  for (const input of inputs) assert.deepEqual(routeIntent(input), routeIntent(input));
});
