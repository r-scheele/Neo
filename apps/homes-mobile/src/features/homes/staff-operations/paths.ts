/**
 * Every staff request path the mobile app can make. They are kept in one
 * place so the client and the backend contract can be checked against each
 * other without running the app.
 */
export const STAFF_API_BASE = "/api/homes/staff-operations";

export function staffQuery(params: Record<string, string | number | undefined>): string {
  const entries = Object.entries(params).filter(([, value]) => value !== undefined && value !== "");
  if (entries.length === 0) return "";
  return `?${entries.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`).join("&")}`;
}

export const staffPaths = {
  overview: () => `${STAFF_API_BASE}/overview`,
  card: () => `${STAFF_API_BASE}/card`,
  moderation: (params: { status?: string; area?: string; limit?: number; offset?: number } = {}) =>
    `${STAFF_API_BASE}/moderation${staffQuery(params)}`,
  moderationListing: (listingId: string) => `${STAFF_API_BASE}/moderation/${encodeURIComponent(listingId)}`,
  reports: (params: { status?: string; listingId?: string; limit?: number; offset?: number } = {}) =>
    `${STAFF_API_BASE}/reports${staffQuery(params)}`,
  reviewReport: (reportId: string) => `${STAFF_API_BASE}/reports/${encodeURIComponent(reportId)}/review`,
  passes: (params: { limit?: number; offset?: number } = {}) => `${STAFF_API_BASE}/passes${staffQuery(params)}`,
  participant: (phone: string) => `${STAFF_API_BASE}/passes/participant${staffQuery({ phone })}`,
  accessProducts: () => `${STAFF_API_BASE}/passes/products`,
  activity: (params: { category?: string; subjectId?: string; limit?: number; offset?: number } = {}) =>
    `${STAFF_API_BASE}/activity${staffQuery(params)}`,
  dashboard: (params: { from?: string; to?: string; area?: string } = {}) => `${STAFF_API_BASE}/dashboard${staffQuery(params)}`,
  launch: () => `${STAFF_API_BASE}/launch`,
  approvedTesters: () => `${STAFF_API_BASE}/launch/testers`,
  stageAction: (actionType: string) => `${STAFF_API_BASE}/actions/${actionType}/stage`,
  confirmAction: (actionType: string) => `${STAFF_API_BASE}/actions/${actionType}/confirm`,
};
