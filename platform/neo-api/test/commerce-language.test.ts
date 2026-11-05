import assert from "node:assert/strict";
import test from "node:test";

import {
  formatNigerianPriceConstraint,
  parseNigerianPriceConstraint,
  stripNigerianPriceConstraint,
} from "../src/commerce/commerce-language";

test("Nigerian price ranges normalize common shorthand to naira bounds", () => {
  for (const input of [
    "30k to 40k",
    "30k - 40k",
    "between 30k and 40k",
    "between 30k to 40k",
    "from ₦30,000 to ₦40,000",
    "30 to 40k",
    "30k reach 40k",
  ]) {
    const parsed = parseNigerianPriceConstraint(input);
    assert.equal(parsed?.minimumPriceNaira, 30_000, input);
    assert.equal(parsed?.maximumPriceNaira, 40_000, input);
  }
});

test("Nigerian budget and floor phrases normalize one-sided price constraints", () => {
  for (const input of ["under 40k", "no pass 40k", "my budget na 40k", "I get 40k", "budget around ₦40,000"]) {
    assert.deepEqual(
      pickBounds(parseNigerianPriceConstraint(input)),
      { maximumPriceNaira: 40_000 },
      input,
    );
  }

  for (const input of ["from 30k", "at least ₦30,000", "no less than 30k"]) {
    assert.deepEqual(
      pickBounds(parseNigerianPriceConstraint(input)),
      { minimumPriceNaira: 30_000 },
      input,
    );
  }
});

test("price normalization is safe for product sizes and produces a canonical search phrase", () => {
  assert.equal(parseNigerianPriceConstraint("shoe size 30 to 40"), undefined);
  assert.equal(stripNigerianPriceConstraint("air fryer between 30k to 40k in Lagos").replaceAll(/\s+/g, " ").trim(), "air fryer in Lagos");
  assert.equal(
    formatNigerianPriceConstraint({ minimumPriceNaira: 30_000, maximumPriceNaira: 40_000 }),
    "between ₦30,000 and ₦40,000",
  );
});

function pickBounds(value: ReturnType<typeof parseNigerianPriceConstraint>) {
  return value && {
    ...(value.minimumPriceNaira === undefined ? {} : { minimumPriceNaira: value.minimumPriceNaira }),
    ...(value.maximumPriceNaira === undefined ? {} : { maximumPriceNaira: value.maximumPriceNaira }),
  };
}
