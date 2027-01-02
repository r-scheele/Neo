import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));

test("Homes profile website uses its route-scoped token instead of Commerce credentials", () => {
  const route = {
    routeId: "homes-primary",
    businessAccountId: "waba-homes",
    phoneNumberId: "phone-homes",
    tenantId: "neo-homes",
    domain: "homes",
    environment: "test",
    eventContractVersion: "neo-homes-provider-events-v1",
    turnContractVersion: "neo-homes-whatsapp-turn-v1",
    displayPhoneNumber: "+2348000000000",
    credentialProfileId: "homes-meta-primary",
    credentialVersion: "homes-meta-test-a",
    featureProfileId: "homes-whatsapp-primary",
    templateProfileId: "homes-templates-primary",
    flowProfileId: "homes-flows-primary",
    evidenceProfileId: "homes-release-primary",
    enabled: false,
  };
  const result = spawnSync(process.execPath, [
    "--import", "tsx",
    "--import", "./test/support/block-network.ts",
    "--import", "./test/support/mock-meta-profile-website-fetch.mjs",
    "./scripts/meta-whatsapp-profile-website.ts",
    "--route=homes-primary",
    "--apply-website",
  ], {
    cwd: repositoryRoot,
    encoding: "utf8",
    env: {
      ...process.env,
      APP_ENV: "test",
      META_GRAPH_API_VERSION: "v25.0",
      META_WHATSAPP_ACCESS_TOKEN: "commerce-secret-token",
      WHATSAPP_NUMBER_ROUTES: JSON.stringify([route]),
      WHATSAPP_ROUTE_ACCESS_TOKENS: JSON.stringify({ "homes-meta-primary": "homes-secret-token" }),
    },
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /"routeId": "homes-primary"/);
  assert.match(result.stdout, /"status": "UPDATED_AND_ACTIVE"/);
});
