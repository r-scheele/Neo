import type { AppDatabase } from "../shared/db";

type SlotBalance = { rule_key: string; instalment_key: string | null; net: number };

export const PROGRAMME_PAYMENT_EVENT_TOTALS_SQL = `
  COALESCE(SUM(event.amount_minor_units) FILTER (WHERE event.status = 'verified'), 0) AS paid,
  COALESCE(SUM(event.amount_minor_units) FILTER (WHERE event.status = 'refunded'), 0) AS refunded`;

export function readPaymentSlotBalances(db: AppDatabase, scope: string[]) {
  return db.query<SlotBalance>(
    `SELECT intent.rule_key, intent.instalment_key,
       (SUM(capture.paid) - COALESCE(SUM(refund.paid_back), 0))::bigint AS net
     FROM neo_programme_payment_intents intent
     JOIN LATERAL (
       SELECT SUM(amount_minor_units) AS paid FROM neo_programme_payment_receipts
       WHERE intent_id = intent.id AND disposition = 'allocated'
     ) capture ON capture.paid IS NOT NULL
     LEFT JOIN LATERAL (
       SELECT SUM(amount_minor_units) AS paid_back FROM neo_programme_payment_refund_evidence
       WHERE intent_id = intent.id AND allocation_event_id IS NOT NULL
     ) refund ON TRUE
     WHERE intent.workspace_id = $1 AND intent.instance_id = $2 AND intent.submission_id = $3
     GROUP BY intent.rule_key, intent.instalment_key`, scope,
  );
}

export function netPaymentForSlot(balances: SlotBalance[], slot: { ruleKey: string; instalmentKey: string | null }) {
  return balances.find((balance) => balance.rule_key === slot.ruleKey && balance.instalment_key === slot.instalmentKey)?.net ?? 0;
}
