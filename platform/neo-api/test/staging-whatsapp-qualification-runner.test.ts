import "./support/block-network";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { driveBuyerCheckout, runStagingWhatsAppQualification } from "../scripts/staging-whatsapp-e2e";
import { createAppServer } from "../src/entry/dev-server";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { readEnv } from "../src/shared/env";
import { recordProviderCertification, requiredCertificationChecks, type ProviderCertificationTarget } from "../src/shared/provider-certification";
import { databaseTargetSha256, parseReleaseQualificationEvidence, sha256ReleaseQualificationValue } from "../src/shared/release-qualification";

test("the checkout journey rejects a mock quote for a certified Sendbox target", async () => {
  for (const provider of ["mock", "sendbox"]) {
    const screens: string[] = [];
    const journey = driveBuyerCheckout("synthetic-flow-token", "sendbox", async (request) => {
      screens.push(request.screen ?? request.action);
      const screen = request.action === "INIT" ? "CART" : "REVIEW";
      return { response: { screen, data: screen === "REVIEW" ? { quote_provider: provider } : {} },
        evidence: { action: request.action, responseScreen: screen, status: 200, durationMs: 1, responseDataKeys: [] } };
    });
    if (provider === "mock") await assert.rejects(journey, /quote provider does not match/);
    else assert.equal((await journey).quoteProvider, "sendbox");
    assert.deepEqual(screens, ["INIT", "CART"]);
  }
});

test("the manual qualification runner signs one queued Meta reply after the deployed credential is rotated", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "neo-staging-qualification-"));
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const dbUrl = new URL(process.env.NEO_TEST_POSTGRES_URL!);
    const identity = await db.queryOne<{ database: string; schema: string }>("SELECT current_database() AS database, current_schema() AS schema");
    dbUrl.pathname = `/${identity!.database}`;
    dbUrl.searchParams.set("options", `-c search_path=${identity!.schema}`);
    const expectedDatabase = await databaseTargetSha256(db, dbUrl.href);
    const flowKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const signingKey = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const flowAsset = await readFile("assets/whatsapp-flows/buyer-checkout.json", "utf8");
    const baseUrl = "https://staging.example.test";
    const tester = "+2348000000001";
    const commit = "a".repeat(40);
    const image = `sha256:${"b".repeat(64)}`;
    const evidencePath = join(scratch, "diagnostic.json");
    const stage = {
      APP_ENV: "staging", APP_URL: baseUrl, DATABASE_URL: dbUrl.href,
      AUTH_SESSION_SECRET: "synthetic-qualification-session-secret",
      PROVIDER_CERTIFICATION_ENVIRONMENT: "staging-qualification-fixture",
      APPLICATION_RELEASE: "staging-qualification-fixture", APPLICATION_IMAGE_DIGEST: image,
      PRODUCTION_FORBIDDEN_HOSTS: "production.example.test", PRODUCTION_FORBIDDEN_DB_HOSTS: "db.production.example.test",
      PRODUCTION_FORBIDDEN_WABA_IDS: "10001", PRODUCTION_FORBIDDEN_PHONE_NUMBER_IDS: "20001",
      STAGING_ALLOWED_RECIPIENT_PHONES: tester, CLOSED_BETA_PHONE_NUMBERS: tester,
      AUTOMATED_COMMERCE_WRITES_ENABLED: "true", CLOSED_BETA_PROVIDER_WRITES_ENABLED: "true",
      MOCK_WHATSAPP_PROVIDER: "false", MOCK_AI_PROVIDER: "false", MOCK_PAYMENT_PROVIDER: "false",
      MOCK_LOGISTICS_PROVIDER: "false", MOCK_IDENTITY_PROVIDER: "false", MOCK_NIN_PROVIDER: "false", MOCK_UPLOAD_PROVIDER: "false",
      LOGISTICS_PROVIDER: "manual", NIN_PROVIDER: "disabled", UPLOAD_PROVIDER: "local", UPLOAD_CREDENTIAL_VERSION: "fixture-upload-v1",
      META_APP_SECRET: "synthetic-meta-qualification-app", META_WHATSAPP_WEBHOOK_VERIFY_TOKEN: "synthetic-meta-qualification-verify",
      META_WHATSAPP_ACCESS_TOKEN: "synthetic-meta-qualification-access", META_CREDENTIAL_VERSION: "fixture-meta-v2",
      META_WHATSAPP_BUSINESS_ACCOUNT_ID: "10002", META_WHATSAPP_PHONE_NUMBER_ID: "20002",
      META_WHATSAPP_BUYER_CHECKOUT_FLOW_ID: "30002", META_WHATSAPP_TEST_RECIPIENT_PHONE: tester,
      META_WHATSAPP_FLOW_PRIVATE_KEY: flowKey,
      PAYSTACK_SECRET_KEY: "sk_test_synthetic_staging_qualification", PAYMENT_CREDENTIAL_VERSION: "fixture-payment-v1",
      OPENAI_API_KEY: "synthetic-no-ai-transport",
      RUN_LIVE_INTEGRATION_TESTS: "true",
      WHATSAPP_E2E_BASE_URL: baseUrl, WHATSAPP_E2E_QUALIFICATION_RUN_ID: "019fa68b-dd1c-7ea0-ac72-907cd4b9d527",
      WHATSAPP_E2E_EXPECTED_RELEASE: "staging-qualification-fixture", WHATSAPP_E2E_EXPECTED_COMMIT_SHA: commit,
      WHATSAPP_E2E_EXPECTED_IMAGE_DIGEST: image, WHATSAPP_E2E_EXPECTED_DATABASE_TARGET_SHA256: expectedDatabase,
      WHATSAPP_E2E_QUERY: "Staging trainers", WHATSAPP_E2E_EVIDENCE_PATH: evidencePath, WHATSAPP_E2E_RESET_TEST_CONVERSATION: "true",
      WHATSAPP_E2E_ATTESTATION_PRIVATE_KEY: signingKey, WHATSAPP_E2E_ATTESTATION_KEY_ID: "fixture-signing-key",
      WHATSAPP_E2E_PRODUCTION_WABA_ID: "10001", WHATSAPP_E2E_PRODUCTION_PHONE_NUMBER_ID: "20001", WHATSAPP_E2E_PRODUCTION_FLOW_ID: "30001",
      GITHUB_SHA: commit, GITHUB_REPOSITORY: "r-scheele/Neo", GITHUB_WORKFLOW: "Staging qualification",
      GITHUB_RUN_ID: "40001", GITHUB_RUN_ATTEMPT: "1", GITHUB_JOB: "staging", GITHUB_REF: "refs/heads/programme/neo-core",
    };
    function plannedTarget(version: string): ProviderCertificationTarget {
      const result = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"),
        fileURLToPath(new URL("../scripts/provider-certification.ts", import.meta.url)), "plan"], {
        cwd: scratch, env: { ...stage, META_CREDENTIAL_VERSION: version }, encoding: "utf8", timeout: 8_000,
      });
      assert.equal(result.status, 0, result.stderr);
      return (JSON.parse(result.stdout) as { target: ProviderCertificationTarget }[]).find(({ target }) => target.capability === "whatsapp")!.target;
    }
    const oldTarget = plannedTarget("fixture-meta-v1");
    const newTarget = plannedTarget("fixture-meta-v2");
    assert.match(oldTarget.adapterVersion, /:route-/);
    assert.deepEqual(newTarget, { ...oldTarget, credentialVersion: "fixture-meta-v2" });
    async function certify(target: ProviderCertificationTarget) {
      const observedAt = new Date().toISOString();
      await recordProviderCertification(db, { actor: { actorType: "admin", actorId: "fixture" },
        idempotencyKey: target.credentialVersion, target, startedAt: observedAt, completedAt: observedAt,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        checks: requiredCertificationChecks(target.capability).map((name) => ({ name, status: "passed", evidence: {}, observedAt })),
      });
    }
    await certify(oldTarget);
    const read = readEnv(stage);
    const server = createAppServer({ db, env: { ...read, MOCK_AI_PROVIDER: true } });
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const localFetch = globalThis.fetch;
      async function routeHealth() {
        const response = await localFetch(`${local}/health/providers`);
        assert.equal(response.status, 200);
        const summary = await response.json() as { whatsappRoutes: Array<{ credentialVersion: string; certified: boolean }> };
        assert.equal(summary.whatsappRoutes.length, 1);
        return summary.whatsappRoutes[0];
      }
      const oldHealth = await routeHealth();
      assert.equal(oldHealth.credentialVersion, newTarget.credentialVersion);
      assert.equal(oldHealth.certified, false);
      await certify(newTarget);
      assert.equal((await routeHealth()).certified, true);

      const remoteCalls: string[] = [];
      let sent = 0;
      let failGraph = false;
      t.mock.method(globalThis, "fetch", async (target: string | URL, init?: RequestInit) => {
        const url = new URL(String(target));
        remoteCalls.push(url.pathname);
        if (url.origin === baseUrl) {
          if (url.pathname === "/flow-fixture.json") return new Response(flowAsset);
          return localFetch(new URL(url.pathname + url.search, local), init);
        }
        assert.equal(url.host, "graph.facebook.com");
        if (failGraph) return Response.json({ error: { message: "SYNTHETIC_PRIVATE_UPSTREAM_ERROR" } }, { status: 502 });
        switch (url.pathname) {
          case "/v25.0/10002/phone_numbers": return Response.json({ data: [{ id: "20002" }] });
          case "/v25.0/10002/flows": return Response.json({ data: [{ id: "30002" }] });
          case "/v25.0/30002": return url.searchParams.get("fields")?.startsWith("preview")
            ? Response.json({ preview: { preview_url: `${baseUrl}/preview`, expires_at: new Date(Date.now() + 60_000).toISOString() } })
            : Response.json({ name: "Staging fixture Flow", status: "DRAFT", validation_errors: [] });
          case "/v25.0/30002/assets":
            return Response.json({ data: [{ asset_type: "FLOW_JSON", download_url: `${baseUrl}/flow-fixture.json` }] });
          case "/v25.0/20002/messages": {
            assert.equal(init?.method, "POST");
            const message = JSON.parse(await new Response(init?.body).text());
            assert.equal(message.to, tester.slice(1));
            sent += 1;
            return Response.json({ messages: [{ id: "wamid.staging-fixture" }] });
          }
          default: throw new Error("Unexpected external qualification request.");
        }
      });

      await assert.rejects(runStagingWhatsAppQualification({
        ...stage, WHATSAPP_E2E_EXPECTED_DATABASE_TARGET_SHA256: "0".repeat(64),
      }, commit), /database does not match the protected qualification target/);
      assert.equal(remoteCalls.length, 0);
      assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*)::int AS count FROM chat_sessions"))?.count, 0);

      await assert.rejects(runStagingWhatsAppQualification({
        ...stage, META_CREDENTIAL_VERSION: "fixture-meta-v1",
      }, commit), /deployed whatsapp certification does not match/);
      assert.equal(remoteCalls.includes("/v25.0/10002/phone_numbers"), false);
      await assert.rejects(runStagingWhatsAppQualification({
        ...stage, LOGISTICS_PROVIDER: "sendbox", SENDBOX_API_BASE_URL: "https://sandbox.staging.sendbox.co",
        SENDBOX_API_KEY: "synthetic-sendbox-key", SENDBOX_WEBHOOK_SECRET: "synthetic-sendbox-callback",
        LOGISTICS_CREDENTIAL_VERSION: "fixture-sendbox-v1",
      }, commit), /deployed logistics certification does not match/);
      assert.equal(remoteCalls.includes("/v25.0/10002/phone_numbers"), false);
      assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*)::int AS count FROM chat_sessions"))?.count, 0);

      failGraph = true;
      await assert.rejects(runStagingWhatsAppQualification(stage, commit), (error: unknown) =>
        error instanceof Error && /Meta Graph failed with HTTP 502/.test(error.message)
          && !error.message.includes("SYNTHETIC_PRIVATE_UPSTREAM_ERROR"));
      failGraph = false;
      await runStagingWhatsAppQualification(stage, commit);
      const evidence = JSON.parse(await readFile(evidencePath, "utf8"));
      assert.equal(evidence.payload.promotionEligible, false);
      assert.equal(evidence.payload.target.databaseTargetSha256, expectedDatabase);
      assert.equal(evidence.payload.providerMessageIdSha256, sha256ReleaseQualificationValue("wamid.staging-fixture"));
      assert.equal(evidence.payload.target.providerTargets.find(({ capability }: { capability: string }) => capability === "whatsapp").credentialVersion, newTarget.credentialVersion);
      assert.ok(evidence.payload.unproved.includes("checkout_completion"));
      assert.throws(() => parseReleaseQualificationEvidence(evidence), /Unsupported release qualification evidence version/);
      assert.equal(sent, 1);
      const delivered = await db.queryOne("SELECT status, provider, provider_reference FROM outbox_commands WHERE command_type = 'whatsapp_send'");
      assert.deepEqual(delivered, { status: "completed", provider: "meta", provider_reference: "wamid.staging-fixture" });
      const orders = await db.queryOne<{ count: number }>("SELECT COUNT(*)::int AS count FROM orders");
      assert.equal(orders?.count, 0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    await db.close();
    await rm(scratch, { recursive: true, force: true });
  }
});
