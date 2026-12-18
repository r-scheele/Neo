import { createAddress, createMerchant, createUser } from "../../src/commerce/commerce";
import { createSellerAuthChallenge } from "../../src/commerce/seller-auth";
import { NEO_FOOTBALL_COMPETITION_EXAMPLE, NEO_TRAINING_ACADEMY_EXAMPLE } from "../../src/neo-core/application-examples";
import { createNeoApplicationDraft, publishNeoApplicationDefinition } from "../../src/neo-core/application-lifecycle";
import { createProgrammeInstance, createProgrammeSubmission, transitionProgrammeInstanceStatus, transitionProgrammeSubmissionStatus } from "../../src/neo-core/programme-runtime";
import { acceptNeoWorkspaceInvitation, createNeoWorkspaceInvitation } from "../../src/neo-core/membership";
import { createNeoWorkspace } from "../../src/neo-core/workspaces";
import type { AppDatabase } from "../../src/shared/db";

export const editTestEnv = {
  APP_ENV: "test" as const, APP_URL: "http://127.0.0.1:9351", AUTH_SESSION_SECRET: "synthetic-application-edit-secret",
  RUN_LIVE_INTEGRATION_TESTS: false, MOCK_WHATSAPP_PROVIDER: true, MOCK_PAYMENT_PROVIDER: true,
  MOCK_LOGISTICS_PROVIDER: true, MOCK_AI_PROVIDER: true, MOCK_IDENTITY_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true,
};

export function editionFixture() {
  const definition = structuredClone(NEO_FOOTBALL_COMPETITION_EXAMPLE);
  definition.identity.name = "Abuja Youth League";
  definition.scheduledActions = [];
  definition.records[0]!.fields.push(
    { key: "photograph", label: "Photograph", type: "file_upload", required: true, allowedMimeTypes: ["image/jpeg"] },
    { key: "qualification", label: "Qualification", type: "text", required: false },
    { key: "school_details", label: "School details", type: "text", required: false },
    { key: "applicant_type", label: "Applicant type", type: "select", required: false,
      options: [{ label: "Student", value: "student" }, { label: "Coach", value: "coach" }] },
  );
  definition.forms[0]!.sections[0]!.fields.push("photograph", "qualification", "school_details", "applicant_type");
  return definition;
}

export async function syntheticSeller(db: AppDatabase, phoneNumber: string, name: string) {
  const owner = await createUser(db, { phoneNumber, name, roles: ["merchant_owner"] });
  const address = await createAddress(db, {
    userId: owner.id, recipientName: name, phoneNumber, line1: "League office", city: "Abuja", state: "FCT",
  });
  await createMerchant(db, {
    ownerUserId: owner.id, pickupAddressId: address.id, whatsappNumber: phoneNumber,
    businessName: name, category: "services", status: "active", verificationStatus: "verified", kycLevel: "basic",
  });
  return { owner, challenge: () => createSellerAuthChallenge(db, phoneNumber) };
}

export async function seedApplicationEditor(db: AppDatabase) {
  const seller = await syntheticSeller(db, "+2348015100001", "Abuja Youth League");
  const workspace = await createNeoWorkspace(db, { actorUserId: seller.owner.id, name: "Abuja Youth League", environment: "test" });
  const definition = structuredClone(NEO_TRAINING_ACADEMY_EXAMPLE);
  definition.identity.name = "Abuja Training Academy";
  definition.pages[0]!.key = "edit";
  definition.scheduledActions = [];
  const extra = editionFixture().records[0]!.fields.slice(-4);
  definition.records[0]!.fields.push(...extra);
  definition.forms[0]!.sections[0]!.fields.push(...extra.map(({ key }) => key));
  const draft = await createNeoApplicationDraft(db, {
    workspaceId: workspace.id, actorUserId: seller.owner.id, key: "league", name: definition.identity.name, definition,
  });
  const target = { workspaceId: workspace.id, actorUserId: seller.owner.id, definitionId: draft.id };
  const { version } = await publishNeoApplicationDefinition(db, { ...target, expectedDigest: draft.draftDigestSha256 });
  const instance = await createProgrammeInstance(db, { ...target, name: "Abuja Training Academy 2027", key: "league-2027" });
  await transitionProgrammeInstanceStatus(db, {
    workspaceId: workspace.id, actorUserId: seller.owner.id, instanceId: instance.id, to: "open",
  });
  const programme = { workspaceId: workspace.id, actorUserId: seller.owner.id, instanceId: instance.id };
  const addSubmission = async (name: string) => {
    const submission = await createProgrammeSubmission(db, {
      ...programme, kind: "application", answers: { student_name: name, qualification: "Regional qualifier" },
    });
    return transitionProgrammeSubmissionStatus(db, {
      workspaceId: programme.workspaceId, actorUserId: programme.actorUserId, submissionId: submission.id, to: "submitted",
    });
  };
  const submission = await addSubmission("Ada Okafor");
  return { ...seller, target, version, instance, submission, programme, addSubmission, formKey: definition.forms[0]!.key };
}

export async function seedApplicationFinance(db: AppDatabase, { workspaceId, actorUserId }: { workspaceId: string; actorUserId: string }) {
  const reader = await syntheticSeller(db, "+2348015100003", "Academy finance reviewer");
  const invitation = await createNeoWorkspaceInvitation(db, {
    workspaceId, actorUserId, roleKey: "finance", invitedPhoneNumber: reader.owner.phoneNumber,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  await acceptNeoWorkspaceInvitation(db, { actorUserId: reader.owner.id, token: invitation.token });
  return reader;
}
