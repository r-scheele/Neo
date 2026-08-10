import assert from "node:assert/strict";
import test from "node:test";

import { metaCommerceSetupUsage, parseMetaCommerceSetupCommand } from "../src/meta-commerce-setup-command";

test("Meta setup help is an isolated no-operation command", () => {
  assert.deepEqual(parseMetaCommerceSetupCommand(["--help"]), {
    catalogOnly: false,
    publish: false,
    validateBuyerCheckoutOnly: false,
    publishBuyerCheckoutOnly: false,
    replaceBuyerCheckout: false,
    help: true,
  });
  assert.match(metaCommerceSetupUsage(), /without reading runtime configuration or contacting providers/i);
});

test("Meta setup rejects unknown, duplicate, and conflicting flags before execution", () => {
  assert.throws(() => parseMetaCommerceSetupCommand(["--unknown"]), /Usage:/);
  assert.throws(() => parseMetaCommerceSetupCommand(["--publish", "--publish"]), /Usage:/);
  assert.throws(() => parseMetaCommerceSetupCommand(["--help", "--publish"]), /Usage:/);
  assert.throws(() => parseMetaCommerceSetupCommand(["--catalog-only", "--validate-buyer-checkout"]), /cannot be combined/);
  assert.throws(() => parseMetaCommerceSetupCommand(["--catalog-only", "--publish"]), /cannot be combined/);
  assert.throws(() => parseMetaCommerceSetupCommand(["--publish", "--validate-buyer-checkout"]), /never publishes/);
  assert.throws(() => parseMetaCommerceSetupCommand(["--publish-buyer-checkout", "--publish"]), /used by itself/);
  assert.throws(() => parseMetaCommerceSetupCommand(["--replace-buyer-checkout", "--publish"]), /used by itself/);
});

test("Meta setup preserves each explicit provider-operation mode", () => {
  assert.deepEqual(parseMetaCommerceSetupCommand([]), {
    catalogOnly: false,
    publish: false,
    validateBuyerCheckoutOnly: false,
    publishBuyerCheckoutOnly: false,
    replaceBuyerCheckout: false,
    help: false,
  });
  assert.equal(parseMetaCommerceSetupCommand(["--publish"]).publish, true);
  assert.equal(parseMetaCommerceSetupCommand(["--catalog-only"]).catalogOnly, true);
  assert.equal(parseMetaCommerceSetupCommand(["--validate-buyer-checkout"]).validateBuyerCheckoutOnly, true);
  assert.equal(parseMetaCommerceSetupCommand(["--publish-buyer-checkout"]).publishBuyerCheckoutOnly, true);
  assert.equal(parseMetaCommerceSetupCommand(["--replace-buyer-checkout"]).replaceBuyerCheckout, true);
  assert.match(metaCommerceSetupUsage(), /hash-named buyer-checkout replacement/i);
});
