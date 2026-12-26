import { createCipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { readEnv, type RuntimeEnv } from "../../shared/env";
import type { AppDatabase } from "../../shared/db";
import { mockIdentityProvider } from "../../shared/identity";
import { inspectionBadRequest, inspectionConflict, inspectionForbidden } from "./authorization";
import { inspectionMutation } from "./mutation";
import type { ResolvedInspectionActor } from "./types";

export function inspectionSandboxSecret(env?: RuntimeEnv): string {
  if (!env) {
    try { env = readEnv(); } catch { /* Invalid runtime configuration keeps the sandbox closed. */ }
  }
  const secret = env?.HOMES_INSPECTION_SANDBOX_SECRET?.trim();
  if ((env?.APP_ENV !== "local" && env?.APP_ENV !== "test")
    || !env.MOCK_PAYMENT_PROVIDER || !(env.MOCK_PAYMENT_PROVIDER_EXPLICIT ?? env.MOCK_PAYMENT_PROVIDER)
    || !secret || secret.length < 32) {
    throw inspectionConflict("Inspection payments and bank setup are not open. Recipient agreements and provider verification are pending.", "payments_unavailable");
  }
  return secret;
}

export async function requireInspectionBankOwner(db: AppDatabase, actor: ResolvedInspectionActor) {
  if (!actor.participantId) throw inspectionForbidden();
  const eligible = await db.queryOne(`SELECT participant_id AS id FROM homes_inspection_agents WHERE tenant_id=$1 AND participant_id=$2
    UNION ALL SELECT owner_participant_id FROM homes_listings WHERE tenant_id=$1 AND owner_participant_id=$2 AND status='published' LIMIT 1`, [actor.tenantId, actor.participantId]);
  if (!eligible) throw inspectionForbidden("Bank settings are for approved inspection providers and people managing a published apartment.");
}

export async function inspectionBankDetails(db: AppDatabase, actor: ResolvedInspectionActor, env?: RuntimeEnv) {
  await requireInspectionBankOwner(db, actor);
  const destination = await db.queryOne<{ id: string; bank_code: string; bank_name: string; account_last4: string; account_name: string; status: string; version: number }>(
    "SELECT id,bank_code,bank_name,account_last4,account_name,status,version FROM homes_inspection_payment_destinations WHERE tenant_id=$1 AND participant_id=$2 AND status IN ('pending_confirmation','sandbox_confirmed') ORDER BY CASE WHEN status='pending_confirmation' THEN 0 ELSE 1 END LIMIT 1", [actor.tenantId, actor.participantId]);
  const activeDestination = await db.queryOne<{ id: string; bank_name: string; account_last4: string }>("SELECT id,bank_name,account_last4 FROM homes_inspection_payment_destinations WHERE tenant_id=$1 AND participant_id=$2 AND status='sandbox_confirmed'", [actor.tenantId,actor.participantId]);
  let sandboxEnabled = false;
  try { inspectionSandboxSecret(env); sandboxEnabled = true; } catch { /* Missing sandbox configuration keeps collection closed. */ }
  return { destination: destination ?? null, activeDestination: activeDestination ?? null, banks: sandboxEnabled ? await mockIdentityProvider.listBanks() : [], sandboxEnabled,
    recipientStatus: "approval_required", liveCollectionEnabled: false, payoutsEnabled: false,
    message: "Sandbox bank resolution only. Inspector and property-agent recipient agreements are not approved. No live collection or payout is available." };
}

export async function resolveInspectionBank(db: AppDatabase, actor: ResolvedInspectionActor, input: { bankCode: string; accountNumber: string; expectedDestinationId: string | null; sourceEventId: string }, env?: RuntimeEnv) {
  const secret = inspectionSandboxSecret(env);
  await requireInspectionBankOwner(db, actor);
  if (typeof input.accountNumber !== "string" || !/^\d{10}$/.test(input.accountNumber)) throw inspectionBadRequest("Enter a 10 digit Nigerian account number.");
  const banks = await mockIdentityProvider.listBanks();
  const bank = banks.find(item => item.code === input.bankCode);
  if (!bank) throw inspectionBadRequest("Choose a bank from the current bank source.");
  const resolved = await mockIdentityProvider.resolveBankAccount({ bankCode: bank.code, accountNumber: input.accountNumber });
  if (resolved.accountNumber !== input.accountNumber || resolved.bankCode !== bank.code) throw inspectionConflict("Resolved account details did not match.");
  return inspectionMutation(db, actor, "resolveInspectionBank", input, async tx => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`inspection-bank:${actor.tenantId}:${actor.participantId}`]);
    const before = await inspectionBankDetails(tx, actor, env);
    if ((before.destination?.id ?? null) !== input.expectedDestinationId) throw inspectionConflict("Your bank details changed. Review them again.");
    await tx.execute("UPDATE homes_inspection_payment_destinations SET status='replaced',version=version+1,updated_at=$1 WHERE tenant_id=$2 AND participant_id=$3 AND status='pending_confirmation'", [new Date().toISOString(), actor.tenantId, actor.participantId]);
    const id = randomUUID();
    // Same authenticated encryption format as the existing payout-destination boundary.
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", createHash("sha256").update(secret).digest(), iv);
    const encrypted = Buffer.concat([cipher.update(input.accountNumber, "utf8"), cipher.final()]);
    const protectedNumber = [iv, cipher.getAuthTag(), encrypted].map(part => part.toString("base64url")).join(".");
    await tx.execute(`INSERT INTO homes_inspection_payment_destinations(id,tenant_id,participant_id,bank_code,bank_name,account_number_encrypted,account_last4,account_name,status,version,created_at,updated_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,'pending_confirmation',1,$9,$9)`, [id, actor.tenantId, actor.participantId, bank.code, bank.name, protectedNumber, input.accountNumber.slice(-4), resolved.accountName, new Date().toISOString()]);
    await bankEvent(tx, actor, id, "sandbox_resolved", input.sourceEventId);
    return inspectionBankDetails(tx, actor, env);
  });
}

export async function confirmInspectionBank(db: AppDatabase, actor: ResolvedInspectionActor, input: { destinationId: string; expectedVersion: number; remove?: boolean; confirmed: boolean; sourceEventId: string }, env?: RuntimeEnv) {
  inspectionSandboxSecret(env);
  return inspectionMutation(db, actor, "confirmInspectionBank", input, async tx => {
    await requireInspectionBankOwner(tx, actor);
    if (input.confirmed !== true) throw inspectionBadRequest("Review and confirm the resolved account name and masked number.");
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`inspection-bank:${actor.tenantId}:${actor.participantId}`]);
    const target = await tx.queryOne<{ status: string; version: number }>("SELECT status,version FROM homes_inspection_payment_destinations WHERE tenant_id=$1 AND participant_id=$2 AND id=$3 FOR UPDATE", [actor.tenantId,actor.participantId,input.destinationId]);
    if (!target || target.version !== input.expectedVersion || !["pending_confirmation","sandbox_confirmed"].includes(target.status)) throw inspectionConflict("Your bank details changed. Review the current account.");
    if (!input.remove) {
      if (target.status !== "pending_confirmation") throw inspectionConflict("This account is already confirmed in sandbox.");
      await tx.execute("UPDATE homes_inspection_payment_destinations SET status='replaced',version=version+1,updated_at=$1 WHERE tenant_id=$2 AND participant_id=$3 AND status='sandbox_confirmed'", [new Date().toISOString(),actor.tenantId,actor.participantId]);
    }
    const changed = await tx.execute(`UPDATE homes_inspection_payment_destinations SET status=$1,version=version+1,updated_at=$2
      WHERE tenant_id=$3 AND participant_id=$4 AND id=$5 AND version=$6 AND status IN ('pending_confirmation','sandbox_confirmed')`,
      [input.remove ? "removed" : "sandbox_confirmed", new Date().toISOString(), actor.tenantId, actor.participantId, input.destinationId, input.expectedVersion]);
    if (Number(changed.changes) !== 1) throw inspectionConflict("Your bank details changed. Review the current account.");
    if (input.remove) await tx.execute("UPDATE homes_inspection_payment_destinations SET account_number_encrypted='' WHERE id=$1", [input.destinationId]);
    await bankEvent(tx, actor, input.destinationId, input.remove ? "removed" : "sandbox_confirmed", input.sourceEventId);
    return inspectionBankDetails(tx, actor, env);
  });
}

async function bankEvent(db: AppDatabase, actor: ResolvedInspectionActor, destinationId: string, action: string, key: string) {
  await db.execute("INSERT INTO homes_inspection_bank_events(id,tenant_id,participant_id,destination_id,action,source_event_id,created_at) VALUES($1,$2,$3,$4,$5,$6,$7)",
    [randomUUID(), actor.tenantId, actor.participantId, destinationId, action, key, new Date().toISOString()]);
}
