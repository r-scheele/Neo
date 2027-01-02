import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";

import { createUser } from "../src/commerce/commerce";
import { createAppServer } from "../src/entry/dev-server";
import type { NeoApplicationDefinition, NeoScheduledActionDefinition } from "../src/neo-core/application-definition";
import { NEO_TRAINING_ACADEMY_EXAMPLE } from "../src/neo-core/application-examples";
import { createNeoApplicationDraft, previewNeoApplicationDefinition, publishNeoApplicationDefinition } from "../src/neo-core/application-lifecycle";
import { createPublicNeoFormDraft, savePublicNeoFormDraft, submitPublicNeoFormDraft } from "../src/neo-core/form-drafts";
import { createProgrammeInstance, transitionProgrammeInstanceStatus } from "../src/neo-core/programme-runtime";
import { issueNeoPublicAccessToken } from "../src/neo-core/public-access";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import type { AppDatabase } from "../src/shared/db";
import type { Observability } from "../src/shared/observability";
import type { RuntimeEnv } from "../src/shared/env";

const sessionSecret = "synthetic-public-payment-session-secret";
export const programmeSandboxSecret = "sk_test_synthetic_public_payment_fixture";
export const sandboxUrl = "https://checkout.paystack.com/synthetic-programme-checkout";

export async function seedPublicProgrammePayment(
  db: AppDatabase, customise?: NeoScheduledActionDefinition | ((definition: NeoApplicationDefinition) => void),
) {
  const user = await createUser(db, { phoneNumber: "+2348014700062", name: "Academy Registrar", roles: ["merchant_owner"] });
  const workspace = await createNeoWorkspace(db, { actorUserId: user.id, name: "Riverside Training Academy", environment: "test" });
  const actor = { workspaceId: workspace.id, actorUserId: user.id };
  const definition = structuredClone(NEO_TRAINING_ACADEMY_EXAMPLE);
  definition.capacity.maxRecords = 1;
  if (typeof customise === "function") customise(definition);
  else if (customise) definition.scheduledActions.push(customise);
  const draft = await createNeoApplicationDraft(db, { ...actor, key: "intake", name: "Training intake", definition });
  const application = { ...actor, definitionId: draft.id };
  const preview = await previewNeoApplicationDefinition(db, application);
  await publishNeoApplicationDefinition(db, { ...application, expectedDigest: preview.digestSha256 });
  const intake = await createProgrammeInstance(db, { ...application, key: "intake", name: "Training intake" });
  const other = await createProgrammeInstance(db, { ...application, key: "other", name: "Other intake" });
  const programme = { ...actor, instanceId: intake.id };
  await transitionProgrammeInstanceStatus(db, { ...programme, to: "open" });
  const expiresAt = new Date(Date.now() + 120_000).toISOString();
  const join = await issueNeoPublicAccessToken(db, {
    ...actor, scopeType: "programme", scopeRef: intake.id, capabilities: ["form.submit", "payment.initiate"], expiresAt,
  });
  async function applicant(number: number, submit: boolean) {
    const draft = await createPublicNeoFormDraft(db, {
      ...programme, token: join.token, operationKey: randomUUID(), secret: sessionSecret, pageKey: "enrolment", formKey: "student_registration",
    });
    const scope = { ...programme, submissionId: draft.submissionId, token: draft.formToken };
    const saved = await savePublicNeoFormDraft(db, {
      ...scope, expectedRevision: 1, answers: { student_details: {
        student_name: number === 1 ? "Tomi Ade" : "Ada Bello",
        guardian_phone: `+234801470010${number}`, student_identifier: `NEO-ACAD-00010${number}`, programme: "senior",
      } },
    });
    const submitDraft = () => submitPublicNeoFormDraft(db, { ...scope, expectedRevision: saved.revision });
    if (submit) await submitDraft();
    const path = `/register/${workspace.id}/${intake.id}/draft/${draft.submissionId}`;
    const resume = (status = draft.statusToken, route = path) => `${route}/resume?${new URLSearchParams({ status })}`;
    return { ...scope, ...draft, path, resume, submitDraft };
  }
  return { actor, programme, other, expiresAt, applicant };
}

export function publicProgrammePaymentServer(db: AppDatabase, env: Partial<RuntimeEnv> = {}, observability?: Observability) {
  return createAppServer({ db, observability, env: {
    APP_ENV: "test", APP_URL: "http://127.0.0.1", AUTH_SESSION_SECRET: sessionSecret, PROCESS_ROLE: "web",
    RUN_LIVE_INTEGRATION_TESTS: false, MOCK_WHATSAPP_PROVIDER: true, MOCK_PAYMENT_PROVIDER: true,
    MOCK_LOGISTICS_PROVIDER: true, MOCK_AI_PROVIDER: true, MOCK_IDENTITY_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true,
    PAYSTACK_SECRET_KEY: programmeSandboxSecret, ...env,
  } });
}

export function mockProgrammePaystack(onInitialize: (details: {
  amount: number; currency: string; reference: string; metadata: { orderId: string; orderNumber: string };
}) => void, localOrigin: string): typeof fetch {
  const localFetch = globalThis.fetch;
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin === localOrigin) return await localFetch(input, init);
    assert.equal(url.href, "https://api.paystack.co/transaction/initialize");
    assert.equal(init?.method, "POST");
    assert.equal(new Headers(init.headers).get("authorization"), `Bearer ${programmeSandboxSecret}`);
    const details = JSON.parse(await new Response(init.body).text());
    onInitialize(details);
    return Response.json({ status: true, data: { reference: details.reference, authorization_url: sandboxUrl } });
  };
}

export function signedProgrammeCapture(intent: { id: string; provider_reference: string; amount_minor_units: number; currency: string }, id = 14701) {
  const body = JSON.stringify({ event: "charge.success", data: {
    id, reference: intent.provider_reference, status: "success", amount: intent.amount_minor_units, currency: intent.currency,
    paid_at: new Date().toISOString(), metadata: { orderId: intent.id, orderNumber: intent.provider_reference },
  } });
  return { body, signature: createHmac("sha512", programmeSandboxSecret).update(body).digest("hex") };
}
