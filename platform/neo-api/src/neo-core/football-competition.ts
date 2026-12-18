import type { NeoApplicationDefinition } from "./application-definition";
import { NEO_FOOTBALL_COMPETITION_EXAMPLE } from "./application-examples";
import type { NeoDocumentRule } from "./document-policy";

export const ABUJA_FOOTBALL_DOCUMENT_RULES: NeoDocumentRule[] = [{
  recordKey: "team",
  fieldKey: "eligibility_letter",
  validityDays: 90,
  retentionDays: 120,
}];

export function abujaFootballCompetitionDefinition(): NeoApplicationDefinition {
  const definition = structuredClone(NEO_FOOTBALL_COMPETITION_EXAMPLE);
  definition.identity = {
    name: "Abuja Football Competition",
    type: "programme",
    slug: "abuja-football-competition",
    description: "Abuja team registration. Register 18 players and provide an eligibility letter. The team fee is NGN 100,000. The organiser must approve each team.",
  };
  const team = definition.records[0]!;
  const form = definition.forms[0]!;
  form.title = definition.identity.name;
  form.description = definition.identity.description;
  form.duplicateFields = ["team_name"];
  form.duplicateParticipantField = "player_identifier";
  team.fields.push({
    key: "eligibility_letter", label: "Team eligibility letter", type: "file_upload",
    required: true, allowedMimeTypes: ["application/pdf"], maxFileSizeBytes: 2_000_000,
  });
  form.sections[0]!.fields.push("eligibility_letter");
  definition.roles = definition.roles.map((role) => role.key === "organiser"
    ? { ...role, permissions: [...role.permissions, "submission.read", "submission.approve"] }
    : role);
  definition.capacity.enforceMaxRecords = true;
  definition.workflow.approvals = [{
    recordKey: team.key,
    requiresVerifiedPayment: true,
    requiredReviewedDocumentFields: ABUJA_FOOTBALL_DOCUMENT_RULES.map(({ fieldKey }) => fieldKey),
    steps: [{ key: "organiser_review", label: "Organiser review", reviewers: [{ roleKey: "organiser" }], requiredApprovals: 1 }],
  }];
  definition.capabilities.find(({ kind }) => kind === "upload")!.required = true;
  definition.pages.push({
    key: "organiser_dashboard",
    title: "Abuja competition dashboard",
    components: [
      { key: "team_search", type: "search_filter", binding: { recordKey: team.key }, columns: ["team_name"] },
      { key: "teams", title: "Teams", type: "record_list", binding: { recordKey: team.key }, columns: ["team_name"] },
      { key: "team_statuses", title: "Team statuses", type: "report", binding: { recordKey: team.key } },
      { key: "decision_queue", title: "Organiser review", type: "approval_card", binding: { workflowStageKey: "submitted" } },
      { key: "payments_summary", title: "Team fees", type: "financial_summary", capability: "payments" },
      { key: "deadline", title: "Registration deadline", type: "calendar" },
    ],
  });
  definition.scheduledActions.push(
    { key: "payment_confirmation", trigger: { type: "on_payment_verified" }, action: { type: "notify", capability: "notifications" } },
    { key: "registration_follow_up", trigger: { type: "after_submission", offsetDays: 1 }, action: { type: "notify", capability: "notifications" } },
    { key: "approval_confirmation", trigger: { type: "on_stage", stageKey: "approved" }, action: { type: "notify", capability: "notifications" } },
  );
  return definition;
}
