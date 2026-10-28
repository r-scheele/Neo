export function whatsappBusinessProfile(payload: unknown): Record<string, unknown> | undefined {
  if (!payload || typeof payload !== "object" || !("data" in payload) || !Array.isArray(payload.data)) return undefined;
  const row = payload.data[0];
  if (!row || typeof row !== "object") return undefined;
  if ("business_profile" in row && row.business_profile && typeof row.business_profile === "object") {
    return row.business_profile as Record<string, unknown>;
  }
  return row as Record<string, unknown>;
}
