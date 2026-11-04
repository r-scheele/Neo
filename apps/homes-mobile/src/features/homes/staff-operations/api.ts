import { apiJson } from "@/lib/local-api";

import { staffPaths } from "./paths";
import type {
  StaffAbuseReportItem,
  StaffAccessGrantItem,
  StaffAccessProduct,
  StaffActionType,
  StaffActivityEntry,
  StaffConfirmationStage,
  StaffDashboard,
  StaffLaunchControls,
  StaffListingItem,
  StaffOverview,
} from "./types";

/**
 * The staff API client. Every call carries the signed-in Homes session, and
 * the backend decides what the session may do; nothing here decides access.
 */
export const staffApi = {
  overview: () => apiJson<StaffOverview>(staffPaths.overview()),
  listings: (params: { status?: string; area?: string; limit?: number; offset?: number } = {}) =>
    apiJson<{ listings: StaffListingItem[] }>(staffPaths.moderation(params)),
  reports: (params: { status?: string; listingId?: string; limit?: number; offset?: number } = {}) =>
    apiJson<{ reports: StaffAbuseReportItem[] }>(staffPaths.reports(params)),
  passes: (params: { limit?: number; offset?: number } = {}) =>
    apiJson<{ products: StaffAccessProduct[]; grants: StaffAccessGrantItem[] }>(staffPaths.passes(params)),
  activity: (params: { category?: string; subjectId?: string; limit?: number; offset?: number } = {}) =>
    apiJson<{ entries: StaffActivityEntry[] }>(staffPaths.activity(params)),
  dashboard: (params: { from?: string; to?: string; area?: string } = {}) =>
    apiJson<StaffDashboard>(staffPaths.dashboard(params)),
  launch: () => apiJson<StaffLaunchControls>(staffPaths.launch()),
  participant: (phone: string) =>
    apiJson<{ participantId: string; phoneMasked: string }>(staffPaths.participant(phone)),
  reviewReport: (id: string) =>
    apiJson(staffPaths.reviewReport(id), { method: "POST", body: "{}" }),
  stageAction: (actionType: StaffActionType, body: { subjectId: string; reason: string; options?: Record<string, string> }) =>
    apiJson<StaffConfirmationStage>(staffPaths.stageAction(actionType), {
      method: "POST",
      body: JSON.stringify(body),
    }),
  confirmAction: (actionType: StaffActionType, body: { subjectId: string; token: string }) =>
    apiJson<{ actionType: StaffActionType; subjectId: string; outcome: string }>(staffPaths.confirmAction(actionType), {
      method: "POST",
      body: JSON.stringify(body),
    }),
};
