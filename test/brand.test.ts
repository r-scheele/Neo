import assert from "node:assert/strict";
import test from "node:test";

import { isLegacyCommerceHostname } from "../src/brand";

test("legacy Commerce hostname accepts the bare and www domains", () => {
  assert.equal(isLegacyCommerceHostname("shopwithneo.com"), true);
  assert.equal(isLegacyCommerceHostname("www.shopwithneo.com"), true);
  assert.equal(isLegacyCommerceHostname("shop.withneo.app"), false);
});
