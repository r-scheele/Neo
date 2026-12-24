/// <reference lib="dom" />

import { createHash } from "node:crypto";

import type { Browser, Page } from "@playwright/test";

import type { AppDatabase } from "../shared/db";
import { createNeoBrowserFixtureRuntime, type NeoBrowserFixtureAdapter } from "./browser-runtime";

type Actor = { workspaceId: string; actorUserId: string };
type Scope = Actor & { taskId: string; revision: number };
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
  options?: readonly Option[];
  group?: string;
  repeat?: { group: "employment" | "education"; index: number };
};
type Reason = "approval_changed" | "form_changed" | "unknown_required_field" | "missing_confirmed_fact" | "unsupported_field"
  | "sensitive_declaration" | "login" | "otp" | "captcha" | "assessment";
type Handoff = { status: "human_handoff"; reason: Reason; field?: string };
type Prepared = { field: Field; value: Answer; provenance: Provenance }[];

export type ApplicationPortal = {
  // Registration is server-owned and only used with the loopback fixture runtime.
  version: string;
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
    value: isAttachment(value) ? { name: value.name, mimeType: value.mimeType, sha256: hash(value.bytes) } : value,
    ...provenance,
  }));
}

function validatePortal(portal: ApplicationPortal) {
  const names = portal.fields.map(factKey);
  if (!identifier(portal.version) || !portal.submitLabel.trim() || !names.length || names.length > 32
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

async function inspect(page: Page, portal: ApplicationPortal, submit: string): Promise<Handoff | undefined> {
  if (await page.locator("form").count() !== 1 || await page.locator("iframe, object, embed").count()) return handoff("form_changed");
  const form = page.locator("form");
  const observed = await form.evaluate((node) => {
    const form = node as HTMLFormElement;
    const controls = Array.from(form.elements).filter((element) => element.tagName !== "FIELDSET").slice(0, 65).map((item) => {
      const element = item as HTMLInputElement;
      const kind = element.type ?? element.tagName.toLowerCase();
      const select = element instanceof HTMLSelectElement ? element : null;
      return {
        name: element.name ?? "", kind, required: Boolean(element.required),
        autocomplete: element.getAttribute("autocomplete") ?? "",
        label: (element.getAttribute("aria-label") ?? Array.from(element.labels ?? [], (label) => label.textContent).join(" ")).trim(),
        group: element.closest("fieldset")?.querySelector(":scope > legend")?.textContent?.trim() ?? "",
        disabled: element.matches(":disabled"),
        altered: ["formaction", "formenctype", "formmethod", "formnovalidate", "formtarget", "multiple",
          "readonly", "pattern", "maxlength", "minlength", "min", "max", "step", "hidden", "aria-labelledby",
          "contenteditable", "aria-describedby", "aria-description"].some((name) => element.hasAttribute(name))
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
  for (const field of portal.fields.filter((field) => !selected.has(field))) {
    await form.locator(`[name="${factKey(field)}"]`).evaluateAll((nodes) => {
      for (const node of nodes) (node as HTMLInputElement).disabled = true;
    });
  }
  for (const { field, value } of entries) {
    const label = field.kind === "radio" ? field.options!.find((option) => option.value === value)!.label : field.label;
    const control = form.locator(`[name="${factKey(field)}"]`).and(form.getByLabel(label, { exact: true }));
    if (field.kind === "radio") await control.check();
    else if (field.kind === "checkbox") await control.setChecked(value === true);
    else if (field.kind === "select-one") await control.selectOption(value as string);
    else if (isAttachment(value)) await control.setInputFiles({ name: value.name, mimeType: value.mimeType, buffer: value.bytes });
    else await control.fill(value as string);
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
  const portal = structuredClone(config.portal);
  validatePortal(portal);
  const now = () => (config.now?.() ?? new Date()).getTime();
  const binding = (actor: Actor, packet: ConfirmedApplicationPacket) => {
    const { scope, expiresAt } = packet;
    if (!sameActor(actor, scope) || !identifier(scope.taskId) || !Number.isSafeInteger(scope.revision) || scope.revision < 1
      || !Number.isSafeInteger(expiresAt) || expiresAt <= now()) return;
    const entries = prepare(portal, actor, packet);
    if (!Array.isArray(entries)) return entries;
    const values = reviewValues(entries);
    return { entries, values, requestId: hash(JSON.stringify([actor.workspaceId, actor.actorUserId, scope.taskId, scope.revision,
      expiresAt, config.fixture.origin, portal, values])) };
  };
  const locateRun = (id: string) => db.queryOne<{ request_id: string; actor_user_id: string }>(
    "SELECT request_id, actor_user_id FROM neo_browser_runs WHERE workspace_id = $1 AND id = $2",
    [config.fixture.workspaceId, id],
  );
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
      const headers = { "x-fixture-authorization": config.credential, accept: `application/neo-${run.request_id}` };
      if (phase === "verify") {
        const response = await request(`${origin}/receipt${suffix}`, { headers });
        if (response.status !== 200 || response.headers.get("content-type") !== "application/json") return false;
        const evidence = await response.json() as { status?: unknown; runId?: unknown; binding?: unknown } | null;
        return evidence?.status === "accepted" && evidence.runId === runId && evidence.binding === run.request_id;
      }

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
        await context.route("**/*", async (route) => {
          const pending = route.request();
          try {
            if (!enabled() || pending.frame() !== page.mainFrame() || !pending.isNavigationRequest()) throw new Error();
            if (!formLoaded && pending.url() === form && pending.method() === "GET") {
              formLoaded = true;
              const response = await request(form, { headers });
              await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers),
                body: Buffer.from(await response.arrayBuffer()) });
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
            const response = await request(submit, { method: "POST", headers: { ...headers, "content-type": contentType },
              body: new Uint8Array(body) });
            acknowledged = response.ok;
            await route.fulfill({ status: response.status, body: "" });
          } catch {
            denied = true;
            await route.abort().catch(() => undefined);
          }
        });
        const response = await page.goto(form, { waitUntil: "domcontentloaded" });
        if (!response?.ok() || denied) return false;
        const problem = await inspect(page, portal, submit);
        if (problem) return report(problem);
        if (phase === "inspect") return enabled() && !denied;
        await fill(page, portal, prepared.entries);
        const valid = await page.locator("form").evaluate((node) => (node as HTMLFormElement).checkValidity());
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
  const runtime = createNeoBrowserFixtureRuntime(db, { ...config, adapter });

  return {
    async start(actor: Actor, requestId: string) {
      if (!/^[a-f0-9]{64}$/.test(requestId)) return handoff("missing_confirmed_fact");
      const packet = await config.loadPacket(actor, requestId);
      const prepared = packet && binding(actor, packet);
      if (!prepared || !("requestId" in prepared) || prepared.requestId !== requestId) {
        return prepared && "reason" in prepared ? prepared : handoff("missing_confirmed_fact");
      }
      return runtime.start(actor, { requestId, origin: config.fixture.origin, credentialRef: config.fixture.credentialRef,
        stepLimit: 3, costLimit: 4, timeLimitMs: 120_000 });
    },
    // The owner calls this before storing a server-resolved packet under its exact binding.
    packetBinding(actor: Actor, packet: ConfirmedApplicationPacket) {
      const result = binding(actor, packet);
      return result && "requestId" in result ? result.requestId : result ?? handoff("missing_confirmed_fact");
    },
    async preview(actor: Actor, runId: string, sessionId: string) {
      await runtime.get(actor, runId);
      const run = await locateRun(runId);
      if (!run) return handoff("approval_changed");
      const packet = await config.loadPacket(actor, run.request_id);
      const prepared = packet && binding(actor, packet);
      if (!prepared || !("requestId" in prepared) || prepared.requestId !== run.request_id) {
        return prepared && "reason" in prepared ? prepared : handoff("approval_changed");
      }
      const review = await runtime.preview(actor, runId, sessionId);
      return { ...review, destination: `${config.fixture.origin}/submit?run=${runId}`, fields: prepared.values };
    },
    confirm: runtime.confirm,
    async get(actor: Actor, id: string) {
      const run = await runtime.get(actor, id);
      return run.checkpoint === "verify" && run.status !== "verified"
        ? { ...run, status: "pending_verification" as const } : run;
    },
    stop: runtime.stop,
    browserStep: runtime.browserStep,
  };
}
