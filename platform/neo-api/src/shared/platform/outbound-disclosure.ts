import type { AppDatabase } from "../db";
import { refuseExternalContentAction, type DisclosureDenialReason } from "./security-refusal";

export type DisclosureSubjectKey = `${"user" | "homes" | "merchant" | "provider"}:${string}`;
type Subject = { tenantId: string; subjectKey: DisclosureSubjectKey | undefined };
type FieldKind = "phone" | "name" | "address" | "exact_coordinates" | "unclassified";
type PersonalField = Subject & { kind: FieldKind };

const PURPOSE_FIELDS = {
  owner_reply: ["phone", "name", "address", "exact_coordinates"],
  homes_introduction: ["phone"],
  seller_order_handling: ["phone"],
  courier_fulfilment: ["phone", "name", "address"],
  public_business_contact: ["phone"],
  staff_support: ["phone"],
  // Proactive notifications carry fixed copy and typed values only.
  proactive_notification: [],
} satisfies Record<string, FieldKind[]>;
type Purpose = keyof typeof PURPOSE_FIELDS;

export type RecordedDisclosureGrant = {
  recordId: string;
  tenantId: string;
  purpose: Exclude<Purpose, "owner_reply" | "proactive_notification">;
  owner: DisclosureSubjectKey;
  recipient: DisclosureSubjectKey;
  expiresAt: string | null;
};

type Disclosure<TField> = {
  eventId: string;
  recipient: Subject;
  fields: readonly TField[];
  purpose: Purpose;
  grant?: RecordedDisclosureGrant;
};

/** Call inside the enqueue transaction with the active grant and exact fields from the owning records. */
export async function guardOutboundDisclosure<TField extends PersonalField>(db: AppDatabase, input: Disclosure<TField>) {
  const reason = disclosureDenial(input);
  if (reason) return await refuseExternalContentAction(db, input.eventId, { event: "outbound_pii_guard_triggered", reason });
  return { allowed: true as const, fields: input.fields };
}

function disclosureDenial({ recipient, fields, purpose, grant }: Disclosure<PersonalField>): DisclosureDenialReason | undefined {
  if (!recipient.subjectKey || fields.some((field) => !field.subjectKey)) return "unresolved_subject";
  if (!Object.hasOwn(PURPOSE_FIELDS, purpose)) return "field_outside_purpose";
  const allowedFields: FieldKind[] = PURPOSE_FIELDS[purpose];
  if (fields.length > 8 || fields.some((field) => !allowedFields.includes(field.kind))) return "field_outside_purpose";
  if (fields.some((field) => field.tenantId !== recipient.tenantId)) return "grant_mismatch";
  if (purpose === "proactive_notification") return undefined;
  if (purpose === "owner_reply") {
    return fields.some((field) => field.subjectKey !== recipient.subjectKey) ? "grant_mismatch" : undefined;
  }
  if (!grant?.recordId || grant.purpose !== purpose || grant.tenantId !== recipient.tenantId || grant.recipient !== recipient.subjectKey
      || !grant.owner || grant.owner === grant.recipient || fields.some((field) => field.subjectKey !== grant.owner)) return "grant_mismatch";
  if (grant.expiresAt !== null && !(Date.parse(grant.expiresAt) > Date.now())) return "grant_expired";
  return undefined;
}
