import type { AppDatabase } from "../shared/db";
import type { NeoApplicationDefinition, NeoFieldDefinition } from "./application-definition";
import { NEO_FOOTBALL_COMPETITION_EXAMPLE } from "./application-examples";
import { loadNeoApplicationDefinitionVersion } from "./application-lifecycle";
import type { NeoDocumentRule } from "./document-policy";
import { encodeCsv, NEO_GENERIC_RECORD_ACTIONS, serializeNeoRecordCsvCell } from "./generic-records";
import { NeoTenantIsolationError, resolveNeoCoreTenantContext } from "./tenant-isolation";
import { insertNeoCoreAuditLog } from "./workspace-audit";

export const ABUJA_FOOTBALL_SLUG = "abuja-football-competition";
export const FOOTBALL_DASHBOARD_PAGE = "organiser_dashboard";
const ROSTER_FIELDS = ["team_name", "player_name", "player_age", "player_identifier"];

export const abujaFootballRosterExport = {
  definitionSlug: ABUJA_FOOTBALL_SLUG,
  pageKey: FOOTBALL_DASHBOARD_PAGE,
  path: "roster",
  label: "Export approved team roster (CSV)",
  filename: "approved-team-roster.csv",
  unavailable: "Roster unavailable",
  download: exportAbujaFootballRoster,
};

function rosterFields(definition: NeoApplicationDefinition) {
  if (definition.identity.slug !== ABUJA_FOOTBALL_SLUG) return undefined;
  const team = definition.records.find(({ key }) => key === definition.capacity.recordKey);
  const fields = ROSTER_FIELDS.map((key) => team?.fields.find((field) => field.key === key));
  return fields.every((field): field is NeoFieldDefinition => Boolean(field)) ? fields : undefined;
}

export async function exportAbujaFootballRoster(db: AppDatabase, actor: { actorUserId: string; workspaceId: string; instanceId: string }) {
  const { actorUserId, workspaceId, instanceId } = actor;
  const unavailable = () => new NeoTenantIsolationError("not_found", "The roster is unavailable.");
  return await db.transaction(async (tx) => {
    const instance = await tx.queryOne<{ definition_id: string; version_id: string }>(
      "SELECT definition_id, version_id FROM neo_programme_instances WHERE workspace_id = $1 AND id = $2 FOR SHARE",
      [workspaceId, instanceId],
    );
    if (!instance) throw unavailable();
    const member = await tx.queryOne<{ role_id: string }>(
      "SELECT role_id FROM neo_workspace_members WHERE workspace_id = $1 AND user_id = $2 FOR SHARE", [workspaceId, actorUserId],
    );
    if (member) await tx.queryOne("SELECT id FROM neo_workspace_roles WHERE workspace_id = $1 AND id = $2 FOR SHARE", [workspaceId, member.role_id]);
    await tx.queryOne("SELECT id FROM neo_workspaces WHERE id = $1 FOR SHARE", [workspaceId]);
    const { authorization } = await resolveNeoCoreTenantContext(tx, {
      actorUserId, workspaceId, permission: "programme.manage", scope: { type: "application", ref: instance.definition_id },
    });
    if (!authorization.permissions.includes("submission.read")) throw unavailable();
    const { compiled: { definition } } = await loadNeoApplicationDefinitionVersion(tx, { workspaceId, versionId: instance.version_id });
    const fields = rosterFields(definition);
    if (!fields) throw unavailable();
    const rows = await tx.query<{ team_name: string | null; player: Record<string, unknown> }>(
      `SELECT team.answers_json::jsonb ->> 'team_name' AS team_name, player.answers_json::jsonb AS player
       FROM neo_programme_submissions team
       JOIN neo_programme_submissions player ON player.workspace_id = team.workspace_id AND player.instance_id = team.instance_id
         AND player.parent_submission_id = team.id AND player.kind = 'participant' AND player.status NOT IN ('withdrawn', 'rejected')
       WHERE team.workspace_id = $1 AND team.instance_id = $2 AND team.kind = 'application'
         AND team.record_key = $3 AND team.status = 'approved'
       ORDER BY team_name, team.id, player.participant_index, player.id`,
      [workspaceId, instanceId, definition.capacity.recordKey],
    );
    const csv = encodeCsv([
      fields.map(({ label }) => serializeNeoRecordCsvCell(label, "text")),
      ...rows.map(({ team_name, player }) => fields.map((field, index) =>
        serializeNeoRecordCsvCell(index === 0 ? team_name : player[field.key], field.type))),
    ]);
    await insertNeoCoreAuditLog(tx, workspaceId, {
      actor: { actorType: "user", actorId: actorUserId }, action: NEO_GENERIC_RECORD_ACTIONS.exported,
      entityType: "neo_programme_instance", entityId: instanceId, before: null,
      after: { recordType: definition.capacity.recordKey, rowCount: rows.length, selection: "approved_roster" },
    });
    return csv;
  });
}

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
    slug: ABUJA_FOOTBALL_SLUG,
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
  definition.payments.closeWithRegistration = true;
  definition.workflow.approvals = [{
    recordKey: team.key,
    requiresVerifiedPayment: true,
    requiredReviewedDocumentFields: ABUJA_FOOTBALL_DOCUMENT_RULES.map(({ fieldKey }) => fieldKey),
    steps: [{ key: "organiser_review", label: "Organiser review", reviewers: [{ roleKey: "organiser" }], requiredApprovals: 1 }],
  }];
  definition.capabilities.find(({ kind }) => kind === "upload")!.required = true;
  definition.pages.push({
    key: FOOTBALL_DASHBOARD_PAGE,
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
