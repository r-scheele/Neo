import assert from "node:assert/strict";
import test from "node:test";

import { auditLogsForEntity } from "../src/shared/audit";
import { createMerchant, createUser, getMerchant } from "../src/commerce/commerce";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import {
  createNinVerificationProviderFromEnv,
  completeMerchantNinVerification,
  stageMerchantNinFlowSubmission,
  type NinVerificationProvider,
} from "../src/shared/nin-verification";
import {
  SELLER_IDENTITY_FLOW_KEY,
  SELLER_IDENTITY_FLOW_START_SCREEN,
  SELLER_IDENTITY_FLOW_VERSION,
} from "../src/shared/whatsapp-flow-contracts";
import { issueWhatsAppFlowToken } from "../src/shared/whatsapp-flow-token";

const secret = "identity-flow-test-secret";
const now = "2026-07-18T12:00:00.000Z";

test("disabled NIN provider fails closed without contacting a provider", async () => {
  const provider = createNinVerificationProviderFromEnv({ NIN_PROVIDER: "disabled", MOCK_NIN_PROVIDER: false } as never);
  assert.equal(provider.name, "disabled");
  await assert.rejects(
    () => provider.verifyNin({ nin: "70123456789", requestId: "disabled-request" }),
    /disabled until an exact certified provider target is configured/,
  );
});

test("signed seller NIN Flow verifies legal name and WhatsApp phone, then immediately purges identity inputs", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const user = await createUser(db, { phoneNumber: "+2348012345678", roles: ["merchant_owner"] });
    const merchant = await createMerchant(db, { ownerUserId: user.id, businessName: "Neo Test", category: "general", whatsappNumber: user.phoneNumber });
    const sessionId = "nin-flow-session";
    await db.execute(
      `INSERT INTO chat_sessions
       (id, channel, user_id, phone_number, role_context, current_intent, state, metadata_json, started_at, last_message_at,
        conversation_identity, platform_conversation_id, state_version, state_schema_version, automation_status)
       VALUES ($1, 'whatsapp', $2, $3, 'seller', 'seller_registration', 'seller_verification_pending', NULL, $4, $5,
        $6, $7, 0, 1, 'active')`,
      [sessionId, user.id, user.phoneNumber, now, now, `whatsapp:${user.phoneNumber}`, sessionId],
    );
    const token = issueWhatsAppFlowToken({
      secret,
      claims: {
        tenantId: "neo",
        domain: "commerce",
        flowKey: SELLER_IDENTITY_FLOW_KEY,
        flowVersion: SELLER_IDENTITY_FLOW_VERSION,
        screen: SELLER_IDENTITY_FLOW_START_SCREEN,
        actorUserId: user.id,
        chatSessionId: sessionId,
        subjectType: "merchant",
        subjectId: merchant.id,
        issuedAt: now,
        expiresAt: "2026-07-18T12:15:00.000Z",
      },
    });
    const provider: NinVerificationProvider = {
      name: "dojah",
      async verifyNin(input) {
        assert.equal(input.nin, "70123456789");
        assert.equal(input.subjectPhone, user.phoneNumber);
        return {
          providerReference: "dojah-request-1",
          firstName: "Neo",
          middleName: "Test",
          lastName: "Merchant",
          registeredPhone: user.phoneNumber,
        };
      },
    };
    const stagedEvent = await stageMerchantNinFlowSubmission(db, {
      eventId: "nin-event-1",
      providerMessageId: "wamid.nin-1",
      fromPhoneNumber: user.phoneNumber,
      messageType: "flow",
      rawPayload: { intentionally: "not persisted by this service" },
      flowResponse: {
        flow_key: SELLER_IDENTITY_FLOW_KEY,
        flow_version: SELLER_IDENTITY_FLOW_VERSION,
        screen: SELLER_IDENTITY_FLOW_START_SCREEN,
        flow_token: token,
        legal_name: "Neo Test Merchant",
        nin: "70123456789",
        consent: "yes",
      },
    }, { encryptionSecret: secret, provider, now });

    const requestId = stagedEvent.identityVerificationRequestId!;
    const queued = await db.queryOne<Record<string, unknown>>(
      "SELECT * FROM merchant_identity_verification_requests WHERE id = $1",
      [requestId],
    );
    assert.equal(queued?.legal_name, "[ENCRYPTED]");
    assert.notEqual(queued?.identity_number_encrypted, "70123456789");
    assert.equal(JSON.stringify(queued).includes("70123456789"), false);

    const outcome = await completeMerchantNinVerification(db, { requestId, encryptionSecret: secret, provider });
    assert.deepEqual(outcome, { requestId, merchantId: merchant.id, status: "verified" });
    const completed = await db.queryOne<Record<string, unknown>>(
      "SELECT * FROM merchant_identity_verification_requests WHERE id = $1",
      [requestId],
    );
    assert.equal(completed?.identity_number_encrypted, null);
    assert.equal(completed?.legal_name_encrypted, null);
    assert.ok(completed?.sensitive_data_purged_at);
    assert.equal((await getMerchant(db, merchant.id)).verificationStatus, "verified");
    assert.equal((await getMerchant(db, merchant.id)).kycLevel, "identity_verified");
    const auditText = JSON.stringify(await auditLogsForEntity(db, "merchant_identity_verification_request", requestId));
    assert.equal(auditText.includes("70123456789"), false);
    assert.equal(auditText.includes("Neo Test Merchant"), false);
  } finally {
    await db.close();
  }
});

test("NIN result must match the seller WhatsApp phone and rejected inputs are purged", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const user = await createUser(db, { phoneNumber: "+2348012345678", roles: ["merchant_owner"] });
    const merchant = await createMerchant(db, { ownerUserId: user.id, businessName: "Neo Test", category: "general", whatsappNumber: user.phoneNumber });
    const sessionId = "nin-flow-mismatch";
    await db.execute(
      `INSERT INTO chat_sessions
       (id, channel, user_id, phone_number, role_context, current_intent, state, metadata_json, started_at, last_message_at,
        conversation_identity, platform_conversation_id, state_version, state_schema_version, automation_status)
       VALUES ($1, 'whatsapp', $2, $3, 'seller', NULL, 'seller_verification_pending', NULL, $4, $5, $6, $7, 0, 1, 'active')`,
      [sessionId, user.id, user.phoneNumber, now, now, `whatsapp:${user.phoneNumber}`, sessionId],
    );
    const token = issueWhatsAppFlowToken({ secret, claims: {
      tenantId: "neo", domain: "commerce", flowKey: SELLER_IDENTITY_FLOW_KEY, flowVersion: SELLER_IDENTITY_FLOW_VERSION,
      screen: SELLER_IDENTITY_FLOW_START_SCREEN, actorUserId: user.id, chatSessionId: sessionId, subjectType: "merchant",
      subjectId: merchant.id, issuedAt: now, expiresAt: "2026-07-18T12:15:00.000Z",
    } });
    const provider: NinVerificationProvider = { name: "dojah", async verifyNin() {
      return { providerReference: "dojah-request-2", firstName: "Neo", lastName: "Merchant", registeredPhone: "+2348099999999" };
    } };
    const staged = await stageMerchantNinFlowSubmission(db, {
      eventId: "nin-event-2", providerMessageId: "wamid.nin-2", fromPhoneNumber: user.phoneNumber, messageType: "flow", rawPayload: {},
      flowResponse: { flow_type: SELLER_IDENTITY_FLOW_KEY, flow_token: token, legal_name: "Neo Merchant", nin: "70123456789", consent: "yes" },
    }, { encryptionSecret: secret, provider, now });
    const outcome = await completeMerchantNinVerification(db, { requestId: staged.identityVerificationRequestId!, encryptionSecret: secret, provider });
    assert.equal(outcome.status, "rejected");
    assert.equal(outcome.failureCode, "registered_phone_mismatch");
    const row = await db.queryOne<{ identity_number_encrypted: string | null; legal_name_encrypted: string | null }>(
      "SELECT identity_number_encrypted, legal_name_encrypted FROM merchant_identity_verification_requests WHERE id = $1",
      [outcome.requestId],
    );
    assert.deepEqual(row, { identity_number_encrypted: null, legal_name_encrypted: null });
    assert.equal((await getMerchant(db, merchant.id)).verificationStatus, "rejected");
  } finally {
    await db.close();
  }
});
