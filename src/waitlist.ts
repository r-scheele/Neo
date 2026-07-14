import { randomUUID } from "node:crypto";

import type { AppDatabase } from "./db";
import { normalizeNigerianWhatsAppPhone } from "./phone";

export { normalizeNigerianWhatsAppPhone } from "./phone";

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

export function joinSellerWaitlist(
  db: AppDatabase,
  input: {
    phoneNumber: string;
    consent: boolean;
    source?: string;
    consentText?: string;
  },
): { lead: WaitlistLeadRecord; duplicate: boolean } {
  if (!input.consent) {
    throw new Error("Consent is required before joining the waitlist.");
  }

  const phoneNumber = normalizeNigerianWhatsAppPhone(input.phoneNumber);
  const existing = findWaitlistLeadByPhone(db, phoneNumber);
  const now = new Date().toISOString();
  const source = input.source?.trim() || "seller_waitlist";
  const consentText = input.consentText?.trim() || "Seller requested early access and consented to WhatsApp updates.";

  if (existing) {
    db.prepare(
      `UPDATE waitlist_leads
       SET raw_phone_number = $1, source = $2, consent_text = $3, updated_at = $4
       WHERE id = $5`,
    ).run(input.phoneNumber, source, consentText, now, existing.id);

    return { lead: getWaitlistLead(db, existing.id), duplicate: true };
  }

  const id = randomUUID();
  db.prepare(
    `INSERT INTO waitlist_leads (id, raw_phone_number, phone_number, source, consent_text, status, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, 'joined', $6, $7)`,
  ).run(id, input.phoneNumber, phoneNumber, source, consentText, now, now);

  return { lead: getWaitlistLead(db, id), duplicate: false };
}

function findWaitlistLeadByPhone(db: AppDatabase, phoneNumber: string): WaitlistLeadRecord | undefined {
  const row = db.prepare("SELECT * FROM waitlist_leads WHERE phone_number = $1").get(phoneNumber) as WaitlistLeadRow | undefined;
  return row ? mapWaitlistLead(row) : undefined;
}

function getWaitlistLead(db: AppDatabase, id: string): WaitlistLeadRecord {
  const row = db.prepare("SELECT * FROM waitlist_leads WHERE id = $1").get(id) as WaitlistLeadRow | undefined;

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
