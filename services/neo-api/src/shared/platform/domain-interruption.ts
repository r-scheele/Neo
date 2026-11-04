import type { AppDatabase } from "../db";
import type { VersionedContractId } from "./domain-tools";

export const DOMAIN_INTERRUPTION_REGISTRATION_VERSION = "neo-domain-interruption-registration-v1" as const;
export const PLATFORM_CONVERSATION_CONTEXT_VERSION = "neo-platform-conversation-context-v1" as const;

export type SuspendedDomainContext<TState = unknown> = {
  domain: string;
  adapterVersion: VersionedContractId;
  stateVersion: VersionedContractId;
  state: TState;
  suspendedAt: string;
  reason: string;
};

export type PlatformConversationContext<TState = unknown> = {
  version: typeof PLATFORM_CONVERSATION_CONTEXT_VERSION;
  tenantId: string;
  conversationId: string;
  activeDomain: string;
  suspended: SuspendedDomainContext<TState>[];
  updatedAt: string;
};

export class PlatformDomainInterruptionError extends Error {
  constructor(public readonly code: "invalid_context" | "same_domain" | "nothing_to_resume" | "resume_mismatch", message: string) {
    super(message);
    this.name = "PlatformDomainInterruptionError";
  }
}

export function createPlatformConversationContext(input: { tenantId: string; conversationId: string; activeDomain: string; now: string }): PlatformConversationContext {
  assertIdentity(input);
  return { version: PLATFORM_CONVERSATION_CONTEXT_VERSION, tenantId: input.tenantId, conversationId: input.conversationId, activeDomain: input.activeDomain, suspended: [], updatedAt: input.now };
}

export function interruptDomain<TState>(context: PlatformConversationContext<TState>, input: {
  nextDomain: string; adapterVersion: VersionedContractId; stateVersion: VersionedContractId; state: TState; reason: string; now: string;
}): PlatformConversationContext<TState> {
  if (!input.nextDomain.trim() || !input.reason.trim() || !isVersion(input.adapterVersion) || !isVersion(input.stateVersion)) {
    throw new PlatformDomainInterruptionError("invalid_context", "Interruption requires next domain, versions, state, reason, and time.");
  }
  if (context.activeDomain === input.nextDomain) throw new PlatformDomainInterruptionError("same_domain", "A domain cannot interrupt itself.");
  return {
    ...structuredClone(context), activeDomain: input.nextDomain,
    suspended: [...context.suspended, { domain: context.activeDomain, adapterVersion: input.adapterVersion, stateVersion: input.stateVersion, state: structuredClone(input.state), suspendedAt: input.now, reason: input.reason }],
    updatedAt: input.now,
  };
}

export function resumeDomain<TState>(context: PlatformConversationContext<TState>, input: { expectedDomain?: string; now: string }): { context: PlatformConversationContext<TState>; resumed: SuspendedDomainContext<TState> } {
  const resumed = context.suspended.at(-1);
  if (!resumed) throw new PlatformDomainInterruptionError("nothing_to_resume", "No suspended domain context is available.");
  if (input.expectedDomain && resumed.domain !== input.expectedDomain) throw new PlatformDomainInterruptionError("resume_mismatch", `Expected ${input.expectedDomain}, found ${resumed.domain}.`);
  return {
    resumed: structuredClone(resumed),
    context: { ...structuredClone(context), activeDomain: resumed.domain, suspended: context.suspended.slice(0, -1), updatedAt: input.now },
  };
}

export async function savePlatformConversationContext(db: AppDatabase, context: PlatformConversationContext): Promise<void> {
  assertIdentity(context);
  await db.execute(
    `INSERT INTO platform_conversation_contexts (tenant_id, conversation_id, active_domain, context_version, domain_stack_json, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (tenant_id, conversation_id) DO UPDATE SET active_domain = EXCLUDED.active_domain,
       context_version = EXCLUDED.context_version, domain_stack_json = EXCLUDED.domain_stack_json, updated_at = EXCLUDED.updated_at`,
    [context.tenantId, context.conversationId, context.activeDomain, context.version, JSON.stringify(context.suspended), context.updatedAt],
  );
}

export async function loadPlatformConversationContext(db: AppDatabase, scope: { tenantId: string; conversationId: string }): Promise<PlatformConversationContext | undefined> {
  const row = await db.queryOne<{ active_domain: string; context_version: string; domain_stack_json: string; updated_at: string }>(
    "SELECT active_domain, context_version, domain_stack_json, updated_at FROM platform_conversation_contexts WHERE tenant_id = $1 AND conversation_id = $2",
    [scope.tenantId, scope.conversationId],
  );
  if (!row) return undefined;
  if (row.context_version !== PLATFORM_CONVERSATION_CONTEXT_VERSION) throw new PlatformDomainInterruptionError("invalid_context", `Unsupported conversation context ${row.context_version}.`);
  return { version: PLATFORM_CONVERSATION_CONTEXT_VERSION, tenantId: scope.tenantId, conversationId: scope.conversationId, activeDomain: row.active_domain, suspended: JSON.parse(row.domain_stack_json) as SuspendedDomainContext[], updatedAt: row.updated_at };
}

function assertIdentity(input: { tenantId: string; conversationId: string; activeDomain: string; now?: string }): void {
  if (![input.tenantId, input.conversationId, input.activeDomain, input.now ?? "present"].every((value) => value.trim())) throw new PlatformDomainInterruptionError("invalid_context", "Conversation context identity is required.");
}
function isVersion(value: string): value is VersionedContractId { return /^[a-z][a-z0-9-]*-v[1-9][0-9]*$/.test(value); }
