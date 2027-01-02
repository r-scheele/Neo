import { randomUUID } from "node:crypto";

import { type AuditActor, auditLogsForEntity, insertAuditLogAsync } from "../shared/audit";
import type { AppDatabase } from "../shared/db";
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
} from "../shared/domain";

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

type AddressRow = {
  id: string;
  user_id: string;
  label: string | null;
  recipient_name: string;
  phone_number: string;
  line_1: string;
  line_2: string | null;
  city: string;
  state: string;
  country: string;
  landmark: string | null;
  delivery_instructions: string | null;
  preferred_delivery_window: string | null;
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
  name_changed_at: string | null;
  name_changed_by_user_id: string | null;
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

export type StoreRecord = Omit<StoreRow, "merchant_id" | "logo_url" | "public_catalogue_url" | "name_changed_at" | "name_changed_by_user_id" | "created_at" | "updated_at"> & {
  merchantId: string;
  logoUrl?: string;
  publicCatalogueUrl?: string;
  nameChangedAt?: string;
  nameChangedByUserId?: string;
  createdAt: string;
  updatedAt: string;
};

export { auditLogsForEntity, type AuditActor } from "../shared/audit";

export async function createUser(
  db: AppDatabase,
  input: {
    phoneNumber: string;
    email?: string;
    name?: string;
    roles?: UserRole[];
    defaultLocation?: string;
  },
): Promise<UserRecord> {
  const now = new Date().toISOString();
  const roles = normalizeRoles(input.roles ?? ["buyer"]);
  const id = randomUUID();
  const phoneNumber = required(input.phoneNumber, "User phone number");
  const email = optional(input.email);
  const name = optional(input.name);
  const defaultLocation = optional(input.defaultLocation);

  await db.execute(
    `INSERT INTO users (id, phone_number, email, name, roles_json, default_location, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [id, phoneNumber, email, name, JSON.stringify(roles), defaultLocation, now, now],
  );

  return { id, phoneNumber, email, name, roles, defaultLocation: defaultLocation ?? undefined, createdAt: now, updatedAt: now };
}

export async function getUser(db: AppDatabase, id: string): Promise<UserRecord> {
  const row = await db.queryOne<UserRow>("SELECT * FROM users WHERE id = $1", [id]);

  if (!row) {
    throw new Error(`User not found: ${id}`);
  }

  return mapUser(row);
}

/** `getUser` for several ids in one read. Throws the same error when any of them is missing. */
export async function getUsers(db: AppDatabase, ids: string[]): Promise<Map<string, UserRecord>> {
  if (ids.length === 0) return new Map();
  const uniqueIds = [...new Set(ids)];
  const rows = await db.query<UserRow>("SELECT * FROM users WHERE id = ANY($1::text[])", [uniqueIds]);
  const users = new Map(rows.map((row) => [row.id, mapUser(row)]));
  const missing = uniqueIds.find((id) => !users.has(id));
  if (missing !== undefined) throw new Error(`User not found: ${missing}`);
  return users;
}

export async function findUserByPhoneNumber(db: AppDatabase, phoneNumber: string): Promise<UserRecord | undefined> {
  const row = await db.queryOne<UserRow>("SELECT * FROM users WHERE phone_number = $1", [required(phoneNumber, "User phone number")]);
  return row ? mapUser(row) : undefined;
}

export async function addUserRole(db: AppDatabase, userId: string, role: UserRole): Promise<UserRecord> {
  if (!isUserRole(role)) {
    throw new Error(`Invalid user role: ${role}`);
  }

  const user = await getUser(db, userId);

  if (user.roles.includes(role)) {
    return user;
  }

  const roles = normalizeRoles([...user.roles, role]);
  await db.execute("UPDATE users SET roles_json = $1, updated_at = $2 WHERE id = $3", [JSON.stringify(roles), new Date().toISOString(), userId]);
  return await getUser(db, userId);
}

export async function createAddress(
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
    deliveryInstructions?: string;
    preferredDeliveryWindow?: string;
  },
): Promise<{ id: string; userId: string; createdAt: string; updatedAt: string }> {
  const now = new Date().toISOString();
  const id = randomUUID();

  await db.execute(
    `INSERT INTO addresses (
      id, user_id, label, recipient_name, phone_number, line_1, line_2, city, state, country, landmark, latitude, longitude,
      delivery_instructions, preferred_delivery_window, created_at, updated_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
    [id, input.userId, optional(input.label), required(input.recipientName, "Recipient name"), required(input.phoneNumber, "Address phone number"),
    required(input.line1, "Address line 1"), optional(input.line2), required(input.city, "City"), required(input.state, "State"),
    input.country ?? "Nigeria", optional(input.landmark), input.latitude ?? null, input.longitude ?? null,
    optional(input.deliveryInstructions), optional(input.preferredDeliveryWindow), now, now],
  );

  return { id, userId: input.userId, createdAt: now, updatedAt: now };
}

export type AddressRecord = {
  id: string;
  userId: string;
  label?: string;
  recipientName: string;
  phoneNumber: string;
  line1: string;
  line2?: string;
  city: string;
  state: string;
  country: string;
  landmark?: string;
  deliveryInstructions?: string;
  preferredDeliveryWindow?: string;
  createdAt: string;
  updatedAt: string;
};

export async function addressForUser(db: AppDatabase, addressId: string, userId: string): Promise<AddressRecord | undefined> {
  const row = await db.queryOne<AddressRow>("SELECT * FROM addresses WHERE id = $1 AND user_id = $2", [required(addressId, "Address id"), required(userId, "Address owner")]);
  return row ? mapAddress(row) : undefined;
}

export async function setMerchantPickupAddress(
  db: AppDatabase,
  input: {
    actorUserId: string;
    merchantId: string;
    recipientName: string;
    phoneNumber: string;
    line1: string;
    line2?: string;
    city: string;
    state: string;
    country?: string;
    landmark?: string;
    deliveryInstructions?: string;
  },
): Promise<{ merchant: MerchantRecord; address: AddressRecord }> {
  return await db.transaction(async (transaction) => {
    const before = await getMerchant(transaction, input.merchantId);
    if (before.ownerUserId !== input.actorUserId) throw new Error("Only the shop owner can change its private courier handoff point.");
    const created = await createAddress(transaction, {
      userId: input.actorUserId,
      label: "Private courier handoff",
      recipientName: input.recipientName,
      phoneNumber: input.phoneNumber,
      line1: input.line1,
      line2: input.line2,
      city: input.city,
      state: input.state,
      country: input.country,
      landmark: input.landmark,
      deliveryInstructions: input.deliveryInstructions,
    });
    const now = new Date().toISOString();
    await transaction.execute("UPDATE merchants SET pickup_address_id = $1, updated_at = $2 WHERE id = $3 AND owner_user_id = $4", [created.id, now, before.id, input.actorUserId]);
    const after = await getMerchant(transaction, before.id);
    await insertAuditLogAsync(transaction, {
      actor: { actorType: "user", actorId: input.actorUserId },
      action: "merchant.private_handoff_updated",
      entityType: "merchant",
      entityId: before.id,
      before: { pickupAddressConfigured: Boolean(before.pickupAddressId) },
      after: { pickupAddressConfigured: true },
    });
    const address = await addressForUser(transaction, created.id, input.actorUserId);
    if (!address) throw new Error("The private courier handoff point could not be saved.");
    return { merchant: after, address };
  });
}

export async function createMerchant(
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
): Promise<MerchantRecord> {
  const now = new Date().toISOString();
  const id = randomUUID();
  const verificationStatus = input.verificationStatus ?? "unverified";
  const kycLevel = input.kycLevel ?? "none";
  const status = input.status ?? "draft";
  const businessName = required(input.businessName, "Business name");
  const businessType = optional(input.businessType);
  const category = required(input.category, "Merchant category");
  const description = optional(input.description);
  const whatsappNumber = required(input.whatsappNumber, "Merchant WhatsApp number");
  const pickupAddressId = optional(input.pickupAddressId);

  assertMerchantState(verificationStatus, kycLevel, status);

  await db.execute(
    `INSERT INTO merchants (
      id, owner_user_id, business_name, business_type, category, description, whatsapp_number,
      verification_status, kyc_level, pickup_address_id, return_policy_id, status, created_at, updated_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
    [id, input.ownerUserId, businessName, businessType, category, description, whatsappNumber, verificationStatus, kycLevel,
    pickupAddressId, null, status, now, now],
  );

  return {
    id,
    ownerUserId: input.ownerUserId,
    businessName,
    businessType: businessType ?? undefined,
    category,
    description,
    whatsappNumber,
    verificationStatus,
    kycLevel,
    pickupAddressId: pickupAddressId ?? undefined,
    returnPolicyId: undefined,
    status,
    createdAt: now,
    updatedAt: now,
  };
}

export async function createStore(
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
): Promise<StoreRecord> {
  const now = new Date().toISOString();
  const id = randomUUID();
  const status = input.status ?? "draft";
  const name = required(input.name, "Store name");
  const slug = required(input.slug, "Store slug");
  const description = optional(input.description);
  const logoUrl = optional(input.logoUrl);
  const publicCatalogueUrl = optional(input.publicCatalogueUrl);

  if (!isStoreStatus(status)) {
    throw new Error(`Invalid store status: ${status}`);
  }

  await db.execute(
    `INSERT INTO stores (id, merchant_id, name, slug, description, logo_url, public_catalogue_url, status, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [id, input.merchantId, name, slug, description, logoUrl, publicCatalogueUrl, status, now, now],
  );

  return {
    id,
    merchantId: input.merchantId,
    name,
    slug,
    description,
    logoUrl: logoUrl ?? undefined,
    publicCatalogueUrl: publicCatalogueUrl ?? undefined,
    status,
    nameChangedAt: undefined,
    nameChangedByUserId: undefined,
    createdAt: now,
    updatedAt: now,
  };
}

export async function getMerchant(db: AppDatabase, id: string): Promise<MerchantRecord> {
  const row = await db.queryOne<MerchantRow>("SELECT * FROM merchants WHERE id = $1", [id]);

  if (!row) {
    throw new Error(`Merchant not found: ${id}`);
  }

  return mapMerchant(row);
}

export async function merchantForOwner(db: AppDatabase, ownerUserId: string): Promise<MerchantRecord | undefined> {
  const row = await db.queryOne<MerchantRow>("SELECT * FROM merchants WHERE owner_user_id = $1 ORDER BY created_at ASC, id ASC LIMIT 1", [required(ownerUserId, "Owner user id")]);
  return row ? mapMerchant(row) : undefined;
}

export async function getStore(db: AppDatabase, id: string): Promise<StoreRecord> {
  const row = await db.queryOne<StoreRow>("SELECT * FROM stores WHERE id = $1", [id]);

  if (!row) {
    throw new Error(`Store not found: ${id}`);
  }

  return mapStore(row);
}

export async function storeForMerchant(db: AppDatabase, merchantId: string): Promise<StoreRecord | undefined> {
  const row = await db.queryOne<StoreRow>("SELECT * FROM stores WHERE merchant_id = $1 ORDER BY created_at ASC, id ASC LIMIT 1", [required(merchantId, "Merchant id")]);
  return row ? mapStore(row) : undefined;
}

export async function updateMerchantVerificationStatus(
  db: AppDatabase,
  merchantId: string,
  nextStatus: MerchantVerificationStatus,
  actor: AuditActor,
  note?: string,
): Promise<MerchantRecord> {
  if (!isMerchantVerificationStatus(nextStatus)) {
    throw new Error(`Invalid merchant verification status: ${nextStatus}`);
  }

  const verificationNote = optional(note);
  return await updateMerchantField(
    db,
    merchantId,
    "verification_status",
    nextStatus,
    "merchant.verification_status_changed",
    actor,
    verificationNote ? { verificationNote } : undefined,
  );
}

export async function updateMerchantStatus(db: AppDatabase, merchantId: string, nextStatus: MerchantStatus, actor: AuditActor): Promise<MerchantRecord> {
  if (!isMerchantStatus(nextStatus)) {
    throw new Error(`Invalid merchant status: ${nextStatus}`);
  }

  return await updateMerchantField(db, merchantId, "status", nextStatus, "merchant.status_changed", actor);
}

async function updateMerchantField(
  db: AppDatabase,
  merchantId: string,
  column: "verification_status" | "status",
  nextValue: MerchantVerificationStatus | MerchantStatus,
  action: string,
  actor: AuditActor,
  auditContext?: Record<string, unknown>,
): Promise<MerchantRecord> {
  const before = await getMerchant(db, merchantId);
  const now = new Date().toISOString();

  await db.execute(`UPDATE merchants SET ${column} = $1, updated_at = $2 WHERE id = $3`, [nextValue, now, merchantId]);
  const after = await getMerchant(db, merchantId);
  const auditAfter = auditContext ? { ...after, ...auditContext } : after;
  await insertAuditLogAsync(db, {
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
    roles: storedRoles(row.roles_json),
    defaultLocation: row.default_location ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapAddress(row: AddressRow): AddressRecord {
  return {
    id: row.id,
    userId: row.user_id,
    label: row.label ?? undefined,
    recipientName: row.recipient_name,
    phoneNumber: row.phone_number,
    line1: row.line_1,
    line2: row.line_2 ?? undefined,
    city: row.city,
    state: row.state,
    country: row.country,
    landmark: row.landmark ?? undefined,
    deliveryInstructions: row.delivery_instructions ?? undefined,
    preferredDeliveryWindow: row.preferred_delivery_window ?? undefined,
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
    nameChangedAt: row.name_changed_at ?? undefined,
    nameChangedByUserId: row.name_changed_by_user_id ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// A canonical Neo identity created by Homes entry or the participant backfill has no product
// role until a Commerce flow grants one. Reading it yields no roles (and no privileges);
// writes still require at least one valid role.
function storedRoles(rolesJson: string): UserRole[] {
  const roles = JSON.parse(rolesJson) as string[];
  return Array.isArray(roles) && roles.length === 0 ? [] : normalizeRoles(roles);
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
