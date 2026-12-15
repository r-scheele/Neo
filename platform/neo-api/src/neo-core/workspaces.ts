import { randomUUID } from "node:crypto";

import { insertAuditLogAsync } from "../shared/audit";
import type { AppDatabase } from "../shared/db";
import { seedNeoWorkspaceMembership } from "./membership";
import { recordNeoWorkspaceAuditEvent } from "./workspace-audit";

export const NEO_WORKSPACE_ENVIRONMENTS = ["local", "test", "staging", "production"] as const;
export type NeoWorkspaceEnvironment = (typeof NEO_WORKSPACE_ENVIRONMENTS)[number];
export const NEO_WORKSPACE_STATUSES = ["active", "archived"] as const;
export type NeoWorkspaceStatus = (typeof NEO_WORKSPACE_STATUSES)[number];
export const NEO_WORKSPACE_ACTIONS = {
  created: "neo.workspace.created",
  archived: "neo.workspace.archived",
} as const;
export const NEO_WORKSPACE_ENTITY_TYPE = "neo_workspace";

export type NeoWorkspaceRecord = {
  id: string;
  tenantId: string;
  ownerUserId: string;
  name: string;
  slug: string;
  status: NeoWorkspaceStatus;
  businessType?: string;
  address?: string;
  countryCode: string;
  city?: string;
  region?: string;
  timezone: string;
  locale: string;
  currency: string;
  environment: NeoWorkspaceEnvironment;
  createdAt: string;
  updatedAt: string;
  archivedAt?: string;
};

type NeoWorkspaceRow = {
  id: string;
  owner_user_id: string;
  name: string;
  slug: string;
  status: NeoWorkspaceStatus;
  business_type: string | null;
  address: string | null;
  country_code: string;
  city: string | null;
  region: string | null;
  timezone: string;
  locale: string;
  currency: string;
  environment: NeoWorkspaceEnvironment;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
};

export type CreateNeoWorkspaceInput = {
  actorUserId: string;
  name: string;
  slug?: string;
  businessType?: string;
  address?: string;
  countryCode?: string;
  city?: string;
  region?: string;
  timezone?: string;
  locale?: string;
  currency?: string;
  environment: NeoWorkspaceEnvironment;
  now?: string;
};

export type NeoWorkspaceActorInput = {
  actorUserId: string;
  workspaceId: string;
};

export type NeoWorkspaceErrorCode =
  | "invalid_input"
  | "actor_not_found"
  | "not_found"
  | "slug_conflict";

export class NeoWorkspaceError extends Error {
  constructor(public readonly code: NeoWorkspaceErrorCode, message: string) {
    super(message);
    this.name = "NeoWorkspaceError";
  }
}

const CREATE_KEYS = new Set([
  "actorUserId",
  "name",
  "slug",
  "businessType",
  "address",
  "countryCode",
  "city",
  "region",
  "timezone",
  "locale",
  "currency",
  "environment",
  "now",
]);

export async function createNeoWorkspace(db: AppDatabase, input: CreateNeoWorkspaceInput): Promise<NeoWorkspaceRecord> {
  assertKnownKeys(input, CREATE_KEYS, "Workspace creation");
  const actorUserId = requiredText(input.actorUserId, "Actor user id", 200);
  const name = requiredText(input.name, "Workspace name", 120);
  const businessType = optionalText(input.businessType, "Business type", 80);
  const address = optionalText(input.address, "Address", 240);
  const countryCode = validateUpperCode(input.countryCode ?? "NG", 2, "Country code");
  const city = optionalText(input.city, "City", 120);
  const region = optionalText(input.region, "Region", 120);
  const timezone = validateTimezone(input.timezone ?? "Africa/Lagos");
  const locale = validateLocale(input.locale ?? "en-NG");
  const currency = validateUpperCode(input.currency ?? "NGN", 3, "Currency");
  const environment = validateEnvironment(input.environment);
  const now = validateNow(input.now);
  const id = randomUUID();
  const explicitSlug = input.slug === undefined ? undefined : validateSlug(input.slug);
  const slug = explicitSlug ?? generatedSlug(name, id);

  try {
    return await db.transaction(async (transaction) => {
      const actor = await transaction.queryOne<{ id: string }>("SELECT id FROM users WHERE id = $1", [actorUserId]);
      if (!actor) throw new NeoWorkspaceError("actor_not_found", "Actor user not found.");

      await transaction.execute(
        `INSERT INTO neo_workspaces (
          id, owner_user_id, name, slug, status, business_type, address, country_code, city, region,
          timezone, locale, currency, environment, created_at, updated_at, archived_at
        ) VALUES ($1, $2, $3, $4, 'active', $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, NULL)`,
        [id, actorUserId, name, slug, businessType ?? null, address ?? null, countryCode, city ?? null, region ?? null, timezone, locale, currency, environment, now, now],
      );
      await seedNeoWorkspaceMembership(transaction, { workspaceId: id, ownerUserId: actorUserId, now });
      const row = await loadWorkspaceRow(transaction, id);
      const record = mapWorkspaceRow(row);
      await insertAuditLogAsync(transaction, {
        actor: { actorType: "user", actorId: actorUserId },
        action: NEO_WORKSPACE_ACTIONS.created,
        entityType: NEO_WORKSPACE_ENTITY_TYPE,
        entityId: id,
        before: null,
        after: record,
      });
      await recordNeoWorkspaceAuditEvent(transaction, {
        workspaceId: id, actor: { type: "user", userId: actorUserId }, action: NEO_WORKSPACE_ACTIONS.created,
        subjectType: NEO_WORKSPACE_ENTITY_TYPE, subjectId: id, correlationId: `workspace:${id}:created`,
        metadata: { after: record }, now,
      });
      return record;
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new NeoWorkspaceError("slug_conflict", "A workspace with this slug already exists for this owner.");
    throw error;
  }
}

export async function getNeoWorkspaceForActor(db: AppDatabase, input: NeoWorkspaceActorInput): Promise<NeoWorkspaceRecord> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId"]), "Workspace lookup");
  const actorUserId = requiredText(input.actorUserId, "Actor user id", 200);
  const workspaceId = requiredText(input.workspaceId, "Workspace id", 200);
  const row = await db.queryOne<NeoWorkspaceRow>(
    "SELECT * FROM neo_workspaces WHERE id = $1 AND owner_user_id = $2",
    [workspaceId, actorUserId],
  );
  if (!row) throw new NeoWorkspaceError("not_found", "Workspace not found.");
  return mapWorkspaceRow(row);
}

export async function listNeoWorkspacesForActor(db: AppDatabase, input: { actorUserId: string }): Promise<NeoWorkspaceRecord[]> {
  assertKnownKeys(input, new Set(["actorUserId"]), "Workspace listing");
  const actorUserId = requiredText(input.actorUserId, "Actor user id", 200);
  const rows = await db.query<NeoWorkspaceRow>(
    `SELECT * FROM neo_workspaces
     WHERE owner_user_id = $1
     ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, created_at ASC, id ASC`,
    [actorUserId],
  );
  return rows.map(mapWorkspaceRow);
}

export async function archiveNeoWorkspace(db: AppDatabase, input: NeoWorkspaceActorInput & { now?: string }): Promise<NeoWorkspaceRecord> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId", "now"]), "Workspace archive");
  const actorUserId = requiredText(input.actorUserId, "Actor user id", 200);
  const workspaceId = requiredText(input.workspaceId, "Workspace id", 200);
  const now = validateNow(input.now);

  return await db.transaction(async (transaction) => {
    const row = await transaction.queryOne<NeoWorkspaceRow>(
      "SELECT * FROM neo_workspaces WHERE id = $1 AND owner_user_id = $2 FOR UPDATE",
      [workspaceId, actorUserId],
    );
    if (!row) throw new NeoWorkspaceError("not_found", "Workspace not found.");
    const before = mapWorkspaceRow(row);
    if (before.status === "archived") return before;
    await transaction.execute(
      "UPDATE neo_workspaces SET status = 'archived', archived_at = $1, updated_at = $1 WHERE id = $2 AND owner_user_id = $3",
      [now, workspaceId, actorUserId],
    );
    const updated = mapWorkspaceRow(await loadWorkspaceRow(transaction, workspaceId));
    await insertAuditLogAsync(transaction, {
      actor: { actorType: "user", actorId: actorUserId },
      action: NEO_WORKSPACE_ACTIONS.archived,
      entityType: NEO_WORKSPACE_ENTITY_TYPE,
      entityId: workspaceId,
      before,
      after: updated,
    });
    await recordNeoWorkspaceAuditEvent(transaction, {
      workspaceId, actor: { type: "user", userId: actorUserId }, action: NEO_WORKSPACE_ACTIONS.archived,
      subjectType: NEO_WORKSPACE_ENTITY_TYPE, subjectId: workspaceId, correlationId: `workspace:${workspaceId}:archived`,
      metadata: { before, after: updated }, now,
    });
    return updated;
  });
}

async function loadWorkspaceRow(db: AppDatabase, id: string): Promise<NeoWorkspaceRow> {
  const row = await db.queryOne<NeoWorkspaceRow>("SELECT * FROM neo_workspaces WHERE id = $1", [id]);
  if (!row) throw new NeoWorkspaceError("not_found", "Workspace not found.");
  return row;
}

function mapWorkspaceRow(row: NeoWorkspaceRow): NeoWorkspaceRecord {
  return {
    id: row.id,
    tenantId: row.id,
    ownerUserId: row.owner_user_id,
    name: row.name,
    slug: row.slug,
    status: row.status,
    ...(row.business_type ? { businessType: row.business_type } : {}),
    ...(row.address ? { address: row.address } : {}),
    countryCode: row.country_code,
    ...(row.city ? { city: row.city } : {}),
    ...(row.region ? { region: row.region } : {}),
    timezone: row.timezone,
    locale: row.locale,
    currency: row.currency,
    environment: row.environment,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.archived_at ? { archivedAt: row.archived_at } : {}),
  };
}

function assertKnownKeys(input: object, allowed: Set<string>, label: string): void {
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) throw new NeoWorkspaceError("invalid_input", `${label} cannot set server-owned or unknown field: ${key}.`);
  }
}

function requiredText(value: unknown, label: string, maxLength: number): string {
  if (typeof value !== "string") throw new NeoWorkspaceError("invalid_input", `${label} is required.`);
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new NeoWorkspaceError("invalid_input", `${label} must be 1-${maxLength} printable characters.`);
  }
  return trimmed;
}

function optionalText(value: unknown, label: string, maxLength: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new NeoWorkspaceError("invalid_input", `${label} must be text.`);
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > maxLength || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new NeoWorkspaceError("invalid_input", `${label} must be 1-${maxLength} printable characters.`);
  }
  return trimmed;
}

function validateUpperCode(value: unknown, length: number, label: string): string {
  if (typeof value !== "string") throw new NeoWorkspaceError("invalid_input", `${label} is required.`);
  const trimmed = value.trim();
  if (trimmed.length !== length || trimmed !== trimmed.toUpperCase() || !/^[A-Z]+$/.test(trimmed)) {
    throw new NeoWorkspaceError("invalid_input", `${label} must be ${length} uppercase letters.`);
  }
  return trimmed;
}

function validateTimezone(value: unknown): string {
  if (typeof value !== "string") throw new NeoWorkspaceError("invalid_input", "Timezone is required.");
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 64) throw new NeoWorkspaceError("invalid_input", "Timezone is invalid.");
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: trimmed }).format();
  } catch {
    throw new NeoWorkspaceError("invalid_input", "Timezone is invalid.");
  }
  return trimmed;
}

function validateLocale(value: unknown): string {
  if (typeof value !== "string") throw new NeoWorkspaceError("invalid_input", "Locale is required.");
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 16) throw new NeoWorkspaceError("invalid_input", "Locale is invalid.");
  try {
    const canonical = Intl.getCanonicalLocales(trimmed);
    if (canonical.length !== 1) throw new Error("invalid");
  } catch {
    throw new NeoWorkspaceError("invalid_input", "Locale is invalid.");
  }
  return trimmed;
}

function validateEnvironment(value: unknown): NeoWorkspaceEnvironment {
  if (typeof value !== "string" || !NEO_WORKSPACE_ENVIRONMENTS.includes(value as NeoWorkspaceEnvironment)) {
    throw new NeoWorkspaceError("invalid_input", `Environment must be one of: ${NEO_WORKSPACE_ENVIRONMENTS.join(", ")}.`);
  }
  return value as NeoWorkspaceEnvironment;
}

function validateSlug(value: unknown): string {
  if (typeof value !== "string") throw new NeoWorkspaceError("invalid_input", "Workspace slug must be text.");
  const trimmed = value.trim();
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(trimmed) || trimmed.length > 64) {
    throw new NeoWorkspaceError("invalid_input", "Workspace slug must be lowercase letters, digits and single hyphens (max 64).");
  }
  return trimmed;
}

function generatedSlug(name: string, id: string): string {
  const base = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "workspace";
  return `${base}-${id.slice(0, 8)}`;
}

function validateNow(value: unknown): string {
  if (value === undefined) return new Date().toISOString();
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) {
    throw new NeoWorkspaceError("invalid_input", "Timestamp must be an ISO date string.");
  }
  return new Date(value).toISOString();
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: string }).code === "23505";
}
