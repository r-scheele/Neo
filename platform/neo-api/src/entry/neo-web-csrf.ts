import { randomBytes, timingSafeEqual } from "node:crypto";

// Give each rendered form a different representation of the same CSRF proof before compression.
export function maskNeoWebCsrf(proof: Buffer): string {
  const mask = randomBytes(proof.length);
  const masked = Buffer.from(proof.map((byte, index) => byte ^ mask[index]!));
  return Buffer.concat([mask, masked]).toString("base64url");
}

export function verifyNeoWebCsrf(proof: Buffer, field: unknown): boolean {
  if (typeof field !== "string" || !/^(?:[A-Za-z0-9_-]{43}|[A-Za-z0-9_-]{86})$/.test(field)) return false;
  const decoded = Buffer.from(field, "base64url");
  // Remove unmasked proof support on 2027-02-01, after allowing pre-rollout forms time to expire.
  const supplied = decoded.length === proof.length * 2
    ? decoded.subarray(0, proof.length).map((byte, index) => byte ^ decoded[index + proof.length]!)
    : decoded;
  return supplied.length === proof.length && timingSafeEqual(supplied, proof);
}
