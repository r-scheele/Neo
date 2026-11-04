import { randomUUID } from "node:crypto";

import type { AppDatabase } from "../shared/db";
import { normalizeNigerianWhatsAppPhone } from "../shared/phone";

export { normalizeNigerianWhatsAppPhone } from "../shared/phone";

type WaitlistLeadRow = {
  id: string;
  raw_phone_number: string;
  phone_number: string;
  source: string;
  consent_text: string;
  status: "joined" | "contacted" | "converted";
  created_at: string;
  updated_at: string;
};

export type WaitlistLeadRecord = {
  id: string;
  rawPhoneNumber: string;
  phoneNumber: string;
  source: string;
  consentText: string;
  status: "joined" | "contacted" | "converted";
  createdAt: string;
  updatedAt: string;
};

export async function joinSellerWaitlist(
  db: AppDatabase,
  input: {
    phoneNumber: string;
    consent: boolean;
    source?: string;
    consentText?: string;
  },
): Promise<{ lead: WaitlistLeadRecord; duplicate: boolean }> {
  if (!input.consent) {
    throw new Error("Consent is required before joining the waitlist.");
  }

  const phoneNumber = normalizeNigerianWhatsAppPhone(input.phoneNumber);
  const source = input.source?.trim() || "seller_waitlist";
  const consentText = input.consentText?.trim() || "Seller requested early access and consented to WhatsApp updates.";

  return await db.withAdvisoryLock(`seller-waitlist:${phoneNumber}`, async () => await db.transaction(async (transaction) => {
    const id = randomUUID();
    const now = new Date().toISOString();
    const inserted = await transaction.execute(
      `INSERT INTO waitlist_leads (id, raw_phone_number, phone_number, source, consent_text, status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'joined', $6, $7)
       ON CONFLICT(phone_number) DO NOTHING`,
      [id, input.phoneNumber, phoneNumber, source, consentText, now, now],
    );

    if (inserted.changes === 1) {
      return { lead: await getWaitlistLead(transaction, id), duplicate: false };
    }

    const existing = await findWaitlistLeadByPhone(transaction, phoneNumber);
    if (!existing) throw new Error("Waitlist signup could not be completed.");
    await transaction.execute(
      `UPDATE waitlist_leads
       SET raw_phone_number = $1, source = $2, consent_text = $3, updated_at = $4
       WHERE id = $5`,
      [input.phoneNumber, source, consentText, now, existing.id],
    );

    return { lead: await getWaitlistLead(transaction, existing.id), duplicate: true };
  }));
}

export async function findWaitlistLeadByPhone(db: AppDatabase, phoneNumber: string): Promise<WaitlistLeadRecord | undefined> {
  const normalizedPhoneNumber = normalizeNigerianWhatsAppPhone(phoneNumber);
  const row = await db.queryOne<WaitlistLeadRow>("SELECT * FROM waitlist_leads WHERE phone_number = $1", [normalizedPhoneNumber]);
  return row ? mapWaitlistLead(row) : undefined;
}

export async function getWaitlistLead(db: AppDatabase, id: string): Promise<WaitlistLeadRecord> {
  const row = await db.queryOne<WaitlistLeadRow>("SELECT * FROM waitlist_leads WHERE id = $1", [id]);

  if (!row) {
    throw new Error(`Waitlist lead not found: ${id}`);
  }

  return mapWaitlistLead(row);
}

function mapWaitlistLead(row: WaitlistLeadRow): WaitlistLeadRecord {
  return {
    id: row.id,
    rawPhoneNumber: row.raw_phone_number,
    phoneNumber: row.phone_number,
    source: row.source,
    consentText: row.consent_text,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
