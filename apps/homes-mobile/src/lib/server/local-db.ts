import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { hosts } from "../../../studio/seed/hosts";
import { photos, photoUrl } from "../../../studio/seed/photos";
import { policies } from "../../../studio/seed/policies";
import { stays } from "../../../studio/seed/stays";
import type { HomeStay, PolicyBlock, RoamPolicy, SearchStay, StayDetails } from "@/lib/stays";

const path = resolve(process.env.LOCAL_DATABASE_PATH || ".local/roam.sqlite");
const databases = globalThis as typeof globalThis & { roamLocalDatabase?: DatabaseSync };

function policyBlocks(lines: string[]): PolicyBlock[] {
  return lines.map((line, index) => ({
    _type: "block",
    _key: String(index),
    style: line.startsWith("## ") ? "h3" : "normal",
    ...(line.startsWith("- ") ? { listItem: "bullet" } : {}),
    children: [{ _key: `${index}-text`, text: line.replace(/^(## |- )/, ""), marks: [] }],
  }));
}

function seedContent(db: DatabaseSync) {
  const seeded = db.prepare("SELECT value FROM meta WHERE key = 'seeded'").get();
  if (seeded) return;
  db.exec("BEGIN");
  try {
    const putPolicy = db.prepare("INSERT OR IGNORE INTO policies (slug, data) VALUES (?, ?)");
    for (const policy of policies) putPolicy.run(policy.slug, JSON.stringify({ ...policy, body: policyBlocks(policy.body) }));
    const putStay = db.prepare("INSERT OR IGNORE INTO stays (slug, type, data) VALUES (?, ?, ?)");
    for (const stay of stays) {
      const cancellation = policies.find((policy) => policy.slug === stay.cancellation);
      const details: StayDetails & { bedrooms: number; neighborhood?: string; vibes: string[]; facts: string[] } = {
      id: stay.slug,
      slug: stay.slug,
      title: stay.title,
      type: stay.type,
      city: stay.city,
      region: stay.region,
      country: stay.country,
      rating: stay.rating,
      reviewCount: stay.reviewCount,
      pricePerNight: stay.pricePerNight,
      cleaningFee: stay.cleaningFee,
      minNights: stay.minNights,
      maxGuests: stay.maxGuests,
      amenities: stay.amenities,
      photos: stay.photos.map((key) => ({ url: photoUrl(photos[key]), alt: photos[key].alt })),
      houseRules: stay.houseRules,
      host: hosts.find((host) => host.slug === stay.host) ?? null,
      cancellationPolicy: cancellation ? { ...cancellation, body: policyBlocks(cancellation.body) } : null,
      policies: policies.filter((policy) => policy.kind !== "cancellation").map((policy) => ({ ...policy, body: policyBlocks(policy.body) })),
      bedrooms: stay.bedrooms,
      neighborhood: stay.neighborhood,
      vibes: stay.vibes,
      facts: stay.facts,
      };
      putStay.run(stay.slug, stay.type, JSON.stringify(details));
    }
    db.prepare("INSERT INTO meta (key, value) VALUES ('seeded', '1')").run();
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function localDb(): DatabaseSync {
  if (databases.roamLocalDatabase) return databases.roamLocalDatabase;
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON");
  db.exec(`CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL,
    first_name TEXT NOT NULL, last_name TEXT NOT NULL DEFAULT '', location TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS auth_attempts (key TEXT PRIMARY KEY, count INTEGER NOT NULL, until INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS stays (slug TEXT PRIMARY KEY, type TEXT NOT NULL, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS policies (slug TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
  seedContent(db);
  databases.roamLocalDatabase = db;
  return db;
}

export function allStays(): (StayDetails & { bedrooms: number; neighborhood?: string; vibes: string[]; facts: string[] })[] {
  return (localDb().prepare("SELECT data FROM stays").all() as { data: string }[]).map(({ data }) => JSON.parse(data));
}

export function getStay(slug: string): StayDetails | null {
  const row = localDb().prepare("SELECT data FROM stays WHERE slug = ?").get(slug) as { data: string } | undefined;
  return row ? JSON.parse(row.data) : null;
}

export function allPolicies(): RoamPolicy[] {
  return (localDb().prepare("SELECT data FROM policies").all() as { data: string }[]).map(({ data }) => JSON.parse(data));
}

export function homeCard(stay: StayDetails): HomeStay {
  return {
    id: stay.id, slug: stay.slug, title: stay.title, type: stay.type,
    city: stay.city, region: stay.region, country: stay.country,
    rating: stay.rating, pricePerNight: stay.pricePerNight,
    imageUrl: stay.photos[0]?.url ?? "", imageAlt: stay.photos[0]?.alt,
  };
}

export function searchCard(stay: StayDetails): SearchStay {
  return { ...homeCard(stay), reviewCount: stay.reviewCount, amenities: stay.amenities, petsAllowed: stay.houseRules.petsAllowed };
}
