import type { AppDatabase } from "../shared/db";
import { compileNeoApplicationDefinition, type NeoApplicationDefinition, type NeoFieldDefinition, type NeoPageComponentDefinition } from "./application-definition";
import { loadNeoApplicationDefinitionVersion, previewNeoApplicationDefinition } from "./application-lifecycle";
import { NeoFormValidationError, projectNeoForm } from "./form-validation";
import { NEO_PAGE_COMPONENT_CONTRACT, type NeoPageComponentType } from "./page-component-contract";
import { PROGRAMME_PAYMENT_EVENT_TOTALS_SQL } from "./programme-payment-balances";
import { resolveNeoPublicAccessToken } from "./public-access";
import { resolveNeoCoreTenantContext } from "./tenant-isolation";
import { createNeoWorkflowEngine } from "./workflow-engine";

type Viewer = { actorUserId: string; workspaceId: string };
type PageRequest = { pageKey: string; offset?: number; search?: string; searchRecord?: string; status?: string };
type Instance = { definition_id: string; version_id: string; name: string; status: string; effective_max_applications: number; closes_at: string | null };
type SummaryItem = { label: string; value: string | number; money?: { minorUnits: string; currency: string }; date?: string };
type Table = { headers: string[]; rows: Array<Array<string | number>>; hasNext: boolean };
type TableRow = { values: string[]; status: string | null };
type ComponentContent =
  | { kind: "text"; text?: string }
  | { kind: "summary"; items: SummaryItem[] }
  | { kind: "table"; table: Table }
  | { kind: "profiles"; table: Table }
  | { kind: "board"; columns: Array<{ label: string; table: Table }> }
  | { kind: "timeline"; entries: Array<{ label: string; at: string }> }
  | { kind: "approvals"; entries: Array<{ label: string; dueAt: string | null }> }
  | { kind: "form"; form: Omit<ReturnType<typeof projectNeoForm>, "pages" | "payments">; uploadsOnly?: boolean }
  | { kind: "navigation"; pages: Array<{ key: string; title: string }> }
  | { kind: "search"; search: string; recordKey: string; statuses?: SummaryItem[]; statusSummaryKeys?: string[] };

export type NeoGeneratedPage = {
  name: string; title: string; description?: string; preview: boolean; offset: number; pageSize: number; search: string; searchRecord?: string;
  paymentReportDefinitionId?: string;
  recordExportDefinitionSlug?: string;
  status?: string;
  canViewChangeHistory?: boolean;
  components: Array<{ key: string; type: NeoPageComponentType; title?: string; content: ComponentContent }>;
};

const PAGE_SIZE = 25;
const PAGE_KEY = /^[a-z][a-z0-9_-]{0,63}$/;

export class NeoGeneratedPageError extends Error {
  constructor(public readonly code: "not_found" | "invalid_page" | "forbidden", message: string) {
    super(message);
    this.name = "NeoGeneratedPageError";
  }
}

function validatePageRequest(input: PageRequest) {
  const offset = input.offset ?? 0;
  const search = input.search?.trim() ?? "";
  if (!PAGE_KEY.test(input.pageKey) || !Number.isInteger(offset) || offset < 0 || offset > 10_000 || search.length > 120
    || (input.searchRecord !== undefined && !PAGE_KEY.test(input.searchRecord))) {
    throw new NeoGeneratedPageError("invalid_page", "The requested page or filter is invalid.");
  }
  return { offset, search, searchRecord: input.searchRecord };
}

function validateRenderedBinding(component: NeoPageComponentDefinition) {
  if (!hasRenderedBinding(component)) {
    throw new NeoGeneratedPageError("invalid_page", "The programme page has an unsupported component binding.");
  }
}

function hasRenderedBinding(component: NeoPageComponentDefinition) {
  const contract = NEO_PAGE_COMPONENT_CONTRACT[component.type];
  return Boolean(contract) && (!contract.binding || Boolean(component.binding?.[contract.binding]));
}

async function readTable(db: AppDatabase, scope: { workspaceId: string; instanceId: string }, recordKey: string, fields: NeoFieldDefinition[],
  offset: number, search: string, searchFields: string[], status?: string): Promise<TableRow[]> {
  if (!fields.length) return [];
  const columns = fields.map(({ key, type, options }) => ({
    key, type, ...(options ? { labels: Object.fromEntries(options.map(({ value, label }) => [value, label])) } : {}),
  }));
  const entries = (data: "::jsonb AS data" | " AS data") => `
       SELECT id, created_at, status, answers_json${data} FROM neo_programme_submissions
       WHERE workspace_id = $1 AND instance_id = $2 AND record_key = $3 AND kind = 'application'
       UNION ALL
       SELECT id, created_at, NULL AS status, data_json${data} FROM neo_records
       WHERE workspace_id = $1 AND instance_id = $2 AND record_type = $3 AND archived_at IS NULL`;
  // A search must format every record to match it. Without one, choose the page first and parse only its rows,
  // once each: MATERIALIZED keeps PostgreSQL from repeating the parse for every cell.
  const source = search ? entries("::jsonb AS data") : `
       SELECT id, created_at, status, data::jsonb AS data FROM (
         SELECT * FROM (${entries(" AS data")}
         ) stored WHERE $9::text IS NULL OR status = $9
         ORDER BY created_at DESC, id LIMIT $6 OFFSET $7
       ) chosen`;
  return await db.query<TableRow>(
    `WITH entries AS ${search ? "" : "MATERIALIZED "}(${source}
     ), fields AS (
       SELECT item->>'key' AS key, item->>'type' AS kind, item->'labels' AS labels, position
       FROM jsonb_array_elements($4::jsonb) WITH ORDINALITY AS column_field(item, position)
     )
     SELECT projected.cells AS "values", entries.status FROM entries
     CROSS JOIN LATERAL (
       SELECT ARRAY_AGG(COALESCE(cell.display, '') ORDER BY fields.position) AS cells,
         COALESCE(BOOL_OR(fields.key = ANY($8::text[]) AND POSITION(LOWER($5) IN LOWER(cell.display)) > 0), FALSE) AS matched
       FROM fields
       CROSS JOIN LATERAL (SELECT entries.data -> fields.key AS raw, entries.data ->> fields.key AS value) input
       CROSS JOIN LATERAL (SELECT CASE
         WHEN fields.kind = 'select' AND jsonb_typeof(input.raw) = 'string' THEN fields.labels ->> input.value
         WHEN fields.kind = 'number' AND jsonb_typeof(input.raw) = 'number' AND LENGTH(input.value) <= 32 THEN input.value
         WHEN fields.kind = 'boolean' AND jsonb_typeof(input.raw) = 'boolean' THEN input.value
         WHEN fields.kind = 'date' AND jsonb_typeof(input.raw) = 'string' AND input.value ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN input.value
         WHEN fields.kind IN ('text', 'identifier') AND jsonb_typeof(input.raw) = 'string'
           AND input.value ~ '^[[:alnum:] .,&''()–-]{1,160}$' AND input.value !~ '[[:alnum:]_-]{28,}'
           THEN input.value
         ELSE NULL
       END AS display) cell
     ) projected
     WHERE ($5 = '' OR projected.matched) AND ($9::text IS NULL OR entries.status = $9)
     ORDER BY created_at DESC, id${search ? " LIMIT $6 OFFSET $7" : ""}`,
    [scope.workspaceId, scope.instanceId, recordKey, JSON.stringify(columns), search, PAGE_SIZE + 1, offset, searchFields, status ?? null],
  );
}

function getForm(definition: NeoApplicationDefinition, component: NeoPageComponentDefinition): ComponentContent {
  try {
    const { pages: _pages, payments: _payments, ...form } = projectNeoForm(definition, component.binding!.formKey!);
    return { kind: "form", form, ...(component.type === "upload" ? { uploadsOnly: true } : {}) };
  } catch (error) {
    if (error instanceof NeoFormValidationError) {
      return { kind: "text", text: "This form needs an updated definition before it can be shown." };
    }
    throw error;
  }
}

function tableColumns(definition: NeoApplicationDefinition, component: NeoPageComponentDefinition) {
  const record = definition.records.find(({ key }) => key === component.binding?.recordKey);
  if (!record) throw new NeoGeneratedPageError("invalid_page", "The component record is unavailable.");
  return (component.columns ?? []).map((key) => record.fields.find((field) => field.key === key)!);
}

function projectRecords(definition: NeoApplicationDefinition, type: NeoPageComponentType, fields: NeoFieldDefinition[],
  records: TableRow[]): ComponentContent {
  const visible = records.slice(0, PAGE_SIZE);
  const table = {
    headers: fields.map(({ label }) => label), rows: visible.map(({ values }) => values), hasNext: records.length > PAGE_SIZE,
  };
  if (type === "customer_profile") return { kind: "profiles", table };
  if (type === "kanban_board") return {
    kind: "board", columns: [
      ...definition.workflow.stages.map(({ kind, label }) => ({ kind: kind as string | null, label })),
      { kind: null, label: "Other records" },
    ].map(({ kind, label }) => ({
      label, table: { ...table, rows: visible.filter(({ status }) => status === kind).map(({ values }) => values) },
    })),
  };
  return { kind: "table", table };
}

export async function loadNeoGeneratedPage(db: AppDatabase, input: Viewer & PageRequest & { instanceId: string }): Promise<NeoGeneratedPage> {
  const options = validatePageRequest(input);
  const { workspaceId, actorUserId, instanceId } = input;
  return await db.transaction(async (tx) => {
    const instance = await tx.queryOne<Instance>(
      `SELECT definition_id, version_id, name, status, effective_max_applications, closes_at FROM neo_programme_instances
       WHERE workspace_id = $1 AND id = $2 FOR SHARE`, [workspaceId, instanceId],
    );
    if (!instance) throw new NeoGeneratedPageError("not_found", "The programme page is unavailable.");
    const member = await tx.queryOne<{ role_id: string }>(
      "SELECT role_id FROM neo_workspace_members WHERE workspace_id = $1 AND user_id = $2 FOR SHARE", [workspaceId, actorUserId],
    );
    if (member) await tx.queryOne("SELECT id FROM neo_workspace_roles WHERE workspace_id = $1 AND id = $2 FOR SHARE", [workspaceId, member.role_id]);
    await tx.queryOne("SELECT id FROM neo_workspaces WHERE id = $1 FOR SHARE", [workspaceId]);
    const { authorization } = await resolveNeoCoreTenantContext(tx, {
      workspaceId, actorUserId, permission: "programme.read", scope: { type: "application", ref: instance.definition_id },
    });
    const { compiled: { definition } } = await loadNeoApplicationDefinitionVersion(tx, { workspaceId, versionId: instance.version_id });
    const visible = (component: NeoPageComponentDefinition) => NEO_PAGE_COMPONENT_CONTRACT[component.type].permissions
      .every((permission) => authorization.permissions.includes(permission));
    const searchControls = definition.pages.find(({ key }) => key === input.pageKey)?.components.filter((component) =>
      component.type === "search_filter" && visible(component),
    ) ?? [];
    const selectedSearch = input.searchRecord
      ? searchControls.find((component) => component.binding?.recordKey === input.searchRecord)
      : searchControls.length === 1 ? searchControls[0] : undefined;
    const status = input.status || undefined;
    if (status && (!selectedSearch || !applicationStatuses(definition, selectedSearch.binding!.recordKey!)?.some(({ value }) => value === status))) {
      throw new NeoGeneratedPageError("invalid_page", "The requested record status is invalid.");
    }
    const pages = definition.pages.filter((page) => {
      const allowed = page.components.filter(visible);
      return allowed.length > 0 && allowed.every(hasRenderedBinding);
    }).map(({ key, title }) => ({ key, title }));
    const page = await projectPage(definition, instance.name, input.pageKey, options, pages, false, visible, async (component) => {
      const binding = component.binding;
      switch (component.type) {
        case "calendar":
          return { kind: "summary", items: instance.closes_at ? [{
            label: "Registration closes", date: instance.closes_at,
            value: new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" })
              .format(new Date(instance.closes_at)) + " UTC",
          }] : [] };
        case "financial_summary": {
          const currency = definition.payments.currency;
          const totals = await tx.queryOne<{ paid: string; refunded: string; net: string }>(
            `SELECT paid::text, refunded::text, (paid - refunded)::text AS net FROM (
               SELECT ${PROGRAMME_PAYMENT_EVENT_TOTALS_SQL}
               FROM neo_programme_payment_events event
               WHERE event.workspace_id = $1 AND event.instance_id = $2 AND event.currency = $3
                 AND event.status IN ('verified', 'refunded')
             ) totals`,
            [workspaceId, instanceId, currency],
          );
          return { kind: "summary", items: [
            amountItem("Verified payments", totals?.paid ?? "0", currency),
            amountItem("Refunds", totals?.refunded ?? "0", currency),
            amountItem("Net received", totals?.net ?? "0", currency),
          ] };
        }
        case "approval_card": {
          const stage = definition.workflow.stages.find(({ key }) => key === binding?.workflowStageKey)!;
          if (stage.kind !== "submitted" && stage.kind !== "under_review") return { kind: "approvals", entries: [] };
          const tasks = await createNeoWorkflowEngine(tx).listReviewQueue({ userId: actorUserId },
            { workspaceId, instanceId, limit: PAGE_SIZE, offset: options.offset, stageKind: stage.kind });
          const policies = definition.workflow.approvals ?? [];
          return { kind: "approvals", entries: tasks.map(({ recordKey, step, dueAt }) => ({
            label: policies.find((policy) => policy.recordKey === recordKey)?.steps.find(({ key }) => key === step)?.label ?? stage.label, dueAt,
          })) };
        }
        case "status_timeline": {
          const entries = await tx.query<{ event: string; created_at: string }>(
            `SELECT history.event, history.created_at FROM neo_workflow_history history
             JOIN neo_workflow_runs run ON run.workspace_id = history.workspace_id AND run.id = history.run_id
             JOIN neo_programme_submissions submission ON submission.workspace_id = run.workspace_id
               AND submission.instance_id = run.instance_id AND submission.id = run.submission_id
             WHERE run.workspace_id = $1 AND run.instance_id = $2 AND submission.record_key = $3
             ORDER BY history.created_at DESC, history.id LIMIT $4 OFFSET $5`,
            [workspaceId, instanceId, binding?.recordKey, PAGE_SIZE, options.offset],
          );
          return { kind: "timeline", entries: entries.map(({ event, created_at }) => ({ label: event, at: created_at })) };
        }
        case "chart": case "status": case "report": {
          const stage = definition.workflow.stages.find((stage) => stage.key === binding?.workflowStageKey);
          const counts = await tx.query<{ status: string; count: number }>(
            `SELECT status, COUNT(*) AS count FROM neo_programme_submissions WHERE workspace_id = $1 AND instance_id = $2
             AND kind = 'application' AND ($3::text IS NULL OR record_key = $3) AND ($4::text IS NULL OR status = $4)
             GROUP BY status`, [workspaceId, instanceId, stage ? null : binding?.recordKey ?? null, stage?.kind ?? null],
          );
          return { kind: "summary", items: (stage ? [stage] : definition.workflow.stages).map(({ label, kind }) => ({
            label, value: counts.find((count) => count.status === kind)?.count ?? 0,
          })) };
        }
        default: {
          const fields = tableColumns(definition, component);
          const recordKey = binding!.recordKey!;
          const searchFields = fields.filter(({ key }) => selectedSearch?.columns?.includes(key)).map(({ key }) => key);
          const search = selectedSearch?.binding?.recordKey === recordKey ? options.search : "";
          const rows = await readTable(tx, input, recordKey, fields, options.offset, search, searchFields,
            selectedSearch?.binding?.recordKey === recordKey ? status : undefined);
          return projectRecords(definition, component.type, fields, rows);
        }
      }
    });
    if (authorization.permissions.includes("submission.read") && authorization.permissions.includes("payment.read")) {
      page.paymentReportDefinitionId = instance.definition_id;
    }
    if (authorization.permissions.includes("programme.manage") && authorization.permissions.includes("submission.read")) {
      page.recordExportDefinitionSlug = definition.identity.slug;
    }
    if (status) {
      page.status = status;
      page.searchRecord = selectedSearch!.binding!.recordKey!;
    }
    if (authorization.owner) page.canViewChangeHistory = true;
    return page;
  });
}

function applicationStatuses(definition: NeoApplicationDefinition, recordKey: string) {
  if (!definition.forms.some((form) => form.recordKey === recordKey)) return undefined;
  return [...new Map(definition.workflow.stages.map(({ label, kind }) => [kind, { label, value: kind }])).values()];
}

export async function previewNeoGeneratedPage(db: AppDatabase, input: Viewer & PageRequest & { definitionId: string }): Promise<NeoGeneratedPage> {
  const options = validatePageRequest(input);
  const { workspaceId, actorUserId, definitionId } = input;
  const draft = await previewNeoApplicationDefinition(db, { workspaceId, actorUserId, definitionId });
  const { definition } = compileNeoApplicationDefinition(JSON.parse(draft.canonicalJson));
  return await projectPage(definition, draft.name, input.pageKey, options, definition.pages.map(({ key, title }) => ({ key, title })), true,
    () => true, async (component) => {
      switch (component.type) {
        case "record_list": case "customer_profile": case "kanban_board":
          return projectRecords(definition, component.type, tableColumns(definition, component), []);
        case "approval_card": return { kind: "approvals", entries: [] };
        case "status_timeline": return { kind: "timeline", entries: [] };
        default: return { kind: "summary", items: [] };
      }
    });
}

export async function loadNeoPublicGeneratedPage(db: AppDatabase, input: {
  workspaceId: string; instanceId: string; pageKey: string; token: string;
} & ({ kind: "registration"; formKey: string } | { kind: "status"; submissionId: string })): Promise<NeoGeneratedPage> {
  const options = validatePageRequest(input);
  const { workspaceId, instanceId } = input;
  return await db.transaction(async (tx) => {
    const access = await resolveNeoPublicAccessToken(tx, {
      workspaceId, token: input.token,
      scopeType: input.kind === "registration" ? "programme" : "submission",
      scopeRef: input.kind === "registration" ? instanceId : input.submissionId,
      requiredCapability: input.kind === "registration" ? "form.submit" : "status.read_own", lockForRead: true,
    });
    const instance = await tx.queryOne<Instance>(
      `SELECT programme.definition_id, programme.version_id, programme.name, programme.status,
              programme.effective_max_applications, programme.closes_at
       FROM neo_programme_instances programme JOIN neo_workspaces workspace ON workspace.id = programme.workspace_id
       WHERE programme.workspace_id = $1 AND programme.id = $2 AND workspace.status = 'active'`, [workspaceId, instanceId],
    );
    if (!instance) throw new NeoGeneratedPageError("not_found", "The programme page is unavailable.");
    const { compiled: { definition } } = await loadNeoApplicationDefinitionVersion(tx, { workspaceId, versionId: instance.version_id });
    const page = definition.pages.find((candidate) => candidate.key === input.pageKey);
    if (!page) throw new NeoGeneratedPageError("not_found", "The programme page is unavailable.");
    if (input.kind === "registration") {
      const matchesForm = (component: NeoPageComponentDefinition) =>
        (component.type === "form" || component.type === "registration") && component.binding?.formKey === input.formKey;
      const registrationTypes = new Set<NeoPageComponentType>(["text", "form", "registration", "payment", "upload"]);
      if (!page.components.some(matchesForm) || page.components.some(({ type }) => !registrationTypes.has(type))
        || instance.status !== "open" || (instance.closes_at && instance.closes_at <= new Date().toISOString())) {
        throw new NeoGeneratedPageError("not_found", "Registration is unavailable.");
      }
      return await projectPage(definition, instance.name, page.key, options, [], false,
        (component) => matchesForm(component) || component.type === "text"
          || (component.type === "payment" && access.capabilities.includes("payment.initiate")),
        async () => ({ kind: "summary", items: [] }),
      );
    }
    const submission = await tx.queryOne<{ status: string }>(
      `SELECT status FROM neo_programme_submissions
       WHERE workspace_id = $1 AND instance_id = $2 AND id = $3 AND kind = 'application'`, [workspaceId, instanceId, input.submissionId],
    );
    if (!submission || !page.components.some((component) => component.type === "status")
      || page.components.some(({ type }) => type !== "text" && type !== "status")) {
      throw new NeoGeneratedPageError("not_found", "The registration status is unavailable.");
    }
    return await projectPage(definition, instance.name, page.key, options, [], false,
      (component) => component.type === "text" || component.type === "status",
      async () => ({
        kind: "summary", items: [{
          label: "Registration status", value: definition.workflow.stages.find(({ kind }) => kind === submission.status)?.label ?? submission.status,
        }],
      }),
    );
  });
}

async function projectPage(
  definition: NeoApplicationDefinition, name: string, key: string, options: { offset: number; search: string; searchRecord?: string },
  pages: Array<{ key: string; title: string }>, preview: boolean, visible: (component: NeoPageComponentDefinition) => boolean,
  readComponent: (component: NeoPageComponentDefinition) => Promise<ComponentContent>,
): Promise<NeoGeneratedPage> {
  const page = definition.pages.find((page) => page.key === key);
  if (!page) throw new NeoGeneratedPageError("not_found", "The programme page is unavailable.");
  const components: NeoGeneratedPage["components"] = [];
  const visibleComponents = page.components.filter(visible);
  for (const component of visibleComponents) {
    validateRenderedBinding(component);
    let content: ComponentContent;
    switch (component.type) {
      case "text": content = { kind: "text" }; break;
      case "navigation": content = { kind: "navigation", pages }; break;
      case "search_filter": {
        const recordKey = component.binding!.recordKey!;
        content = {
          kind: "search", search: options.search, recordKey, statuses: preview ? undefined : applicationStatuses(definition, recordKey),
          statusSummaryKeys: visibleComponents.filter(({ type, binding }) =>
            (type === "status" || type === "chart" || type === "report") && binding?.recordKey === recordKey
          ).map(({ key }) => key),
        };
        break;
      }
      case "form": case "registration": case "upload": content = getForm(definition, component); break;
      case "payment": {
        const rule = definition.payments.rules.find((rule) => rule.key === component.binding?.paymentRuleKey)!;
        content = { kind: "summary", items: (rule.instalments ?? [rule]).map(({ label, amountMinorUnits }) => amountItem(label, String(amountMinorUnits), definition.payments.currency)) };
        break;
      }
      default: content = await readComponent(component);
    }
    components.push({ key: component.key, type: component.type, title: component.title, content });
  }
  if (!components.length) throw new NeoGeneratedPageError("forbidden", "The programme page is unavailable.");
  return { name, title: page.title, description: page.description, preview, ...options, pageSize: PAGE_SIZE, components };
}

function amountItem(label: string, minorUnits: string, currency: string): SummaryItem {
  const amount = BigInt(minorUnits);
  const absolute = amount < 0n ? -amount : amount;
  const sign = amount < 0n ? "-" : "";
  const value = `${currency} ${sign}${(absolute / 100n).toLocaleString("en")}.${(absolute % 100n).toString().padStart(2, "0")}`;
  return { label, value, money: { minorUnits, currency } };
}
