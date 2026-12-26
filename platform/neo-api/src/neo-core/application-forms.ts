import { createHash, randomUUID } from "node:crypto";

import type { Browser, Page } from "@playwright/test";

import type { AppDatabase } from "../shared/db";
import { createNeoBrowserFixtureRuntime, type NeoBrowserFixtureAdapter } from "./browser-runtime";
import { submissionTarget } from "./opportunity-discovery";
import { lockAvailableParticipant } from "./opportunity-matching";

type Actor = { workspaceId: string; actorUserId: string };
// The owning task resolves `opportunityId` from the catalogue. A request supplies only the packet's binding.
type Scope = Actor & { taskId: string; revision: number; opportunityId: string };
type Provenance = { confidence: "confirmed"; provenance: "participant_confirmed"; sourceEvent: string; version: string };
type Attachment = { name: string; mimeType: string; bytes: Buffer };
type Answer = string | boolean | Attachment;

export type ConfirmedApplicationPacket = {
  scope: Scope;
  expiresAt: number;
  facts: Record<string, (Actor & Provenance & { value: Answer }) | undefined>;
};

type Option = { value: string; label: string };
type Field = {
  name: string;
  label: string;
  kind: "text" | "email" | "tel" | "select-one" | "radio" | "checkbox" | "file";
  required: boolean;
  handling: "routine" | "applicant_only";
  options?: readonly Option[];
  group?: string;
  repeat?: { group: string; index: number };
};
type Reason = "issuer_rejected" | "connection_refused" | "duplicate_attempt" | "approval_changed" | "form_changed" | "unknown_required_field" | "missing_confirmed_fact" | "unsupported_field"
  | "participant_unavailable" | "opportunity_unavailable" | "submission_not_permitted" | "possible_duplicate"
  | "sensitive_declaration" | "login" | "otp" | "captcha" | "assessment";
type Handoff = { status: "human_handoff"; reason: Reason; field?: string };
type Prepared = { field: Field; value: Answer; provenance: Provenance }[];

export type ApplicationPortal = {
  // Registration is server-owned and only used with the loopback fixture runtime.
  version: string;
  formDigest: string;
  fields: readonly Field[];
  handoffs: Readonly<Record<string, Reason>>;
  submitLabel: string;
};

const identifier = (value: unknown): value is string => typeof value === "string" && /^[a-zA-Z0-9_.-]{1,96}$/.test(value);
const hash = (input: string | Buffer) => createHash("sha256").update(input).digest("hex");
const sameActor = (expected: Actor, actual: Actor) =>
  expected.workspaceId === actual.workspaceId && expected.actorUserId === actual.actorUserId;
const factKey = (field: Field) => field.repeat
  ? `${field.repeat.group}.${field.repeat.index}.${field.name}`
  : field.name;
const handoff = (reason: Reason, field?: string): Handoff =>
  ({ status: "human_handoff", reason, ...(field ? { field } : {}) });
export const applicationFormDigest = (html: string, runId: string) =>
  hash(html.replace(`/submit?run=${runId}`, "/submit?run={fixture-run}"));
// Fixture wording only. Keywords cannot establish whether a live form requires a personal declaration.
const personalDeclaration = /declar|certif|attest|penalty|perjury|criminal record|authori[sz]ed to work|signature/i;
const isAttachment = (value: Answer): value is Attachment => typeof value === "object" && value !== null;

function validValue(field: Field, value: Answer): boolean {
  if (field.kind === "checkbox") return typeof value === "boolean" && (!field.required || value);
  if (field.kind === "file") {
    return isAttachment(value) && Buffer.isBuffer(value.bytes) && value.bytes.length > 0 && value.bytes.length <= 64 * 1024
      && /^[\w.-]{1,96}\.pdf$/i.test(value.name) && value.mimeType === "application/pdf";
  }
  if (typeof value !== "string" || !value.trim() || value.length > 500 || /[\r\n\0]/.test(value)) return false;
  if (field.kind === "email") return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
  if (field.kind === "tel") return /^\+[1-9]\d{6,14}$/.test(value);
  return !field.options || field.options.some((option) => option.value === value);
}

function prepare(portal: ApplicationPortal, actor: Actor, packet: ConfirmedApplicationPacket) {
  const entries: Prepared = [];
  for (const field of portal.fields) {
    const key = factKey(field);
    if (field.handling !== "routine" || personalDeclaration.test(field.label)) return handoff("sensitive_declaration", key);
    const fact = Object.hasOwn(packet.facts, key) ? packet.facts[key] : undefined;
    if (!fact || !sameActor(actor, fact) || fact.confidence !== "confirmed" || fact.provenance !== "participant_confirmed"
      || !identifier(fact.sourceEvent) || !identifier(fact.version) || !validValue(field, fact.value)) {
      if (field.required || fact) return handoff("missing_confirmed_fact", key);
      continue;
    }
    const { value, confidence, provenance, sourceEvent, version } = fact;
    entries.push({ field, value: isAttachment(value) ? { ...value, bytes: Buffer.from(value.bytes) } : value,
      provenance: { confidence, provenance, sourceEvent, version } });
  }
  return entries;
}

function reviewValues(entries: Prepared) {
  return entries.map(({ field, value, provenance }) => ({
    field: factKey(field), label: field.label,
    displayValue: isAttachment(value) ? value.name : field.options?.find((option) => option.value === value)?.label ?? value,
    value: isAttachment(value) ? { name: value.name, mimeType: value.mimeType, sha256: hash(value.bytes) } : value,
    ...provenance,
  }));
}

function validatePortal(portal: ApplicationPortal) {
  const names = portal.fields.map(factKey);
  if (!identifier(portal.version) || !/^[a-f0-9]{64}$/.test(portal.formDigest) || !portal.submitLabel.trim() || !names.length || names.length > 32
    || new Set(names).size !== names.length || names.some((name) => !identifier(name))) throw new Error("Invalid application portal mapping.");
  for (const field of portal.fields) {
    if (!field.label.trim() || Object.hasOwn(portal.handoffs, factKey(field))
      || (field.repeat && (!Number.isSafeInteger(field.repeat.index) || field.repeat.index < 0))
      || (field.kind === "radio" && field.group !== field.label)
      || (field.kind === "select-one" || field.kind === "radio") !== Boolean(field.options?.length)
      || field.options?.some(({ value, label }) => !identifier(value) || !label.trim())
      || (field.options && new Set(field.options.map(({ value }) => value)).size !== field.options.length)) {
      throw new Error("Invalid application portal field mapping.");
    }
  }
}

function expectedControls(portal: ApplicationPortal) {
  return portal.fields.flatMap((field) => {
    const base = { name: factKey(field), kind: field.kind, required: field.required, label: field.label,
      disabled: false, altered: false, value: "", group: field.group ?? "", autocomplete: "", options: [] as Option[] };
    if (field.kind === "radio") return field.options!.map(({ label, value }) => ({ ...base, label, value }));
    if (field.kind === "checkbox") return [{ ...base, value: "on" }];
    return [{ ...base, options: [...(field.options ?? [])] }];
  });
}

// Narrow DOM shapes keep browser types out of the backend's global TypeScript libraries.
type BrowserNode = {
  tagName: string;
  textContent: string | null;
  hasAttribute(name: string): boolean;
  getAttribute(name: string): string | null;
  querySelector(selector: string): BrowserNode | null;
  querySelectorAll(selector: string): ArrayLike<BrowserNode>;
  closest(selector: string): BrowserNode | null;
  matches(selector: string): boolean;
};
type BrowserControl = BrowserNode & {
  name?: string;
  type?: string;
  required?: boolean;
  disabled?: boolean;
  checked?: boolean;
  value: string;
  labels?: ArrayLike<BrowserNode>;
  selectedIndex?: number;
  options: ArrayLike<BrowserNode & { value: string; label: string }>;
};
type BrowserForm = {
  elements: ArrayLike<BrowserControl>;
  action: string;
  method: string;
  enctype: string;
  target: string;
  noValidate: boolean;
  checkValidity(): boolean;
};
type BrowserTemplate = { innerHTML: string; content: Pick<BrowserNode, "querySelectorAll"> };

async function inspect(page: Page, portal: ApplicationPortal, submit: string): Promise<Handoff | undefined> {
  if (await page.locator("form").count() !== 1 || await page.locator("iframe, object, embed").count()) return handoff("form_changed");
  const form = page.locator("form");
  const observed = await form.evaluate((node) => {
    const form = node as unknown as BrowserForm;
    const controls = Array.from(form.elements).filter((element) => element.tagName !== "FIELDSET").slice(0, 65).map((item) => {
      const element = item;
      const kind = element.type ?? element.tagName.toLowerCase();
      const select = element.tagName === "SELECT" ? element : null;
      return {
        name: element.name ?? "", kind, required: Boolean(element.required),
        autocomplete: element.getAttribute("autocomplete") ?? "",
        label: (element.getAttribute("aria-label") ?? Array.from(element.labels ?? [], (label) => label.textContent).join(" ")).trim(),
        group: element.closest("fieldset")?.querySelector(":scope > legend")?.textContent?.trim() ?? "",
        disabled: element.matches(":disabled"),
        altered: ["formaction", "formenctype", "formmethod", "formnovalidate", "formtarget", "multiple",
          "readonly", "pattern", "maxlength", "minlength", "min", "max", "step", "hidden", "aria-labelledby",
          "contenteditable", "aria-describedby", "aria-description", "placeholder", "title", "dirname"].some((name) => element.hasAttribute(name))
          || Boolean(element.closest("[hidden], [inert]"))
          || (element.hasAttribute("aria-label") && Boolean(element.labels?.length)
            && element.getAttribute("aria-label")?.trim() !== Array.from(element.labels ?? [], (label) => label.textContent).join(" ").trim())
          || (kind === "checkbox" || kind === "radio" ? element.checked
            : select ? select.selectedIndex !== 0 : Boolean(element.value)),
        value: kind === "checkbox" || kind === "radio" ? element.value : "",
        options: select ? Array.from(select.options).slice(0, 65).map((option) => ({
          value: option.value, label: option.label, ...(option.matches(":disabled") ? { disabled: true } : {}),
        })) : [],
      };
    });
    return { action: form.action, method: form.method, enctype: form.enctype, target: form.target,
      noValidate: form.noValidate, controls };
  });
  for (const control of observed.controls) {
    if (Object.hasOwn(portal.handoffs, control.name)) return handoff(portal.handoffs[control.name]);
    if (control.kind === "password") return handoff("login");
    if (control.autocomplete.split(/\s+/).includes("one-time-code")) return handoff("otp");
  }
  if (observed.action !== submit || observed.method !== "post" || observed.enctype !== "multipart/form-data"
    || observed.target || observed.noValidate) return handoff("form_changed");
  const expected = expectedControls(portal);
  for (const control of observed.controls.filter(({ kind }) => kind !== "submit")) {
    if (!expected.some(({ name }) => name === control.name)) {
      return handoff(control.required ? "unknown_required_field" : "unsupported_field");
    }
    if (!expected.some(({ name, kind }) => name === control.name && kind === control.kind)) return handoff("unsupported_field");
  }
  const buttons = observed.controls.filter(({ kind }) => kind === "submit");
  if (buttons.length !== 1 || buttons[0].name || buttons[0].altered || buttons[0].disabled
    || await form.getByRole("button", { name: portal.submitLabel, exact: true }).count() !== 1) return handoff("form_changed");
  const actual = observed.controls.filter(({ kind }) => kind !== "submit");
  // Compare named properties irrespective of their construction order.
  const shape = ({ name, kind, required, label, group, autocomplete, disabled, altered, value, options }: (typeof actual)[number]) =>
    [name, kind, required, label, group, autocomplete, disabled, altered, value, options];
  if (JSON.stringify(actual.map(shape)) !== JSON.stringify(expected.map(shape))) return handoff("form_changed");
}

async function fill(page: Page, portal: ApplicationPortal, entries: Prepared) {
  const form = page.locator("form");
  const selected = new Set(entries.map(({ field }) => field));
  const omit = portal.fields.filter((field) => !selected.has(field)).map(factKey);
  const values = entries.flatMap(({ field, value }) =>
    field.kind === "select-one" || isAttachment(value) ? [] : [{ name: factKey(field), value }]);
  // The DOM has already matched the registered names, types and accessible labels.
  await form.evaluate((node, { omit, values }) => {
    const controls = Array.from((node as unknown as BrowserForm).elements);
    for (const control of controls) {
      if (!control.name) continue;
      if (omit.includes(control.name)) {
        control.disabled = true;
        continue;
      }
      const answer = values.find(({ name }) => name === control.name);
      if (!answer) continue;
      if (control.type === "radio") control.checked = control.value === answer.value;
      else if (control.type === "checkbox") control.checked = answer.value === true;
      else if (typeof answer.value === "string") control.value = answer.value;
    }
  }, { omit, values });
  for (const { field, value } of entries) {
    const control = form.locator(`[name="${factKey(field)}"]`).and(form.getByLabel(field.label, { exact: true }));
    if (field.kind === "select-one") await control.selectOption({ value: value as string });
    else if (isAttachment(value)) await control.setInputFiles({ name: value.name, mimeType: value.mimeType, buffer: value.bytes });
  }
}

async function matchesPost(body: Buffer, contentType: string, entries: Prepared) {
  if (body.length > 128 * 1024 || !contentType.startsWith("multipart/form-data;")) return false;
  const fields = await new Response(new Uint8Array(body), { headers: { "content-type": contentType } }).formData();
  for (const { field, value } of entries) {
    const key = factKey(field);
    const actual = fields.getAll(key);
    fields.delete(key);
    if (isAttachment(value)) {
      const file = actual[0];
      if (actual.length !== 1 || typeof file === "string" || file.name !== value.name || file.type !== value.mimeType
        || hash(Buffer.from(await file.arrayBuffer())) !== hash(value.bytes)) return false;
    } else if (value === false ? actual.length !== 0 : actual.length !== 1 || actual[0] !== (value === true ? "on" : value)) {
      return false;
    }
  }
  return fields.keys().next().done === true;
}

export function createApplicationFormFixture(db: AppDatabase, config: {
  environment: "local" | "test";
  enabled: () => boolean;
  fixture: { workspaceId: string; origin: string; credentialRef: string };
  portal: ApplicationPortal;
  now?: () => Date;
  // Resolve the current confirmed packet from its owning task, including private attachment bytes.
  loadPacket: (actor: Actor, requestId: string) => Promise<ConfirmedApplicationPacket | undefined>;
  browser: (runId: string) => Promise<Browser>;
  credential: string;
  onHandoff: (actor: Actor, runId: string, result: Handoff) => Promise<void>;
}) {
  config = { ...config, fixture: { ...config.fixture } };
  const portal = structuredClone(config.portal);
  validatePortal(portal);
  const now = () => (config.now?.() ?? new Date()).getTime();
  const binding = (actor: Actor, packet: ConfirmedApplicationPacket) => {
    const { scope, expiresAt } = packet;
    if (!sameActor(actor, scope) || !identifier(scope.taskId) || !identifier(scope.opportunityId) || !Number.isSafeInteger(scope.revision) || scope.revision < 1
      || !Number.isSafeInteger(expiresAt) || expiresAt <= now()) return;
    const entries = prepare(portal, actor, packet);
    if (!Array.isArray(entries)) return entries;
    const values = reviewValues(entries);
    return { entries, values, requestId: hash(JSON.stringify([actor.workspaceId, actor.actorUserId, scope.taskId, scope.revision, scope.opportunityId,
      expiresAt, config.fixture.origin, portal, values])) };
  };
  const locateRun = (id: string) => db.queryOne<{
    request_id: string; actor_user_id: string; steps_used: number; step_limit: number; cost_used: number; cost_limit: number;
  }>(
    "SELECT request_id, actor_user_id, steps_used, step_limit, cost_used, cost_limit FROM neo_browser_runs WHERE workspace_id = $1 AND id = $2",
    [config.fixture.workspaceId, id],
  );
  const attemptForRun = (actor: Actor, id: string) => db.queryOne<{
    packet_binding: string; dispatch_ref: string; issuer_receipt: string | null; rejection: "issuer_rejected" | "connection_refused" | null;
  }>("SELECT packet_binding, dispatch_ref, issuer_receipt, rejection FROM neo_application_attempts WHERE run_id = $1 AND workspace_id = $2 AND actor_user_id = $3",
    [id, actor.workspaceId, actor.actorUserId]);
  const existingAttempt = (actor: Actor, taskId: string) => db.queryOne<{ run_id: string }>(
    "SELECT run_id FROM neo_application_attempts WHERE workspace_id = $1 AND actor_user_id = $2 AND task_id = $3 AND origin = $4 AND rejection IS NULL",
    [actor.workspaceId, actor.actorUserId, taskId, config.fixture.origin],
  );
  /** Returns the keys to fence, or why a person must take over. It repeats in the transaction that reserves the dispatch. */
  async function clearOpportunity(tx: AppDatabase, actor: Actor, opportunityId: string): Promise<string[] | Handoff> {
    if (!await lockAvailableParticipant(tx, actor.actorUserId)) return handoff("participant_unavailable");
    const target = await submissionTarget(tx, opportunityId, now());
    if (!target) return handoff("opportunity_unavailable");
    if (!target.permitted) return handoff("submission_not_permitted");
    // Workspaces and tasks do not matter here: one participant applies to one opening once.
    const prior = await tx.queryOne<{ same: boolean }>(`SELECT COALESCE(opportunity_id = $2, false) AS same FROM neo_application_attempts
        WHERE actor_user_id = $1 AND rejection IS NULL AND (opportunity_id = ANY($3::text[]) OR opportunity_keys && $4::text[])
      UNION ALL SELECT opportunity_id = $2 FROM neo_opportunity_marks
        WHERE participant_id = $1 AND mark = 'applied' AND opportunity_id = ANY($3::text[])
      ORDER BY same DESC LIMIT 1`, [actor.actorUserId, opportunityId, target.related, target.keys]);
    if (prior) return handoff(prior.same ? "duplicate_attempt" : "possible_duplicate");
    return target.keys;
  }
  /** The packet a run was started for, while it is unchanged and its opportunity may still be applied to. */
  async function approvable(actor: Actor, runId: string) {
    await runtime.get(actor, runId);
    const run = await locateRun(runId);
    if (!run) return handoff("approval_changed");
    const packet = await config.loadPacket(actor, run.request_id);
    const prepared = packet && binding(actor, packet);
    if (!packet || !prepared || !("requestId" in prepared) || prepared.requestId !== run.request_id) {
      return prepared && "reason" in prepared ? prepared : handoff("approval_changed");
    }
    const cleared = await clearOpportunity(db, actor, packet.scope.opportunityId);
    return Array.isArray(cleared) ? prepared : cleared;
  }
  const credentialHeaders = { "x-fixture-authorization": config.credential };
  async function readReceipt(actor: Actor, runId: string, response: Response) {
    const attempt = await attemptForRun(actor, runId);
    if (!attempt || attempt.rejection || response.status !== 200 || response.headers.get("content-type") !== "application/json") return false;
    const evidence = await response.json() as { status?: unknown; runId?: unknown; binding?: unknown; dispatchRef?: unknown; issuerReceipt?: unknown } | null;
    if (evidence?.status !== "accepted" || evidence.runId !== runId || evidence.binding !== attempt.packet_binding
      || evidence.dispatchRef !== attempt.dispatch_ref || typeof evidence.issuerReceipt !== "string"
      || !/^[a-f0-9-]{36}$/.test(evidence.issuerReceipt)) return false;
    return evidence.issuerReceipt;
  }

  async function recordReceipt(tx: AppDatabase, actor: Actor, runId: string, receipt: string) {
    const settled = await tx.queryOne(`UPDATE neo_application_attempts SET issuer_receipt = $1
      WHERE run_id = $2 AND workspace_id = $3 AND actor_user_id = $4 AND rejection IS NULL
      AND (issuer_receipt IS NULL OR issuer_receipt = $1) RETURNING run_id`, [receipt, runId, actor.workspaceId, actor.actorUserId]);
    return Boolean(settled);
  }
  const adapter: NeoBrowserFixtureAdapter = {
    async execute({ workspaceId, origin, credentialRef, runId, phase, signal, enabled, request }) {
      if (workspaceId !== config.fixture.workspaceId || origin !== config.fixture.origin
        || credentialRef !== config.fixture.credentialRef) return false;
      const run = await locateRun(runId);
      if (!run) return false;
      const actor = { workspaceId, actorUserId: run.actor_user_id };
      const suffix = `?run=${runId}`;
      const form = `${origin}/form${suffix}`;
      const submit = `${origin}/submit${suffix}`;
      if (phase === "verify") {
        const attempt = await attemptForRun(actor, runId);
        if (!attempt || attempt.rejection) return false;
        const response = await request(`${origin}/receipt${suffix}`, { headers: credentialHeaders });
        const receipt = await readReceipt(actor, runId, response);
        return Boolean(receipt && enabled() && await recordReceipt(db, actor, runId, receipt));
      }

      if (phase === "inspect" && (run.step_limit - run.steps_used < 2 || run.cost_limit - run.cost_used < 3)) return false;
      const report = async (result: Handoff) => {
        if (enabled()) await config.onHandoff(actor, runId, result);
        return false;
      };
      const packet = await config.loadPacket(actor, run.request_id);
      const prepared = packet && binding(actor, packet);
      if (!prepared || !("entries" in prepared)) {
        return report(prepared && "reason" in prepared ? prepared : handoff("missing_confirmed_fact"));
      }
      if (prepared.requestId !== run.request_id) return report(handoff("approval_changed"));

      const browser = await config.browser(runId);
      if (signal.aborted || !enabled()) return false;
      const context = await browser.newContext({ javaScriptEnabled: false, serviceWorkers: "block", acceptDownloads: false });
      const close = () => { void context.close().catch(() => undefined); };
      signal.addEventListener("abort", close, { once: true });
      try {
        if (signal.aborted || !enabled()) return false;
        const page = await context.newPage();
        page.setDefaultTimeout(2_500);
        let armed = false;
        let attempted = false;
        let acknowledged = false;
        let denied = false;
        let formLoaded = false;
        let changedHtml: string | undefined;
        await context.route("**/*", async (route) => {
          const pending = route.request();
          try {
            if (!enabled() || pending.frame() !== page.mainFrame() || !pending.isNavigationRequest()) throw new Error();
            if (!formLoaded && pending.url() === form && pending.method() === "GET") {
              formLoaded = true;
              const response = await request(form, { headers: credentialHeaders });
              const html = await response.text();
              if (response.ok && applicationFormDigest(html, runId) !== portal.formDigest) changedHtml = html;
              // Only the registered document is rendered. Strip all portal-supplied response headers.
              await route.fulfill({ status: response.status, contentType: "text/html; charset=utf-8",
                headers: { "content-security-policy": "default-src 'none'; form-action 'self'; base-uri 'none'" },
                body: response.ok && changedHtml === undefined ? html : "" });
              return;
            }
            if (!armed || attempted || pending.url() !== submit || pending.method() !== "POST") throw new Error();
            attempted = true;
            const body = pending.postDataBuffer();
            const contentType = pending.headers()["content-type"] ?? "";
            if (!body || !await matchesPost(body, contentType, prepared.entries)) throw new Error();
            // Recheck approval inputs after the browser has serialized the exact outgoing body.
            const current = await config.loadPacket(actor, run.request_id);
            const fresh = current && binding(actor, current);
            if (!fresh || !("requestId" in fresh) || fresh.requestId !== run.request_id) {
              await report(fresh && "reason" in fresh ? fresh : handoff("approval_changed"));
              throw new Error();
            }
            if (!enabled() || !current) throw new Error();
            const dispatchRef = randomUUID();
            let refused = undefined as Reason | undefined;
            const rejectAttempt = async (reason: "issuer_rejected" | "connection_refused") => {
              await db.execute("UPDATE neo_application_attempts SET rejection = $1 WHERE run_id = $2 AND dispatch_ref = $3",
                [reason, runId, dispatchRef]);
              await report(handoff(reason));
            };
            let response: Response;
            try {
              response = await request(submit, { method: "POST",
                headers: { ...credentialHeaders, accept: `application/neo-${run.request_id}.${dispatchRef}`, "content-type": contentType },
                body: new Uint8Array(body),
                reserveSubmit: async (tx) => {
                  // Two records of one opening have no common row, so one participant's reservations take turns.
                  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`neo-application:${actor.actorUserId}`]);
                  const cleared = await clearOpportunity(tx, actor, current.scope.opportunityId);
                  if (!Array.isArray(cleared)) {
                    refused = cleared.reason;
                    return false;
                  }
                  const sentAt = now();
                  const reserved = await tx.queryOne(`INSERT INTO neo_application_attempts
                    (run_id, workspace_id, actor_user_id, task_id, origin, packet_binding, dispatch_ref, dispatched_at_ms, next_receipt_check_ms, opportunity_id, opportunity_keys)
                    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8, $9, $10) ON CONFLICT DO NOTHING RETURNING run_id`,
                    [runId, actor.workspaceId, actor.actorUserId, current.scope.taskId, origin, run.request_id, dispatchRef, sentAt,
                      current.scope.opportunityId, cleared]);
                  if (!reserved) refused = "duplicate_attempt";
                  return Boolean(reserved);
                },
                submitNotSent: async (reason) => {
                  if (reason === "connection_refused") await rejectAttempt(reason);
                  else await db.execute("DELETE FROM neo_application_attempts WHERE run_id = $1 AND dispatch_ref = $2", [runId, dispatchRef]);
                },
              });
            } catch (error) {
              if (refused) await report(handoff(refused));
              throw error;
            }
            if (response.status === 422 && response.headers.get("content-type") === "application/json") {
              const evidence = await response.json() as { status?: string; dispatchRef?: string } | null;
              if (evidence?.status === "rejected" && evidence.dispatchRef === dispatchRef) await rejectAttempt("issuer_rejected");
            }
            acknowledged = response.ok;
            await route.fulfill({ status: response.status, body: "" });
          } catch {
            denied = true;
            await route.abort().catch(() => undefined);
          }
        });
        const response = await page.goto(form, { waitUntil: "domcontentloaded" });
        if (!response?.ok()) return false;
        if (changedHtml !== undefined) {
          // A detached template is inert. Inspect changed controls only to classify the handoff.
          const controls = await page.evaluate((html) => {
            const { document } = globalThis as unknown as { document: { createElement(tagName: string): BrowserTemplate } };
            const template = document.createElement("template");
            template.innerHTML = html;
            return Array.from(template.content.querySelectorAll("input, select, textarea, button")).slice(0, 65).map((node) => ({
              name: node.getAttribute("name") ?? "", kind: node.getAttribute("type") ?? node.tagName.toLowerCase(),
              required: node.hasAttribute("required"), autocomplete: node.getAttribute("autocomplete") ?? "",
            }));
          }, changedHtml);
          for (const control of controls) {
            if (Object.hasOwn(portal.handoffs, control.name)) return report(handoff(portal.handoffs[control.name]));
            if (control.kind === "password") return report(handoff("login"));
            if (control.autocomplete.split(/\s+/).includes("one-time-code")) return report(handoff("otp"));
            const field = portal.fields.find((field) => factKey(field) === control.name);
            if (!field && control.name && control.required) return report(handoff("unknown_required_field"));
            if (field && control.kind === "textarea") return report(handoff("unsupported_field"));
          }
          return report(handoff("form_changed"));
        }
        if (denied) return report(handoff("form_changed"));
        const problem = await inspect(page, portal, submit);
        if (problem) return report(problem);
        if (phase === "inspect") return enabled() && !denied;
        await fill(page, portal, prepared.entries);
        const valid = await page.locator("form").evaluate((node) => (node as unknown as BrowserForm).checkValidity());
        if (!valid) return report(handoff("missing_confirmed_fact"));
        armed = true;
        await page.locator("form").getByRole("button", { name: portal.submitLabel, exact: true }).click();
        return enabled() && acknowledged && !denied;
      } finally {
        signal.removeEventListener("abort", close);
        await context.close().catch(() => undefined);
      }
    },
  };
  const runtime = createNeoBrowserFixtureRuntime(db, { ...config, adapter, applicationReceipts: true });

  async function viewRun(actor: Actor, run: Awaited<ReturnType<typeof runtime.get>>) {
    const attempt = await attemptForRun(actor, run.id);
    if (attempt?.issuer_receipt) return { ...run, status: "verified" as const, receipt: run.id, issuerReceipt: attempt.issuer_receipt, failure: null };
    if (attempt?.rejection) return { ...run, status: "rejected" as const, failure: attempt.rejection };
    if (attempt) return { ...run, status: "pending_verification" as const };
    return run.failure === "submit_uncertain" ? { ...run, failure: "fixture_unverified" } : run;
  }

  return {
    async start(actor: Actor, requestId: string) {
      if (!/^[a-f0-9]{64}$/.test(requestId)) return handoff("missing_confirmed_fact");
      const packet = await config.loadPacket(actor, requestId);
      const prepared = packet && binding(actor, packet);
      if (!prepared || !("requestId" in prepared) || prepared.requestId !== requestId) {
        return prepared && "reason" in prepared ? prepared : handoff("missing_confirmed_fact");
      }
      if (!packet) return handoff("missing_confirmed_fact");
      const previous = await existingAttempt(actor, packet.scope.taskId);
      if (previous) {
        const existing = await runtime.get(actor, previous.run_id);
        const bound = await locateRun(existing.id);
        return bound?.request_id === requestId ? viewRun(actor, existing) : handoff("duplicate_attempt");
      }
      const cleared = await clearOpportunity(db, actor, packet.scope.opportunityId);
      if (!Array.isArray(cleared)) return cleared;
      const run = await runtime.start(actor, { requestId, origin: config.fixture.origin, credentialRef: config.fixture.credentialRef,
        stepLimit: 4, costLimit: 5, timeLimitMs: 120_000 });
      return viewRun(actor, run);
    },
    // The owner calls this before storing a server-resolved packet under its exact binding.
    packetBinding(actor: Actor, packet: ConfirmedApplicationPacket) {
      const result = binding(actor, packet);
      return result && "requestId" in result ? result.requestId : result ?? handoff("missing_confirmed_fact");
    },
    async preview(actor: Actor, runId: string, sessionId: string) {
      const prepared = await approvable(actor, runId);
      if ("reason" in prepared) return prepared;
      const review = await runtime.preview(actor, runId, sessionId);
      const fields = prepared.values.map((field, index) => prepared.entries[index].field.options
        ? { ...field, value: field.displayValue }
        : field);
      return { ...review, destination: `${config.fixture.origin}/submit?run=${runId}`, fields };
    },
    async confirm(actor: Actor, runId: string, input: Parameters<typeof runtime.confirm>[2]) {
      const prepared = await approvable(actor, runId);
      return "reason" in prepared ? prepared : await runtime.confirm(actor, runId, input);
    },
    get: async (actor: Actor, id: string) => viewRun(actor, await runtime.get(actor, id)),
    async reconcile(actor: Actor, id: string) {
      const run = await runtime.get(actor, id);
      const attempt = await attemptForRun(actor, id);
      if (!attempt || attempt.issuer_receipt || attempt.rejection || !["blocked", "stopped"].includes(run.status)
        || !config.enabled() || (config.environment !== "test" && config.environment !== "local")) return false;
      const checkedAt = now();
      // Receipt-only checks can run for 24 hours. Start at one minute and cap backoff at one hour.
      const reserved = await db.queryOne<{ dispatched_at_ms: string }>(`UPDATE neo_application_attempts
        SET receipt_checks = receipt_checks + 1,
            next_receipt_check_ms = $4::bigint + LEAST(3600000, 60000 * (1 << LEAST(receipt_checks, 6)))
        WHERE run_id = $1 AND workspace_id = $2 AND actor_user_id = $3 AND issuer_receipt IS NULL AND rejection IS NULL
        AND receipt_checks < 32 AND next_receipt_check_ms <= $4::bigint AND dispatched_at_ms + 86400000 > $4::bigint RETURNING dispatched_at_ms`,
        [id, actor.workspaceId, actor.actorUserId, checkedAt]);
      const expires = reserved ? Number(reserved.dispatched_at_ms) + 86_400_000 : checkedAt;
      const windowMs = Math.min(4_000, expires - now());
      if (!reserved || !config.enabled() || windowMs <= 0) return false;
      // The runtime constructor validates this exact loopback origin.
      try {
        const response = await fetch(`${config.fixture.origin}/receipt?run=${id}`, {
          headers: credentialHeaders, redirect: "manual", signal: AbortSignal.timeout(windowMs),
        });
        if (!response.body) return false;
        const parts: Uint8Array[] = [];
        let bytes = 0;
        for await (const part of response.body) {
          bytes += part.length;
          if (bytes > 64 * 1024) return false;
          parts.push(part);
        }
        const receipt = await readReceipt(actor, id, new Response(new Uint8Array(Buffer.concat(parts, bytes)),
          { status: response.status, headers: response.headers }));
        if (!receipt || now() >= expires) return false;
        return await runtime.reconcileReceipt(actor, id, (tx) => recordReceipt(tx, actor, id, receipt));
      } catch {
        return false;
      }
    },
    stop: runtime.stop,
    browserStep: runtime.browserStep,
  };
}
