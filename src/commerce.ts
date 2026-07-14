import { randomUUID } from "node:crypto";

import { type AuditActor, auditLogsForEntity, insertAuditLog } from "./audit";
import type { AppDatabase } from "./db";
import {
  type KycLevel,
  type MerchantStatus,
  type MerchantVerificationStatus,
  type StoreStatus,
  type UserRole,
  isKycLevel,
  isMerchantStatus,
  isMerchantVerificationStatus,
  isStoreStatus,
  isUserRole,
} from "./domain";

type UserRow = {
  id: string;
  phone_number: string;
  email: string | null;
  name: string | null;
  roles_json: string;
  default_location: string | null;
  created_at: string;
  updated_at: string;
};

type MerchantRow = {
  id: string;
  owner_user_id: string;
  business_name: string;
  business_type: string | null;
  category: string;
  description: string | null;
  whatsapp_number: string;
  verification_status: MerchantVerificationStatus;
  kyc_level: KycLevel;
  pickup_address_id: string | null;
  return_policy_id: string | null;
  status: MerchantStatus;
  created_at: string;
  updated_at: string;
};

type StoreRow = {
  id: string;
  merchant_id: string;
  name: string;
  slug: string;
  description: string | null;
  logo_url: string | null;
  public_catalogue_url: string | null;
  status: StoreStatus;
  created_at: string;
  updated_at: string;
};

export type UserRecord = Omit<UserRow, "phone_number" | "roles_json" | "default_location" | "created_at" | "updated_at"> & {
  phoneNumber: string;
  roles: UserRole[];
  defaultLocation?: string;
  createdAt: string;
  updatedAt: string;
};

export type MerchantRecord = Omit<
  MerchantRow,
  "owner_user_id" | "business_name" | "business_type" | "whatsapp_number" | "verification_status" | "kyc_level" | "pickup_address_id" | "return_policy_id" | "created_at" | "updated_at"
> & {
  ownerUserId: string;
  businessName: string;
  businessType?: string;
  whatsappNumber: string;
  verificationStatus: MerchantVerificationStatus;
  kycLevel: KycLevel;
  pickupAddressId?: string;
  returnPolicyId?: string;
  createdAt: string;
  updatedAt: string;
};

export type StoreRecord = Omit<StoreRow, "merchant_id" | "logo_url" | "public_catalogue_url" | "created_at" | "updated_at"> & {
  merchantId: string;
  logoUrl?: string;
  publicCatalogueUrl?: string;
  createdAt: string;
  updatedAt: string;
};

export { auditLogsForEntity, type AuditActor } from "./audit";

export function createUser(
  db: AppDatabase,
  input: {
    phoneNumber: string;
    email?: string;
    name?: string;
    roles?: UserRole[];
    defaultLocation?: string;
  },
): UserRecord {
  const now = new Date().toISOString();
  const roles = normalizeRoles(input.roles ?? ["buyer"]);
  const id = randomUUID();

  db.prepare(
    `INSERT INTO users (id, phone_number, email, name, roles_json, default_location, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, required(input.phoneNumber, "User phone number"), optional(input.email), optional(input.name), JSON.stringify(roles), optional(input.defaultLocation), now, now);

  return getUser(db, id);
}

export function getUser(db: AppDatabase, id: string): UserRecord {
  const row = db.prepare("SELECT * FROM users WHERE id = ?").get(id) as UserRow | undefined;

  if (!row) {
    throw new Error(`User not found: ${id}`);
  }

  return mapUser(row);
}

export function findUserByPhoneNumber(db: AppDatabase, phoneNumber: string): UserRecord | undefined {
  const row = db.prepare("SELECT * FROM users WHERE phone_number = ?").get(required(phoneNumber, "User phone number")) as UserRow | undefined;
  return row ? mapUser(row) : undefined;
}

export function addUserRole(db: AppDatabase, userId: string, role: UserRole): UserRecord {
  if (!isUserRole(role)) {
    throw new Error(`Invalid user role: ${role}`);
  }

  const user = getUser(db, userId);

  if (user.roles.includes(role)) {
    return user;
  }

  const roles = normalizeRoles([...user.roles, role]);
  db.prepare("UPDATE users SET roles_json = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(roles), new Date().toISOString(), userId);
  return getUser(db, userId);
}

export function createAddress(
  db: AppDatabase,
  input: {
    userId: string;
    label?: string;
    recipientName: string;
    phoneNumber: string;
    line1: string;
    line2?: string;
    city: string;
    state: string;
    country?: string;
    landmark?: string;
    latitude?: number;
    longitude?: number;
  },
) {
  const now = new Date().toISOString();
  const id = randomUUID();

  db.prepare(
    `INSERT INTO addresses (
      id, user_id, label, recipient_name, phone_number, line_1, line_2, city, state, country, landmark, latitude, longitude, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.userId,
    optional(input.label),
    required(input.recipientName, "Recipient name"),
    required(input.phoneNumber, "Address phone number"),
    required(input.line1, "Address line 1"),
    optional(input.line2),
    required(input.city, "City"),
    required(input.state, "State"),
    input.country ?? "Nigeria",
    optional(input.landmark),
    input.latitude ?? null,
    input.longitude ?? null,
    now,
    now,
  );

  return { id, userId: input.userId, createdAt: now, updatedAt: now };
}

export function createMerchant(
  db: AppDatabase,
  input: {
    ownerUserId: string;
    businessName: string;
    businessType?: string;
    category: string;
    description?: string;
    whatsappNumber: string;
    verificationStatus?: MerchantVerificationStatus;
    kycLevel?: KycLevel;
    pickupAddressId?: string;
    status?: MerchantStatus;
  },
): MerchantRecord {
  const now = new Date().toISOString();
  const id = randomUUID();
  const verificationStatus = input.verificationStatus ?? "unverified";
  const kycLevel = input.kycLevel ?? "none";
  const status = input.status ?? "draft";

  assertMerchantState(verificationStatus, kycLevel, status);

  db.prepare(
    `INSERT INTO merchants (
      id, owner_user_id, business_name, business_type, category, description, whatsapp_number,
      verification_status, kyc_level, pickup_address_id, return_policy_id, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.ownerUserId,
    required(input.businessName, "Business name"),
    optional(input.businessType),
    required(input.category, "Merchant category"),
    optional(input.description),
    required(input.whatsappNumber, "Merchant WhatsApp number"),
    verificationStatus,
    kycLevel,
    optional(input.pickupAddressId),
    null,
    status,
    now,
    now,
  );

  return getMerchant(db, id);
}

export function createStore(
  db: AppDatabase,
  input: {
    merchantId: string;
    name: string;
    slug: string;
    description?: string;
    logoUrl?: string;
    publicCatalogueUrl?: string;
    status?: StoreStatus;
  },
): StoreRecord {
  const now = new Date().toISOString();
  const id = randomUUID();
  const status = input.status ?? "draft";

  if (!isStoreStatus(status)) {
    throw new Error(`Invalid store status: ${status}`);
  }

  db.prepare(
    `INSERT INTO stores (id, merchant_id, name, slug, description, logo_url, public_catalogue_url, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.merchantId,
    required(input.name, "Store name"),
    required(input.slug, "Store slug"),
    optional(input.description),
    optional(input.logoUrl),
    optional(input.publicCatalogueUrl),
    status,
    now,
    now,
  );

  return getStore(db, id);
}

export function getMerchant(db: AppDatabase, id: string): MerchantRecord {
  const row = db.prepare("SELECT * FROM merchants WHERE id = ?").get(id) as MerchantRow | undefined;

  if (!row) {
    throw new Error(`Merchant not found: ${id}`);
  }

  return mapMerchant(row);
}

export function merchantForOwner(db: AppDatabase, ownerUserId: string): MerchantRecord | undefined {
  const row = db.prepare("SELECT * FROM merchants WHERE owner_user_id = ? ORDER BY rowid ASC LIMIT 1").get(required(ownerUserId, "Owner user id")) as
    | MerchantRow
    | undefined;
  return row ? mapMerchant(row) : undefined;
}

export function getStore(db: AppDatabase, id: string): StoreRecord {
  const row = db.prepare("SELECT * FROM stores WHERE id = ?").get(id) as StoreRow | undefined;

  if (!row) {
    throw new Error(`Store not found: ${id}`);
  }

  return mapStore(row);
}

export function storeForMerchant(db: AppDatabase, merchantId: string): StoreRecord | undefined {
  const row = db.prepare("SELECT * FROM stores WHERE merchant_id = ? ORDER BY rowid ASC LIMIT 1").get(required(merchantId, "Merchant id")) as StoreRow | undefined;
  return row ? mapStore(row) : undefined;
}

export function updateMerchantVerificationStatus(
  db: AppDatabase,
  merchantId: string,
  nextStatus: MerchantVerificationStatus,
  actor: AuditActor,
  note?: string,
): MerchantRecord {
  if (!isMerchantVerificationStatus(nextStatus)) {
    throw new Error(`Invalid merchant verification status: ${nextStatus}`);
  }

  const verificationNote = optional(note);
  return updateMerchantField(
    db,
    merchantId,
    "verification_status",
    nextStatus,
    "merchant.verification_status_changed",
    actor,
    verificationNote ? { verificationNote } : undefined,
  );
}

export function updateMerchantStatus(db: AppDatabase, merchantId: string, nextStatus: MerchantStatus, actor: AuditActor): MerchantRecord {
  if (!isMerchantStatus(nextStatus)) {
    throw new Error(`Invalid merchant status: ${nextStatus}`);
  }

  return updateMerchantField(db, merchantId, "status", nextStatus, "merchant.status_changed", actor);
}

function updateMerchantField(
  db: AppDatabase,
  merchantId: string,
  column: "verification_status" | "status",
  nextValue: MerchantVerificationStatus | MerchantStatus,
  action: string,
  actor: AuditActor,
  auditContext?: Record<string, unknown>,
): MerchantRecord {
  const before = getMerchant(db, merchantId);
  const now = new Date().toISOString();

  db.prepare(`UPDATE merchants SET ${column} = ?, updated_at = ? WHERE id = ?`).run(nextValue, now, merchantId);
  const after = getMerchant(db, merchantId);
  const auditAfter = auditContext ? { ...after, ...auditContext } : after;
  insertAuditLog(db, {
    actor,
    action,
    entityType: "merchant",
    entityId: merchantId,
    before,
    after: auditAfter,
  });

  return after;
}

function mapUser(row: UserRow): UserRecord {
  return {
    id: row.id,
    phoneNumber: row.phone_number,
    email: row.email,
    name: row.name,
    roles: normalizeRoles(JSON.parse(row.roles_json) as string[]),
    defaultLocation: row.default_location ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapMerchant(row: MerchantRow): MerchantRecord {
  return {
    id: row.id,
    ownerUserId: row.owner_user_id,
    businessName: row.business_name,
    businessType: row.business_type ?? undefined,
    category: row.category,
    description: row.description,
    whatsappNumber: row.whatsapp_number,
    verificationStatus: row.verification_status,
    kycLevel: row.kyc_level,
    pickupAddressId: row.pickup_address_id ?? undefined,
    returnPolicyId: row.return_policy_id ?? undefined,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapStore(row: StoreRow): StoreRecord {
  return {
    id: row.id,
    merchantId: row.merchant_id,
    name: row.name,
    slug: row.slug,
    description: row.description,
    logoUrl: row.logo_url ?? undefined,
    publicCatalogueUrl: row.public_catalogue_url ?? undefined,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeRoles(roles: readonly string[]): UserRole[] {
  const uniqueRoles = [...new Set(roles)];
  const validatedRoles: UserRole[] = [];

  if (uniqueRoles.length === 0) {
    throw new Error("User must have at least one role.");
  }

  for (const role of uniqueRoles) {
    if (!isUserRole(role)) {
      throw new Error(`Invalid user role: ${role}`);
    }

    validatedRoles.push(role);
  }

  return validatedRoles;
}

function assertMerchantState(verificationStatus: MerchantVerificationStatus, kycLevel: KycLevel, status: MerchantStatus): void {
  if (!isMerchantVerificationStatus(verificationStatus)) {
    throw new Error(`Invalid merchant verification status: ${verificationStatus}`);
  }

  if (!isKycLevel(kycLevel)) {
    throw new Error(`Invalid KYC level: ${kycLevel}`);
  }

  if (!isMerchantStatus(status)) {
    throw new Error(`Invalid merchant status: ${status}`);
  }
}

function required(value: string | undefined, label: string): string {
  const trimmed = value?.trim();

  if (!trimmed) {
    throw new Error(`${label} is required.`);
  }

  return trimmed;
}

function optional(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}
