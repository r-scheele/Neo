import assert from "node:assert/strict";
import test from "node:test";

import { expectedWhatsAppDisplayName, isLegacyCommerceHostname, neoBrand } from "../src/shared/brand";

test("legacy Commerce hostname accepts the bare and www domains", () => {
  assert.equal(isLegacyCommerceHostname("shopwithneo.com"), true);
  assert.equal(isLegacyCommerceHostname("www.shopwithneo.com"), true);
  assert.equal(isLegacyCommerceHostname("shop.withneo.app"), false);
});

test("Neo Commerce and Neo Homes use the canonical Neo artwork without sharing product routing", () => {
  const neo = neoBrand("neo");
  const commerce = neoBrand("commerce");
  const homes = neoBrand("homes");

  assert.equal(commerce.logoPath, neo.logoPath);
  assert.equal(commerce.markPath, neo.markPath);
  assert.equal(homes.logoPath, neo.logoPath);
  assert.equal(homes.markPath, neo.markPath);
  assert.notEqual(commerce.landingPath, homes.landingPath);
});

test("every domain expects the one Neo WhatsApp name, except on the staging number", () => {
  for (const domain of ["commerce", "homes"]) {
    assert.equal(expectedWhatsAppDisplayName(domain, "production"), "Neo");
    assert.equal(expectedWhatsAppDisplayName(domain, undefined), "Neo");
    assert.equal(expectedWhatsAppDisplayName(domain, "staging"), "Neo Test");
  }
  assert.equal(expectedWhatsAppDisplayName("neo", "staging"), undefined);
});
