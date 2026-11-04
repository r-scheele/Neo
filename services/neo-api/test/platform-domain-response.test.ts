import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  COMMERCE_GROUNDED_RESPONSE_PURPOSES,
  COMMERCE_GROUNDED_RESPONSE_REGISTRATION,
  composeCommerceGroundedResponse,
} from "../src/shared/conversation-response";
import {
  composeDomainResponse,
  defineDomainResponseRegistration,
  PlatformDomainResponseError,
} from "../src/shared/platform/domain-response";

type ReferencePurpose = "operation_ready" | "operation_denied";
type ReferenceFact = { source: "source" | "policy"; amount: number; capacity: number };
type ReferenceResponse = {
  purpose: ReferencePurpose;
  groundedFacts: ReferenceFact[];
  body: string;
};

const referenceResponses = defineDomainResponseRegistration<
  "reference",
  ReferencePurpose,
  { operation: { amount: number; capacity: number } },
  ReferenceFact,
  ReferenceResponse
>({
  schemaVersion: "neo-domain-response-registration-v1",
  domain: "reference",
  responseVersion: "reference-operation-response-v1",
  renderers: {
    operation: {
      purposes: ["operation_ready", "operation_denied"],
      render: ({ amount, capacity }) => ({
        purpose: capacity >= amount ? "operation_ready" : "operation_denied",
        groundedFacts: [{ source: capacity >= amount ? "source" : "policy", amount, capacity }],
        body: capacity >= amount ? "Review and confirm the operation." : "The available capacity is insufficient.",
      }),
    },
  },
});

test("an arbitrary domain composes a typed grounded response without Core changes", () => {
  const composition = composeDomainResponse(referenceResponses, "reference", "operation", { amount: 12_000, capacity: 50_000 }, {
    goals: ["send_operation"],
    policies: ["capacity_checked"],
    transitions: ["awaiting_confirmation"],
  });
  assert.equal(composition.domain, "reference");
  assert.equal(composition.renderer, "operation");
  assert.equal(composition.response.purpose, "operation_ready");
  assert.deepEqual(composition.grounding.goals, ["send_operation"]);
  assert.deepEqual(composition.grounding.policies, ["capacity_checked"]);
  assert.deepEqual(composition.grounding.transitions, ["awaiting_confirmation"]);
  assert.equal(composition.grounding.facts.length, 1);
});

test("response composition fails closed for domain, renderer, purpose, and grounding drift", () => {
  assert.throws(
    () => composeDomainResponse(referenceResponses, "commerce", "operation", { amount: 1, capacity: 1 }),
    (error: Error) => error instanceof PlatformDomainResponseError && error.code === "unknown_domain",
  );
  assert.throws(
    () => composeDomainResponse(referenceResponses, "reference", "missing" as "operation", { amount: 1, capacity: 1 }),
    (error: Error) => error instanceof PlatformDomainResponseError && error.code === "unknown_renderer",
  );

  const wrongPurpose = defineDomainResponseRegistration<
    "reference",
    ReferencePurpose,
    { operation: { amount: number; capacity: number } },
    ReferenceFact,
    ReferenceResponse
  >({
    schemaVersion: "neo-domain-response-registration-v1",
    domain: "reference",
    responseVersion: "reference-operation-response-v2",
    renderers: {
      operation: {
        purposes: ["operation_ready"],
        render: ({ amount, capacity }) => ({ purpose: "operation_denied", groundedFacts: [{ source: "policy", amount, capacity }], body: "Denied." }),
      },
    },
  });
  assert.throws(
    () => composeDomainResponse(wrongPurpose, "reference", "operation", { amount: 2, capacity: 1 }),
    (error: Error) => error instanceof PlatformDomainResponseError && error.code === "purpose_mismatch",
  );

  const ungrounded = defineDomainResponseRegistration<
    "reference",
    ReferencePurpose,
    { operation: { amount: number; capacity: number } },
    ReferenceFact,
    ReferenceResponse
  >({
    schemaVersion: "neo-domain-response-registration-v1",
    domain: "reference",
    responseVersion: "reference-operation-response-v3",
    renderers: {
      operation: {
        purposes: ["operation_denied"],
        render: () => ({ purpose: "operation_denied", groundedFacts: [], body: "Denied." }),
      },
    },
  });
  assert.throws(
    () => composeDomainResponse(ungrounded, "reference", "operation", { amount: 2, capacity: 1 }),
    (error: Error) => error instanceof PlatformDomainResponseError && error.code === "ungrounded_response",
  );
});

test("Commerce registers every grounded response purpose and historical composers delegate through Core", () => {
  assert.equal(new Set(COMMERCE_GROUNDED_RESPONSE_PURPOSES).size, COMMERCE_GROUNDED_RESPONSE_PURPOSES.length);
  assert.equal(COMMERCE_GROUNDED_RESPONSE_REGISTRATION.domain, "commerce");
  const composition = composeCommerceGroundedResponse({
    renderer: "buyer_discovery",
    input: { purpose: "catalogue_no_results", query: "Fitbit Air", matches: [], nativeCatalogue: true },
  });
  assert.equal(composition.response.purpose, "catalogue_no_results");
  assert.equal(composition.response.surface, "buttons");
  assert.equal(composition.grounding.facts.length, 1);
});

test("Core response composition contains no Commerce vocabulary", async () => {
  const source = await readFile(new URL("../src/shared/platform/domain-response.ts", import.meta.url), "utf8");
  for (const term of ["commerce", "product", "catalogue", "seller", "buyer", "checkout", "order"]) {
    assert.doesNotMatch(source, new RegExp(`\\b${term}\\b`, "i"));
  }
});
