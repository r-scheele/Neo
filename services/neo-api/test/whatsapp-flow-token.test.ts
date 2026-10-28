import assert from "node:assert/strict";
import test from "node:test";

import { DELIVERY_ADDRESS_FLOW_KEY, DELIVERY_ADDRESS_FLOW_START_SCREEN, DELIVERY_ADDRESS_FLOW_VERSION } from "../src/shared/whatsapp-flow-contracts";
import {
  digestWhatsAppFlowToken,
  issueWhatsAppFlowToken,
  verifyWhatsAppFlowToken,
  WhatsAppFlowTokenError,
  type WhatsAppFlowTokenExpectation,
} from "../src/shared/whatsapp-flow-token";

const secret = "whatsapp-flow-token-test-secret";
const issuedAt = "2026-07-18T12:00:00.000Z";
const expiresAt = "2026-07-18T12:30:00.000Z";
const expected: WhatsAppFlowTokenExpectation = {
  tenantId: "neo",
  domain: "commerce",
  flowKey: DELIVERY_ADDRESS_FLOW_KEY,
  flowVersion: DELIVERY_ADDRESS_FLOW_VERSION,
  screen: DELIVERY_ADDRESS_FLOW_START_SCREEN,
  actorUserId: "buyer-1",
  chatSessionId: "session-1",
  subjectType: "cart",
  subjectId: "cart-1",
};

function token(): string {
  return issueWhatsAppFlowToken({ secret, claims: { ...expected, issuedAt, expiresAt } });
}

test("WhatsApp Flow token authenticates every contract, actor, session, subject, and expiry binding", () => {
  const signed = token();
  const claims = verifyWhatsAppFlowToken({ token: signed, secret, expected, now: new Date("2026-07-18T12:15:00.000Z") });

  assert.equal(claims.actorUserId, "buyer-1");
  assert.equal(claims.chatSessionId, "session-1");
  assert.equal(claims.subjectId, "cart-1");
  assert.match(digestWhatsAppFlowToken(signed), /^sha256:[a-f0-9]{64}$/);
  assert.equal(digestWhatsAppFlowToken(signed).includes(signed), false);
});

test("WhatsApp Flow token rejects cross-session, actor, subject, contract, screen, and pending-action drift", () => {
  const signed = token();
  const mismatches: WhatsAppFlowTokenExpectation[] = [
    { ...expected, chatSessionId: "session-2" },
    { ...expected, actorUserId: "buyer-2" },
    { ...expected, subjectId: "cart-2" },
    { ...expected, subjectType: "group_deal" },
    { ...expected, flowVersion: "2" },
    { ...expected, screen: "OTHER_SCREEN" },
    { ...expected, pendingActionId: "action-1" },
  ];

  for (const mismatch of mismatches) {
    assert.throws(
      () => verifyWhatsAppFlowToken({ token: signed, secret, expected: mismatch, now: new Date("2026-07-18T12:15:00.000Z") }),
      (error) => error instanceof WhatsAppFlowTokenError && error.code === "token_binding_mismatch",
    );
  }
});

test("WhatsApp Flow token rejects expiry, future issue time, and signature tampering", () => {
  const signed = token();
  assert.throws(
    () => verifyWhatsAppFlowToken({ token: signed, secret, expected, now: new Date(expiresAt) }),
    (error) => error instanceof WhatsAppFlowTokenError && error.code === "expired_token",
  );
  assert.throws(
    () => verifyWhatsAppFlowToken({ token: signed, secret, expected, now: new Date("2026-07-18T11:59:59.000Z") }),
    (error) => error instanceof WhatsAppFlowTokenError && error.code === "token_not_yet_valid",
  );
  assert.throws(
    () => verifyWhatsAppFlowToken({ token: `${signed.slice(0, -1)}x`, secret, expected, now: new Date("2026-07-18T12:15:00.000Z") }),
    (error) => error instanceof WhatsAppFlowTokenError && error.code === "invalid_signature",
  );
});
