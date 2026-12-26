import { randomUUID } from "node:crypto";
import type { AppDatabase } from "../db";
import { costScopeKey, lockCostScope, type CostScope } from "./events";

type Recipient = Omit<CostScope, "environment"> & { weight?: number };

export function allocateCost(db: AppDatabase, input: CostScope & {
  rootEventId: string; expectedVersion: number; basis: "equal" | "weighted";
  recipients: readonly Recipient[]; unallocatedWeight?: number;
}) {
  const unused = input.unallocatedWeight ?? 0;
  if (!input.recipients.length || input.recipients.length > 500 || !Number.isSafeInteger(unused) || unused < 0) {
    throw new Error("Invalid operating cost allocation.");
  }
  const recipients = input.recipients.map((recipient) => {
    const weight = input.basis === "equal" ? 1 : recipient.weight;
    if (!weight || !Number.isSafeInteger(weight) || weight < 1 || (!recipient.workspaceId && !recipient.participantId)) {
      throw new Error("Invalid allocation recipient or weight.");
    }
    return { ...recipient, weight };
  });

  return db.transaction(async (tx) => {
    // Acquire participant rows before the cost scopes so erasure can remove shares without waiting on a scope held by this write.
    const people = [...new Set([input.participantId, ...recipients.map((recipient) => recipient.participantId)]
      .filter((id): id is string => id !== undefined))].sort();
    await tx.query("SELECT id FROM users WHERE id=ANY($1::text[]) ORDER BY id FOR SHARE", [people]);
    await lockCostScope(tx, input);
    const source = await tx.queryOne<{ id: string; version: number; workspace_id: string | null; participant_id: string | null }>(`
      SELECT e.id,e.workspace_id,e.participant_id,coalesce(max(v.version),0)::int AS version
      FROM neo_current_cost_events e
      LEFT JOIN neo_cost_events basis ON coalesce(basis.corrects_id,basis.id)=e.root_id
      LEFT JOIN neo_cost_allocation_versions v ON v.event_id=basis.id
      WHERE e.root_id=$1 AND e.environment=$2 AND e.scope_key=$3 AND e.disposition='overhead' AND e.amount_minor IS NOT NULL
      GROUP BY e.id,e.workspace_id,e.participant_id`, [input.rootEventId, input.environment, costScopeKey(input)]);
    if (!source || source.version !== input.expectedVersion) throw new Error("Allocation source or version is unavailable.");
    for (const recipient of recipients) {
      if ((source.workspace_id && recipient.workspaceId !== source.workspace_id) ||
        (source.participant_id && recipient.participantId !== source.participant_id)) {
        throw new Error("Allocation recipient is outside the source scope.");
      }
      await lockCostScope(tx, { ...recipient, environment: input.environment });
    }
    const versionId = randomUUID();
    const totalWeight = recipients.reduce((total, recipient) => total + BigInt(recipient.weight), BigInt(unused));
    await tx.execute(`INSERT INTO neo_cost_allocation_versions (id,event_id,version,basis,unallocated_weight,total_weight)
      VALUES ($1,$2,$3,$4,$5,$6)`, [versionId, source.id, source.version + 1, input.basis, unused, totalWeight.toString()]);
    const shares = recipients.map((recipient) => ({
      id: randomUUID(), workspace_id: recipient.workspaceId, participant_id: recipient.participantId, task_id: recipient.taskId,
      weight: recipient.weight,
    }));
    await tx.execute(`INSERT INTO neo_cost_allocation_shares (id,version_id,workspace_id,participant_id,task_id,weight,amount_minor,ngn_minor)
      SELECT r.id,$1,r.workspace_id,r.participant_id,r.task_id,r.weight,
        neo_cost_weighted_share(e.amount_minor,r.weight,$4::bigint),
        neo_cost_weighted_share(e.ngn_minor,r.weight,$4::bigint)
      FROM neo_cost_events e, jsonb_to_recordset($3::jsonb) AS r(id uuid,workspace_id text,participant_id text,task_id text,weight bigint)
      WHERE e.id=$2`, [versionId, source.id, JSON.stringify(shares), totalWeight.toString()]);
    return (await tx.queryOne<{ version: number; allocated_minor: string; unallocated_minor: string;
      allocated_ngn_minor: string | null; unallocated_ngn_minor: string | null }>(`
      SELECT v.version, sum(s.amount_minor) AS allocated_minor, e.amount_minor - sum(s.amount_minor) AS unallocated_minor,
        sum(s.ngn_minor) AS allocated_ngn_minor, e.ngn_minor - sum(s.ngn_minor) AS unallocated_ngn_minor
      FROM neo_cost_allocation_versions v JOIN neo_cost_events e ON e.id=v.event_id
      JOIN neo_cost_allocation_shares s ON s.version_id=v.id WHERE v.id=$1 GROUP BY v.version,e.amount_minor,e.ngn_minor`, [versionId]))!;
  });
}
