import assert from "node:assert/strict";
import test from "node:test";

import { confirmedChoices, neoIntroduction, type FeatureChoice } from "../src/shared/confirmed-features";

const choices: FeatureChoice[] = [
  { feature: "shopping", id: "Find a product", title: "Find a product" },
  { feature: "selling", id: "Sell on Neo", title: "Sell on Neo" },
];

test("only confirmed features become choices", () => {
  assert.deepEqual(confirmedChoices(choices, []), []);
  assert.deepEqual(confirmedChoices(choices, ["selling"]), [{ id: "Sell on Neo", title: "Sell on Neo" }]);
});

test("the introduction promises nothing without a confirmed feature and points at the choices with one", () => {
  assert.equal(neoIntroduction(false), "Hi, I’m Neo. I’m still being tested, so I can’t promise what I can do yet. Tell me what you need.");
  assert.equal(neoIntroduction(true), "Hi, I’m Neo. Tell me what you need, or choose an option below.");
});
