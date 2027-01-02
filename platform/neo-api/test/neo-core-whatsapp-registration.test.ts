import "./support/block-network";
import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import test from "node:test";

import {
  NEO_REGISTRATION_DOMAIN, NEO_REGISTRATION_EVENTS, NEO_REGISTRATION_TURN,
} from "../../../whatsapp/neo-registration/src/registration";
import { createUser } from "../src/commerce/commerce";
import { createAppServer } from "../src/entry/dev-server";
import { NEO_TRAINING_ACADEMY_EXAMPLE } from "../src/neo-core/application-examples";
import { createNeoApplicationDraft, previewNeoApplicationDefinition, publishNeoApplicationDefinition } from "../src/neo-core/application-lifecycle";
import { createProgrammeInstance, transitionProgrammeInstanceStatus } from "../src/neo-core/programme-runtime";
import { createNeoWorkspaceBilling } from "../src/neo-core/workspace-billing";
import { issueNeoPublicAccessToken, revokeNeoPublicAccessToken } from "../src/neo-core/public-access";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";
import { claimNextOutboxCommand, getOutboxCommand, ProviderResponseError, replayOutboxCommand, type OutboxCommand } from "../src/shared/durable-queue";
import { createCertifiedWhatsAppProvider, recordProviderCertification, requiredCertificationChecks, type ProviderCertificationTarget } from "../src/shared/provider-certification";
import { reconcileProviderCommandSucceeded } from "../src/shared/provider-runtime";
import type { WhatsAppInboundWebhookEvent, WhatsAppOutboundMessage, WhatsAppProvider } from "../src/shared/whatsapp-contracts";
import { createMetaWhatsAppProvider, mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import { mockProgrammePaystack, programmeSandboxSecret } from "./neo-core-public-payment-fixture";
import { confirmTestBillingChange } from "./helpers/neo-billing";

test("signed WhatsApp registration starts, resumes, and confirms one participant's portal draft without storing links", { timeout: 120_000 }, async (t) => {
  const db = openDatabase(testPostgresDatabaseUrl(), { schema: `test_neo_wa_${randomUUID().replaceAll("-", "")}` });
  let server: Server | undefined;
  try {
    await runMigrations(db);
    const secret = "synthetic-registration-browser-session-secret";
    const signingSecret = "mock-whatsapp-webhook-secret";
    const origin = "http://127.0.0.1:9347";
    const owner = await createUser(db, { phoneNumber: "+2348014700020", name: "Admissions Lead", roles: ["merchant_owner"] });
    const workspace = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Test Academy", environment: "test" });
    const actor = { workspaceId: workspace.id, actorUserId: owner.id };
    const definition = await createNeoApplicationDraft(db, { ...actor, key: "academy", name: "Academy", definition: NEO_TRAINING_ACADEMY_EXAMPLE });
    const application = { ...actor, definitionId: definition.id };
    const preview = await previewNeoApplicationDefinition(db, application);
    await publishNeoApplicationDefinition(db, { ...application, expectedDigest: preview.digestSha256 });
    const intake = await createProgrammeInstance(db, { ...application, key: "intake", name: "Intake" });
    const another = await createProgrammeInstance(db, { ...application, key: "other", name: "Other intake" });
    await transitionProgrammeInstanceStatus(db, { ...actor, instanceId: intake.id, to: "open" });
    await transitionProgrammeInstanceStatus(db, { ...actor, instanceId: another.id, to: "open" });
    const grantFor = (instanceId: string) => issueNeoPublicAccessToken(db, {
      ...actor, scopeType: "programme", scopeRef: instanceId, capabilities: ["form.submit", "payment.initiate"], maxUses: 10,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
    const grant = await grantFor(intake.id);
    const otherGrant = await grantFor(another.id);
    const route = {
      routeId: "academy-registration", businessAccountId: "test-account", phoneNumberId: "test-number",
      tenantId: workspace.id, domain: NEO_REGISTRATION_DOMAIN, environment: "test", enabled: true,
      eventContractVersion: NEO_REGISTRATION_EVENTS, turnContractVersion: NEO_REGISTRATION_TURN,
      displayPhoneNumber: "unconfigured", credentialProfileId: "test", credentialVersion: "test",
      featureProfileId: "test", templateProfileId: "test", flowProfileId: "test", evidenceProfileId: "test",
    };
    const otherWorkspace = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Other Academy", environment: "test" });
    const otherRoute = {
      ...route, routeId: "other-registration", tenantId: otherWorkspace.id,
      businessAccountId: "other-account", phoneNumberId: "other-number", displayPhoneNumber: "+2348014700099",
    };
    const programme = { routeId: route.routeId, programmeKey: "intake", instanceId: intake.id, pageKey: "enrolment",
      formKey: "student_registration", programmeToken: grant.token };
    const programmes = [
      programme,
      { ...programme, programmeKey: "other", instanceId: another.id, programmeToken: otherGrant.token },
      { ...programme, programmeKey: "wrong", instanceId: another.id },
      { ...programme, programmeKey: "expired", instanceId: another.id, programmeToken: otherGrant.token },
    ];
    const sent: WhatsAppOutboundMessage[] = [];
    let rejection: number | undefined;
    let echoProofInError = false;
    const metaParser = createMetaWhatsAppProvider({
      appSecret: signingSecret, accessToken: "synthetic-unused", phoneNumberId: route.phoneNumberId,
    });
    const transport: WhatsAppProvider = {
      ...mockWhatsAppProvider,
      // The configured receiving route uses the Meta provider ID. All transport remains in memory.
      name: "meta",
      // Only the single parser is overridden below; the inherited mock batch parser cannot read Meta payloads.
      parseInboundWebhookBatch: undefined,
      parseInboundWebhook(rawBody) {
        return JSON.parse(rawBody).object === "whatsapp_business_account"
          ? metaParser.parseInboundWebhook(rawBody) : mockWhatsAppProvider.parseInboundWebhook(rawBody);
      },
      sendMessage(message) {
        sent.push(message);
        if (rejection === 504) throw new ProviderResponseError("test gateway timeout", "Gateway Timeout", rejection);
        if (rejection !== undefined) throw new ProviderResponseError("test rejection", { error: { code: 2, message: grant.token } }, rejection);
        if (echoProofInError) throw new Error(message.body);
        return { providerMessageId: `test-${sent.length}`, rawPayload: message };
      },
    };
    let beforeTransport: (() => Promise<void>) | undefined;
    let requireCertification = false;
    const certificationTarget: ProviderCertificationTarget = {
      environment: "test", capability: "whatsapp", provider: "meta", adapterVersion: "test-whatsapp-adapter",
      credentialVersion: "test-whatsapp-credential", callbackUrl: "https://test.invalid/webhooks/whatsapp",
    };
    const guarded = createCertifiedWhatsAppProvider(db, transport, { required: true, target: certificationTarget });
    const provider: WhatsAppProvider = {
      ...transport,
      async prepareMessageSend(message) {
        await beforeTransport?.();
        return requireCertification ? await guarded.prepareMessageSend!(message) : () => transport.sendMessage(message);
      },
    };
    let workerDone: (() => void) | undefined;
    const run = () => new Promise<void>((resolve) => { workerDone = resolve; });
    const closeServer = (active: Server) => new Promise<void>((resolve, reject) => {
      active.close((error) => error ? reject(error) : resolve());
    });
    const startServer = async (phoneNumberId = route.phoneNumberId) => {
      if (server) await closeServer(server);
      server = createAppServer({
        db, whatsappProvider: provider,
        env: {
          APP_ENV: "test", APP_URL: origin, AUTH_SESSION_SECRET: secret, RUN_LIVE_INTEGRATION_TESTS: false,
          MOCK_WHATSAPP_PROVIDER: true, MOCK_PAYMENT_PROVIDER: true, MOCK_LOGISTICS_PROVIDER: true,
          MOCK_AI_PROVIDER: true, MOCK_IDENTITY_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true,
          PAYSTACK_SECRET_KEY: programmeSandboxSecret,
          WHATSAPP_NUMBER_ROUTES: JSON.stringify([{ ...route, phoneNumberId }, otherRoute]),
          NEO_WHATSAPP_REGISTRATION: JSON.stringify(programmes),
        },
        workerEnabled: () => Boolean(workerDone),
        onWorkerStateChange(running) {
          if (running) return;
          const done = workerDone;
          workerDone = undefined;
          done?.();
        },
      });
      server.listen(Number(process.env.NEO_REGISTRATION_TEST_PORT ?? 0), "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      return `http://127.0.0.1:${address.port}`;
    };
    let httpOrigin = await startServer();
    const phone = "+2348014700021";
    const postWebhook = async (rawBody: string, signed = true) => {
      const signature = signed ? `sha256=${createHmac("sha256", signingSecret).update(rawBody).digest("hex")}` : "wrong";
      const response = await fetch(httpOrigin + "/webhooks/whatsapp", {
        method: "POST", body: rawBody, headers: { "content-type": "application/json", "x-hub-signature-256": signature, connection: "close" },
      });
      return { status: response.status, ...await response.json() as { inboxEventId?: string; duplicate?: boolean } };
    };
    const receive = async (body: string, sender = phone, extra: Partial<WhatsAppInboundWebhookEvent> = {}, signed = true) => {
      const eventId = randomUUID();
      const rawBody = JSON.stringify({ eventId, providerMessageId: eventId, fromPhoneNumber: sender, messageType: "text", body,
        channelAddress: { businessAccountId: route.businessAccountId, phoneNumberId: route.phoneNumberId },
        rawPayload: { grant: grant.token }, mediaUrl: `https://private.invalid/${otherGrant.token}`, ...extra });
      return await postWebhook(rawBody, signed);
    };
    const metaEnvelope = (...entry: unknown[]) => JSON.stringify({ object: "whatsapp_business_account", entry });
    const metaEntry = (address: typeof route, value: Record<string, unknown>) => ({
      id: address.businessAccountId, changes: [{ field: "messages",
        value: { ...value, metadata: { phone_number_id: address.phoneNumberId } } }],
    });
    const statusEntry = (address: typeof route, providerReference: string, recipient: string, callbackData: string, status = "sent") =>
      metaEntry(address, { statuses: [{ id: providerReference, recipient_id: recipient.slice(1), status, biz_opaque_callback_data: callbackData }] });
    const receiveStatus = async (
      providerReference: string, recipient: string, callbackData: string,
      options: { signed?: boolean; phoneNumberId?: string; status?: string } = {},
    ) => (await postWebhook(metaEnvelope(statusEntry({ ...route, phoneNumberId: options.phoneNumberId ?? route.phoneNumberId },
      providerReference, recipient, callbackData, options.status)), options.signed)).status;
    const asWeb = async (path: string | URL, cookie?: string, form?: URLSearchParams) => {
      const url = new URL(path, origin);
      const response = await fetch(httpOrigin + url.pathname + url.search, {
        redirect: "manual", ...(form ? { method: "POST", body: form } : {}), headers: { connection: "close", ...(cookie ? { cookie } : {}) },
      });
      return { status: response.status, body: await response.text(), headers: {
        Location: response.headers.get("location") ?? undefined,
        "Set-Cookie": response.headers.get("set-cookie") ?? undefined,
        "Referrer-Policy": response.headers.get("referrer-policy") ?? undefined,
      } };
    };
    const confirmationFor = (path: string) => db.queryOne<{
      id: string; status: string; attempts: number; response_json: string | null; next_attempt_at: string;
    }>("SELECT id, status, attempts, response_json, next_attempt_at FROM outbox_commands WHERE idempotency_key = $1",
      [`neo-registration-confirmation:${path.split("/").at(-1)}`]);
    const linkSent = () => new URL(sent.at(-1)!.body!.split("\n").at(-1)!);
    const field = (html: string, name: string) => html.match(new RegExp(`name="${name}" value="([^"]+)"`))?.[1] ?? assert.fail(name);
    const cookieOf = (headers: { "Set-Cookie"?: string }) => headers?.["Set-Cookie"]?.split(";")[0] ?? assert.fail("missing cookie");

    assert.equal((await receive("REGISTER intake", phone, {}, false)).status, 401);
    assert.equal((await receive("REGISTER intake", phone, {
      channelAddress: { businessAccountId: "wrong", phoneNumberId: route.phoneNumberId },
    })).status, 400);
    const messageIds = { eventId: randomUUID(), providerMessageId: randomUUID() };
    const [first, second, duplicate] = await Promise.all([
      receive("REGISTER intake", phone, messageIds), receive("REGISTER intake"), receive("REGISTER intake", phone, messageIds),
    ]);
    assert.deepEqual([first.status, second.status, duplicate.status], [200, 200, 200]);
    assert.equal(first.inboxEventId, duplicate.inboxEventId);
    assert.notEqual(first.inboxEventId, second.inboxEventId);
    assert.equal(Number(first.duplicate) + Number(duplicate.duplicate), 1);
    const rawIngress = await db.query<{ payload_json: string }>("SELECT payload_json FROM inbox_events ORDER BY id");
    assert.equal(rawIngress.length, 2);
    for (const row of rawIngress) {
      const payload = JSON.parse(row.payload_json);
      assert.equal(payload.body, "register intake");
      assert.equal(payload.rawPayload, null);
      assert.equal(payload.mediaUrl, undefined);
    }
    await run();
    assert.equal(sent.length, 2);
    assert.equal(sent[0]?.toPhoneNumber, phone);
    assert.equal(sent[0]?.channelAddress?.routeId, route.routeId);
    const starts = await db.query<{ submission_id: string; whatsapp_origin_event_id: string }>(
      "SELECT submission_id, whatsapp_origin_event_id FROM neo_public_registration_starts WHERE workspace_id = $1", [workspace.id]);
    assert.equal(starts.length, 1);
    assert.ok([first.inboxEventId, second.inboxEventId].includes(starts[0]?.whatsapp_origin_event_id));
    assert.ok(sent.every((message) => new URL(message.body!.split("\n").at(-1)!).pathname.includes(starts[0]!.submission_id)));
    t.diagnostic("Two distinct signed starts and a same-ID replay produced two inbox rows, one draft and matching links.");
    const initialLink = linkSent();
    const opened = await asWeb(initialLink);
    assert.equal(opened.status, 303);
    assert(!opened.headers?.Location?.includes("?"));
    const path = opened.headers!.Location!;
    const cookie = cookieOf(opened.headers);
    const [formToken, statusToken] = cookie.slice(cookie.indexOf("=") + 1).split(".");
    const render = await asWeb(path, cookie);
    assert.equal(render.status, 200);
    assert.equal(render.headers?.["Referrer-Policy"], "no-referrer");
    assert(!String(render.body).includes(statusToken!));
    assert.equal((await asWeb(path)).status, 404);
    const proof = initialLink.searchParams.get("handoff")!;
    const tampered = new URL(initialLink);
    tampered.searchParams.set("handoff", `${proof.slice(0, -1)}${proof.endsWith("A") ? "B" : "A"}`);
    assert.equal((await asWeb(tampered)).status, 404);
    assert.equal((await asWeb(initialLink.href.replace(intake.id, another.id))).status, 404);
    assert.equal((await asWeb(initialLink.href.replace(workspace.id, randomUUID()))).status, 404);
    assert.equal((await asWeb(initialLink.href.replace(path.split("/").at(-1)!, randomUUID()))).status, 404);

    const answers = new URLSearchParams({
      csrf: field(String(render.body), "csrf"), revision: "1", action: "save",
      "answer.student_details.0.student_name": "Ada Bello", "answer.student_details.0.guardian_phone": "+2348014700300",
      "answer.student_details.0.student_identifier": "NEO-ACAD-000112", "answer.student_details.0.programme": "senior",
    });
    assert.equal((await asWeb(path, cookie, answers)).status, 303);
    await receive("STATUS intake");
    await run();
    const draftStatusSession = await asWeb(linkSent());
    const draftStatusPage = await asWeb(path, cookieOf(draftStatusSession.headers));
    assert.match(String(draftStatusPage.body), /Registration status/);
    assert.doesNotMatch(String(draftStatusPage.body), /Ada Bello|Save draft/);
    assert.equal((await asWeb(path, cookieOf(draftStatusSession.headers), answers)).status, 403);
    await receive("RESUME intake", "+2348014700022");
    await run();
    assert.match(sent.at(-1)!.body!, /unavailable/);
    const pastedCredential = "a" + randomUUID().replaceAll("-", "") + "aaaaaaaaaa";
    await receive(`REGISTER ${pastedCredential}`);
    await run();
    assert.match(sent.at(-1)!.body!, /unavailable/);
    await receive("REGISTER wrong");
    await run();
    assert.match(sent.at(-1)!.body!, /unavailable/);
    await receive("REGISTER intake");
    await run();
    const resumedLink = linkSent();
    const resumed = await asWeb(resumedLink);
    assert.equal(resumed.headers?.Location, path);
    assert.equal(cookieOf(resumed.headers), cookie);
    assert.equal((await db.queryOne<{ used_count: number }>("SELECT used_count FROM neo_public_access_tokens WHERE id = $1", [grant.record.id]))?.used_count, 1);
    const resumedPage = await asWeb(path, cookie);
    assert.match(String(resumedPage.body), /value="Ada Bello"/);
    const submission = new URLSearchParams({ csrf: field(String(resumedPage.body), "csrf"), revision: field(String(resumedPage.body), "revision"), action: "submit" });
    const staleAt = new Date(Date.now() - 25 * 60 * 60_000).toISOString();
    await db.execute("UPDATE inbox_events SET occurred_at = $1 WHERE id = $2", [staleAt, starts[0]!.whatsapp_origin_event_id]);
    const beforeConfirmation = sent.length;
    const submits = await Promise.all([asWeb(path, cookie, submission), asWeb(path, cookie, submission)]);
    assert.deepEqual(submits.map((response) => response.status), [303, 303]);
    await db.execute("CREATE SEQUENCE registration_release_attempt");
    await db.execute(`CREATE FUNCTION fail_initial_releases() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF nextval('registration_release_attempt') <= 3 THEN
          RAISE EXCEPTION 'registration release conflict' USING ERRCODE = '40001';
        END IF;
        RETURN NEW;
      END $$`);
    await db.execute(`CREATE TRIGGER reject_release BEFORE UPDATE ON outbox_commands FOR EACH ROW
      WHEN (OLD.domain = 'neo-registration' AND OLD.response_json IS NOT NULL AND NEW.response_json IS NULL)
      EXECUTE FUNCTION fail_initial_releases()`);
    rejection = 429;
    await run();
    await db.execute("DROP TRIGGER reject_release ON outbox_commands");
    assert.deepEqual(await db.query("SELECT last_value::int AS releases FROM registration_release_attempt"), [{ releases: 4 }]);
    const retry = await confirmationFor(path);
    assert.equal(retry?.status, "retry");
    assert.equal(retry?.response_json, null);
    assert.equal(retry?.attempts, 1);
    assert.ok(Date.parse(retry.next_attempt_at) > Date.now() - 500);
    rejection = 503;
    await db.execute("UPDATE outbox_commands SET next_attempt_at = $1 WHERE id = $2", [new Date().toISOString(), retry.id]);
    await run();
    const secondRetry = await confirmationFor(path);
    assert.equal(secondRetry?.status, "retry");
    assert.equal(secondRetry?.response_json, null);
    assert.equal(secondRetry?.attempts, 2);
    rejection = undefined;
    await db.execute("UPDATE outbox_commands SET next_attempt_at = $1 WHERE id = $2", [new Date().toISOString(), retry.id]);
    await run();
    const confirmation = await confirmationFor(path);
    assert.equal(confirmation?.id, retry.id);
    assert.equal(confirmation?.status, "completed");
    assert.equal(confirmation?.attempts, 3);
    assert.equal(sent.length, beforeConfirmation + 3);
    assert.match(sent.at(-1)!.body!, /^We received your registration/);
    assert.equal(sent.at(-1)!.toPhoneNumber, phone);
    assert.deepEqual(sent.at(-1)!.channelAddress, {
      businessAccountId: route.businessAccountId, phoneNumberId: route.phoneNumberId, routeId: route.routeId,
    });
    t.diagnostic("Competing submits queued one confirmation. HTTP 429 and a structured 503 rejection retried that command.");

    let checkoutCalls = 0;
    t.mock.method(globalThis, "fetch", mockProgrammePaystack(() => { checkoutCalls += 1; }, httpOrigin));
    try {
      const payablePage = await asWeb(path, cookie);
      assert.match(payablePage.body, /Start sandbox checkout/);
      const legacy = cookieOf((await asWeb(`${path}/resume?${new URLSearchParams({ status: statusToken! })}`)).headers);
      assert.equal(legacy, cookie.replace(formToken!, "-"));
      const legacyPage = await asWeb(path, legacy);
      assert.equal(legacyPage.status, 200);
      assert.match(legacyPage.body, /Outstanding balance/);
      assert.doesNotMatch(legacyPage.body, /sandbox checkout/i);
      const forged = legacy.replace("=-.", "=" + "a".repeat(43) + ".");
      assert.doesNotMatch((await asWeb(path, forged)).body, /sandbox checkout/i);
      const reopened = await asWeb(initialLink);
      assert.match((await asWeb(path, cookieOf(reopened.headers))).body, /Start sandbox checkout/);
      await receive("STATUS intake");
      await run();
      const placedStatusLink = linkSent();
      const placedStatus = await asWeb(placedStatusLink);
      assert.equal(placedStatus.status, 303);
      const placedStatusCookie = cookieOf(placedStatus.headers);
      assert.ok(!placedStatusCookie.includes(statusToken!), "the read-only cookie must not carry the payment grant");
      const readOnly = await asWeb(path, placedStatusCookie);
      assert.equal(readOnly.status, 200);
      assert.match(readOnly.body, /Outstanding balance<\/dt><dd>NGN 150,000\.00/);
      assert.doesNotMatch(readOnly.body, /sandbox checkout/i);
      const renderedCheckout = payablePage.body.match(/<form method="post" action="[^"]+\/checkout">([\s\S]*?)<\/form>/)?.[1];
      assert.ok(renderedCheckout);
      const checkout = new URLSearchParams(["csrf", "rule", "instalment", "checkout"].map((name) => [name, field(renderedCheckout, name)]));
      assert.equal((await asWeb(`${path}/checkout`, placedStatusCookie, checkout)).status, 403);
      for (const restricted of [legacy, forged]) {
        const proof = JSON.stringify([restricted.slice(restricted.indexOf("=") + 1), checkout.get("rule"), checkout.get("instalment"), checkout.get("checkout")]);
        const csrf = createHmac("sha256", secret).update(JSON.stringify(["neo-portal-csrf", `${path}/checkout`, proof])).digest("base64url");
        checkout.set("csrf", csrf);
        assert.equal((await asWeb(`${path}/checkout`, restricted, checkout)).status, 403);
      }
      assert.equal(checkoutCalls, 0);
      assert.deepEqual(await db.query("SELECT id FROM neo_programme_payment_intents WHERE submission_id = $1", [starts[0]!.submission_id]), []);
      t.diagnostic("147-L209-01: Payment-enabled WhatsApp STATUS shows the balance, denies checkout POST, and creates no reservation.");
    } finally {
      t.mock.restoreAll();
    }


    let gatewayConfirmation: { id: string; recipient: string; callbackData: string } | undefined;
    for (const [index, scenario] of ["stale", "changed address", "unknown", "gateway timeout", "permanent rejection", "stale claim", "missing certification", "completion write", "skipped completion"].entries()) {
      const sender = `+2348014700${String(index + 24).padStart(3, "0")}`;
      const received = await receive("REGISTER intake", sender);
      assert.equal(received.status, 200);
      await run();
      const session = await asWeb(linkSent());
      const scenarioPath = session.headers.Location!;
      const scenarioCookie = cookieOf(session.headers);
      const form = await asWeb(scenarioPath, scenarioCookie);
      const values = new URLSearchParams(answers);
      values.set("csrf", field(form.body, "csrf"));
      values.set("answer.student_details.0.student_identifier", `NEO-ACAD-${sender.slice(-6)}`);
      assert.equal((await asWeb(scenarioPath, scenarioCookie, values)).status, 303);
      const review = await asWeb(scenarioPath, scenarioCookie);
      if (scenario === "stale" || scenario === "changed address" || scenario === "skipped completion") {
        await db.execute("UPDATE inbox_events SET occurred_at = $1 WHERE id = $2", [staleAt, received.inboxEventId]);
      }
      if (scenario === "changed address") {
        httpOrigin = await startServer("replacement-number");
        const replacement = await receive("RESUME intake", sender, {
          channelAddress: { businessAccountId: route.businessAccountId, phoneNumberId: "replacement-number" },
        });
        assert.equal(replacement.status, 200);
        const replaced = await db.queryOne<{ conversation_key: string; payload_json: string }>(
          "SELECT conversation_key, payload_json FROM inbox_events WHERE id = $1", [replacement.inboxEventId]);
        assert.equal(replaced?.conversation_key, `${route.routeId}:${sender}`);
        assert.equal(JSON.parse(replaced!.payload_json).channelRoute.addressId, "replacement-number");
        httpOrigin = await startServer();
      }
      const submit = new URLSearchParams({
        csrf: field(review.body, "csrf"), revision: field(review.body, "revision"), action: "submit",
      });
      assert.equal((await asWeb(scenarioPath, scenarioCookie, submit)).status, 303);
      const deliveriesBefore: number = sent.length;
      const pending = await confirmationFor(scenarioPath);
      assert.ok(pending);
      let replacementClaim: OutboxCommand | undefined;
      if (scenario === "stale claim") {
        beforeTransport = async () => {
          const original = await getOutboxCommand(db, pending.id);
          await db.execute("UPDATE outbox_commands SET lease_expires_at = $1 WHERE id = $2", [staleAt, pending.id]);
          replacementClaim = await claimNextOutboxCommand(db, `worker-${process.pid}`);
          assert.equal(replacementClaim?.id, pending.id);
          assert.notEqual(replacementClaim?.leaseOwner, original.leaseOwner);
        };
      }
      const failCompletion = scenario === "completion write" || scenario === "skipped completion";
      if (failCompletion) {
        await db.execute(`CREATE OR REPLACE FUNCTION fail_registration_completion() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            IF NEW.status = 'completed' AND OLD.status <> 'completed' AND NEW.domain = 'neo-registration'
              THEN RAISE EXCEPTION 'Synthetic registration completion write failure'; END IF;
            RETURN NEW;
          END;
        $$`);
        await db.execute(`CREATE TRIGGER fail_registration_completion BEFORE UPDATE ON outbox_commands
          FOR EACH ROW EXECUTE FUNCTION fail_registration_completion()`);
      }
      requireCertification = scenario === "missing certification";
      echoProofInError = scenario === "unknown";
      rejection = scenario === "permanent rejection" ? 400 : scenario === "gateway timeout" ? 504 : undefined;
      await run();
      beforeTransport = undefined;
      echoProofInError = false;
      rejection = undefined;
      if (failCompletion) await db.execute("DROP TRIGGER fail_registration_completion ON outbox_commands");
      const result = await confirmationFor(scenarioPath);
      assert.ok(result);
      if (scenario === "skipped completion") {
        assert.equal(sent.length, deliveriesBefore);
        assert.equal(result.status, "dead_letter", "A skipped confirmation cannot receive a provider receipt");
        const skipped = await getOutboxCommand(db, result.id);
        assert.equal(skipped.providerReference, undefined);
        assert.equal(skipped.response, undefined);
      } else if (scenario === "completion write") {
        const parked = await getOutboxCommand(db, result.id);
        const providerReference = `test-${deliveriesBefore + 1}`;
        const callbackData = sent.at(-1)?.commandContext?.statusCallbackData;
        assert.equal(parked.status, "reconciling", "F5: accepted send survives a local completion write failure");
        assert.equal(parked.reconciliationStatus, "pending");
        assert.equal(parked.providerReference, providerReference);
        assert.ok(callbackData?.startsWith(`neo-reg:${parked.id}:`));
        assert.equal(await receiveStatus("wrong-reference", sender, callbackData!), 200);
        await run();
        assert.equal((await getOutboxCommand(db, parked.id)).status, "reconciling");
        assert.equal(await receiveStatus(providerReference, sender, callbackData!), 200);
        assert.equal(await receiveStatus(providerReference, sender, callbackData!), 200);
        await run();
        const settled = await getOutboxCommand(db, parked.id);
        assert.equal(settled.status, "completed");
        assert.equal(settled.reconciliationStatus, "succeeded");
        assert.equal(settled.providerReference, providerReference);
        assert.equal(settled.attempts, 1);
        assert.equal(sent.length, deliveriesBefore + 1);
        t.diagnostic("F5: after the mocked send succeeded, a PostgreSQL command settlement failure rolled back completion. The matching signed receipt settled it once.");
      } else if (scenario === "unknown" || scenario === "gateway timeout") {
        assert.equal(result.status, "reconciling");
        const marker = JSON.parse(result.response_json!);
        assert.equal(marker.registrationSendStarted, true);
        assert.match(marker.receiptDigest, /^[a-f0-9]{64}$/);
        assert.equal(sent.length, deliveriesBefore + 1);
        if (scenario === "gateway timeout") {
          const callbackData = sent.at(-1)?.commandContext?.statusCallbackData;
          assert.ok(callbackData);
          gatewayConfirmation = { id: result.id, recipient: sender, callbackData };
        }
        if (scenario === "unknown") {
          // Simulate the persisted marker left by a worker that lost its claim after sending.
          await db.execute("UPDATE outbox_commands SET status = 'processing', lease_expires_at = $1 WHERE id = $2", [staleAt, result.id]);
          await db.execute("UPDATE inbox_events SET occurred_at = $1 WHERE id = $2", [staleAt, received.inboxEventId]);
          await run();
          assert.equal((await confirmationFor(scenarioPath))?.status, "reconciling");
          assert.equal(sent.length, deliveriesBefore + 1);
          const operator = { actorType: "admin", actorId: "synthetic-queue-operator" } as const;
          const providerReference = "wamid.synthetic-registration-acceptance";
          await assert.rejects(replayOutboxCommand(db, result.id, operator), /requires verified provider evidence/);
          await assert.rejects(reconcileProviderCommandSucceeded(db, result.id, {
            providerReference, actor: operator, note: "Unverified reference",
          }), /without matching local/);
          const callbackData = sent.at(-1)?.commandContext?.statusCallbackData;
          assert.ok(callbackData?.startsWith(`neo-reg:${result.id}:`));
          assert.equal(await receiveStatus(providerReference, sender, callbackData!, { signed: false }), 401);
          assert.equal(await receiveStatus(providerReference, sender, callbackData!, { phoneNumberId: "wrong-number" }), 400);
          assert.equal(await receiveStatus(providerReference, phone, callbackData!), 200);
          assert.equal(await receiveStatus(providerReference, sender, `neo-reg:${result.id}:${randomUUID()}`), 200);
          assert.equal(await receiveStatus(providerReference, sender, callbackData!, { status: "failed" }), 200);
          await run();
          assert.equal((await confirmationFor(scenarioPath))?.status, "reconciling");
          assert.equal(await receiveStatus(providerReference, sender, callbackData!), 200);
          await run();
          const reconciled = await getOutboxCommand(db, result.id);
          assert.equal(reconciled.status, "completed");
          assert.equal(reconciled.reconciliationStatus, "succeeded");
          assert.equal(reconciled.providerReference, providerReference);
          assert.equal(await receiveStatus(providerReference, sender, callbackData!), 200);
          assert.equal(await receiveStatus(providerReference, sender, callbackData!, { status: "delivered" }), 200);
          await run();
          const recorded = await db.queryOne<{ completed: number; accepted: number }>(
            `SELECT count(*)::int AS completed, count(*) FILTER (
               WHERE result_json::jsonb->>'outcome' = 'registration_acceptance_recorded'
             )::int AS accepted
             FROM inbox_events WHERE domain = $1 AND event_type = 'whatsapp_status' AND status = 'completed'`,
            [NEO_REGISTRATION_DOMAIN],
          );
          assert.deepEqual(recorded, { completed: 5, accepted: 1 });
          assert.equal(await db.queryOne("SELECT 1 FROM inbox_events WHERE payload_json LIKE $1", [`%${callbackData}%`]), undefined);
          assert.equal((await getOutboxCommand(db, result.id)).attempts, reconciled.attempts);
          assert.equal(sent.length, deliveriesBefore + 1);
          t.diagnostic("A matched signed receipt reconciled the ambiguous send without transport or blind replay.");
        }
      } else if (scenario === "stale claim") {
        assert.ok(replacementClaim);
        const live = await getOutboxCommand(db, result.id);
        assert.equal(live.status, "processing");
        assert.equal(live.leaseOwner, replacementClaim.leaseOwner);
        assert.equal(live.leaseExpiresAt, replacementClaim.leaseExpiresAt);
        assert.equal(result.response_json, null);
        assert.equal(sent.length, deliveriesBefore);
        await db.execute("UPDATE outbox_commands SET lease_expires_at = $1 WHERE id = $2", [staleAt, result.id]);
        await run();
        assert.equal((await confirmationFor(scenarioPath))?.status, "completed");
        assert.equal(sent.length, deliveriesBefore + 1);
      } else if (scenario === "missing certification") {
        assert.equal(result.status, "retry");
        assert.equal(result.response_json, null);
        assert.equal(sent.length, deliveriesBefore);
        const now = new Date().toISOString();
        await recordProviderCertification(db, {
          target: certificationTarget, idempotencyKey: "registration-recovery-test",
          actor: { actorType: "system", actorId: "synthetic-provider-certification" }, startedAt: now, completedAt: now,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          checks: requiredCertificationChecks("whatsapp").map((name) => ({ name, status: "passed", observedAt: now, evidence: { mocked: true } })),
        });
        await db.execute("UPDATE outbox_commands SET next_attempt_at = $1 WHERE id = $2", [now, result.id]);
        await run();
        assert.equal((await confirmationFor(scenarioPath))?.status, "completed");
        assert.equal(sent.length, deliveriesBefore + 1);
      } else if (scenario === "permanent rejection") {
        assert.equal(result.status, "dead_letter");
        assert.equal(result.attempts, 1);
        assert.equal(sent.length, deliveriesBefore + 1);
      } else {
        assert.equal(result.status, "completed");
        assert.deepEqual(JSON.parse(result.response_json!), { superseded: true });
        assert.equal(sent.length, deliveriesBefore);
      }
      requireCertification = false;
      t.diagnostic(`Confirmation outcome checked for ${scenario}.`);
    }

    assert.ok(gatewayConfirmation);
    const firstAttempt = gatewayConfirmation;
    const secondPhone = "+2348014700070";
    const parkOtherReply = async () => {
      const before = sent.length;
      rejection = 504;
      await receive("RESUME intake", secondPhone, {
        channelAddress: { businessAccountId: otherRoute.businessAccountId, phoneNumberId: otherRoute.phoneNumberId },
      });
      await run();
      rejection = undefined;
      const outbound = sent.at(-1);
      const context = outbound?.commandContext;
      assert.ok(context?.statusCallbackData && outbound);
      assert.equal(sent.length, before + 1);
      assert.equal(outbound.channelAddress?.routeId, otherRoute.routeId);
      assert.match(outbound.body!, /unavailable/);
      const command = await getOutboxCommand(db, context.commandId);
      assert.equal(command.tenantId, otherRoute.tenantId);
      assert.equal(command.status, "reconciling");
      return { id: command.id, recipient: secondPhone, callbackData: context.statusCallbackData };
    };
    const secondAttempt = await parkOtherReply();
    const firstReference = "wamid.synthetic-first-receipt";
    const secondReference = "wamid.synthetic-second-receipt";
    const firstStatus = statusEntry(route, firstReference, firstAttempt.recipient, firstAttempt.callbackData);
    const secondStatus = statusEntry(otherRoute, secondReference, secondAttempt.recipient, secondAttempt.callbackData);
    const swapped = metaEnvelope(
      statusEntry(route, secondReference, secondAttempt.recipient, secondAttempt.callbackData),
      statusEntry(otherRoute, firstReference, firstAttempt.recipient, firstAttempt.callbackData),
    );
    const beforeCallbacks = sent.length;
    assert.equal((await postWebhook(swapped)).status, 200);
    await run();
    assert.equal((await getOutboxCommand(db, firstAttempt.id)).status, "reconciling");
    assert.equal((await getOutboxCommand(db, secondAttempt.id)).status, "reconciling");

    const statusRows = (rawBody: string) => db.query<{ tenant_id: string; conversation_key: string; payload_json: string; result_json: string }>(
      `SELECT tenant_id, conversation_key, payload_json, result_json FROM inbox_events
       WHERE event_type = 'whatsapp_status' AND payload_hash = $1 ORDER BY conversation_key`,
      [createHash("sha256").update(rawBody).digest("hex")],
    );
    // An unconfigured receiving number must not suppress later valid addresses.
    const multiAddress = metaEnvelope(metaEntry({ ...route, phoneNumberId: "unknown-number" }, {}), secondStatus, firstStatus);
    assert.equal((await postWebhook(multiAddress, false)).status, 401);
    assert.deepEqual(await statusRows(multiAddress), []);
    assert.equal((await postWebhook(multiAddress)).status, 200, "F6: accept valid receipts after an unconfigured first address");
    assert.equal((await postWebhook(multiAddress)).status, 200);
    await run();
    const rows = await statusRows(multiAddress);
    assert.deepEqual(rows.map(({ tenant_id, conversation_key, payload_json, result_json }) => ({
      tenantId: tenant_id, conversation: conversation_key,
      commands: JSON.parse(payload_json).receipts.map(({ commandId }: { commandId: string }) => commandId),
      accepted: JSON.parse(result_json).accepted,
    })), [
      { tenantId: route.tenantId, conversation: `${route.routeId}:status`, commands: [firstAttempt.id], accepted: 1 },
      { tenantId: otherRoute.tenantId, conversation: `${otherRoute.routeId}:status`, commands: [secondAttempt.id], accepted: 1 },
    ]);
    for (const [attempt, reference] of [[firstAttempt, firstReference], [secondAttempt, secondReference]] as const) {
      const settled = await getOutboxCommand(db, attempt.id);
      assert.equal(settled.status, "completed");
      assert.equal(settled.providerReference, reference);
      assert.equal(settled.attempts, 1);
    }
    assert.equal(sent.length, beforeCallbacks);
    t.diagnostic("F6: a signed status envelope routed both receipts separately. Swapped receipts, an unsigned envelope, and a replay produced no sends or false acceptance.");

    const mixedAttempt = await parkOtherReply();
    const mixedReference = "wamid.synthetic-mixed-receipt";
    const mixed = metaEnvelope(statusEntry(otherRoute, mixedReference, mixedAttempt.recipient, mixedAttempt.callbackData),
      metaEntry(route, { messages: [{ id: "wamid.synthetic-mixed-message", from: phone.slice(1), timestamp: String(Math.floor(Date.now() / 1000)),
        type: "text", text: { body: "STATUS intake" } }] }), firstStatus);
    const beforeMixed = sent.length;
    const mixedResult = await postWebhook(mixed);
    assert.equal(mixedResult.status, 200);
    const mixedDuplicate = await postWebhook(mixed);
    assert.equal(mixedDuplicate.duplicate, true);
    assert.equal(mixedDuplicate.inboxEventId, mixedResult.inboxEventId);
    await run();
    assert.equal((await getOutboxCommand(db, mixedAttempt.id)).status, "completed", "F6: mixed ingress must retain the other tenant's receipt");
    assert.equal((await getOutboxCommand(db, mixedAttempt.id)).providerReference, mixedReference);
    assert.equal((await getOutboxCommand(db, mixedAttempt.id)).attempts, 1);
    assert.deepEqual((await statusRows(mixed)).map((row) => JSON.parse(row.result_json).accepted), [0, 1]);
    const mixedInbox = await db.queryOne<{ tenant_id: string; payload_json: string }>(
      "SELECT tenant_id, payload_json FROM inbox_events WHERE id = $1", [mixedResult.inboxEventId]);
    assert.equal(mixedInbox?.tenant_id, route.tenantId);
    assert.doesNotMatch(mixedInbox!.payload_json, /other-registration|other-account|wamid.synthetic-mixed-receipt/);
    assert.equal(sent.length, beforeMixed + 1);
    assert.equal(sent.at(-1)?.channelAddress?.routeId, route.routeId);
    assert.equal(sent.at(-1)?.toPhoneNumber, phone);
    assert.match(sent.at(-1)!.body!, /^Check your registration status/);
    t.diagnostic("F6: mixed ingress recorded the receipt and handled the inbound message once, using its own tenant and receiving number.");

    await receive("STATUS intake");
    await run();
    const statusLink = linkSent();
    const statusSession = await asWeb(statusLink);
    const statusPage = await asWeb(path, cookieOf(statusSession.headers));
    assert.match(String(statusPage.body), /submitted/);
    assert.doesNotMatch(String(statusPage.body), /Ada Bello/);
    const receipt = await db.queryOne<{ status_grant_id: string; whatsapp_origin_event_id: string }>(
      "SELECT status_grant_id, whatsapp_origin_event_id FROM neo_public_registration_starts WHERE submission_id = $1", [starts[0]!.submission_id],
    );
    assert.equal(receipt?.whatsapp_origin_event_id, starts[0]!.whatsapp_origin_event_id);

    const commandId = proof.split(".")[0]!;
    await db.execute("UPDATE outbox_commands SET created_at = $1 WHERE id = $2", [new Date(Date.now() - 660_000).toISOString(), commandId]);
    assert.equal((await asWeb(initialLink)).status, 404);
    await db.execute("UPDATE neo_public_access_tokens SET expires_at = $1 WHERE id = $2", [new Date(Date.now() - 1000).toISOString(), receipt!.status_grant_id]);
    assert.equal((await asWeb(statusLink)).status, 404);
    await db.execute("UPDATE neo_public_access_tokens SET expires_at = $1 WHERE id = $2", [new Date(Date.now() + 600_000).toISOString(), receipt!.status_grant_id]);
    await revokeNeoPublicAccessToken(db, { ...actor, tokenId: receipt!.status_grant_id });
    assert.equal((await asWeb(statusLink)).status, 404);
    assert.equal((await asWeb(path, cookie)).status, 404);
    await receive("REGISTER intake");
    await run();
    assert.match(sent.at(-1)!.body!, /unavailable/);

    await db.execute("UPDATE neo_public_access_tokens SET expires_at = $1 WHERE id = $2", [new Date(Date.now() - 1000).toISOString(), otherGrant.record.id]);
    await receive("REGISTER expired");
    await run();
    assert.match(sent.at(-1)!.body!, /unavailable/);
    await db.execute("UPDATE neo_public_access_tokens SET expires_at = $1 WHERE id = $2", [new Date(Date.now() + 600_000).toISOString(), otherGrant.record.id]);
    echoProofInError = true;
    await receive("REGISTER other");
    await run();
    const failedLink = linkSent();
    const echoed = failedLink.searchParams.get("handoff");
    assert.equal((await db.queryOne<{status: string}>("SELECT status FROM outbox_commands WHERE id = $1", [echoed?.split(".")[0]]))?.status, "reconciling");
    echoProofInError = false;
    await receive("RESUME other");
    await run();
    const freshLink = linkSent();
    assert.equal(freshLink.pathname, failedLink.pathname);
    assert.notEqual(freshLink.search, failedLink.search);
    assert.equal((await asWeb(freshLink)).status, 303);
    await db.execute(`INSERT INTO neo_billing_plan_versions (id, plan_key, version, display_name, limits)
      VALUES ('starter-v1','starter',1,'Starter','{"messages":1,"automation_runs":1}')`);
    await confirmTestBillingChange(createNeoWorkspaceBilling(db), { ...actor, operationId: "activate", transition: {
      kind: "activate", planVersionId: "starter-v1",
      period: { startsAt: new Date(Date.now() - 60_000).toISOString(), endsAt: new Date(Date.now() + 3_600_000).toISOString() },
    } });
    const beforeLimit = sent.length;
    await receive("RESUME other");
    await run();
    assert.equal(sent.length, beforeLimit + 1);
    const chargedId = sent.at(-1)!.commandContext!.commandId;
    await receive("RESUME other");
    await run();
    assert.equal(sent.length, beforeLimit + 1, "a second reply must not exceed the message limit");
    assert.deepEqual(await db.query("SELECT operation_id FROM neo_billing_usage_events WHERE source='whatsapp_outbox'"), [
      { operation_id: chargedId },
    ]);
    const stored = JSON.stringify(await Promise.all([
      db.query("SELECT payload_json, result_json FROM inbox_events"),
      db.query("SELECT canonical_payload_json, response_json, error_message FROM outbox_commands"),
      db.query("SELECT metadata_json FROM neo_workspace_audit_events"),
    ]));
    for (const credential of [grant.token, otherGrant.token, proof, echoed, formToken, statusToken, pastedCredential, firstAttempt.callbackData, secondAttempt.callbackData, mixedAttempt.callbackData]) {
      assert.ok(credential);
      assert(!stored.includes(credential), "stored data leaked a credential");
    }
  } finally {
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    await db.close();
  }
});
