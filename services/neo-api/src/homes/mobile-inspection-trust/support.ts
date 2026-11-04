import { createHash } from "node:crypto";

import { inspectionBadRequest } from "./authorization";

/** Keeps user and staff text inside a bounded, printable length. */
export function boundedText(value: unknown, label: string, maxLength: number): string {
  if (typeof value !== "string") throw inspectionBadRequest(`${label} is required.`);
  const trimmed = value.trim();
  if (!trimmed) throw inspectionBadRequest(`${label} is required.`);
  if (trimmed.length > maxLength) throw inspectionBadRequest(`${label} must be ${maxLength} characters or fewer.`);
  return trimmed;
}

export function optionalText(value: unknown, label: string, maxLength: number): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  return boundedText(value, label, maxLength);
}

export function boundedInteger(value: unknown, label: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw inspectionBadRequest(`${label} must be a whole number between ${min} and ${max}.`);
  }
  return value;
}

export function isoTimestamp(value: unknown, label: string): string {
  const text = boundedText(value, label, 40);
  const parsed = Date.parse(text);
  if (!Number.isFinite(parsed)) throw inspectionBadRequest(`${label} must be an ISO timestamp.`);
  return new Date(parsed).toISOString();
}

export function parseJsonObject(value: string | null | undefined): Record<string, unknown> {
  if (!value) return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function parseJsonArray(value: string | null | undefined): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

export function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Case and space insensitive comparison for area labels. */
export function normalizeArea(value: string | null | undefined): string {
  return (value ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}
