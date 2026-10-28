/**
 * Homes inspection and listing trust.
 *
 * The mobile track (features 44, 45, 46 and the hire an inspection agent
 * request) talks to this module through the shared session layer. Foundation
 * owns the transport and the route registration; this folder owns the
 * records, the rules and the review surfaces.
 */

export * from "./types";
export { createInspectionTrustStaffPort } from "./staff-port";
export { inspectionTrustFeatureHandler, type InspectionTrustFoundationContext } from "./foundation-adapter";
export {
  InspectionTrustError,
  inspectionBadRequest,
  inspectionConflict,
  inspectionForbidden,
  inspectionNotFound,
  inspectionNotSignedIn,
  hasRole,
  requireRole,
  requireStaff,
  resolveInspectionActor,
} from "./authorization";
export {
  agentCardDigest,
  agentCoversArea,
  getInspectionAgent,
  isAgentEligible,
  listEligibleInspectionAgents,
  listInspectionAgentSlots,
  publishInspectionAgentSlots,
  registerInspectionAgent,
} from "./agents";
export {
  cancelInspectionBooking,
  canSeeBooking,
  canSeeRequest,
  confirmInspectionBooking,
  expireStaleInspectionRequests,
  getInspectionBooking,
  getInspectionBookingForRequest,
  getInspectionRequest,
  listInspectionRequests,
  listRequestSlots,
  requestInspection,
  rescheduleInspectionBooking,
} from "./requests";
export {
  drainInspectionPhotoCleanup,
  disputeInspection,
  getInspectionReport,
  listInspectionEvidence,
  readInspectionEvidencePhoto,
  rateInspectionAgent,
  submitInspectionEvidence,
  submitInspectionReport,
} from "./evidence";
export {
  evaluateListingRiskSignals,
  getListingTrustSummary,
  listOperationsReviewQueue,
  recordIdentityCheck,
  reviewListingRiskSignal,
  reviewListingVerification,
} from "./trust";
export {
  handleInspectionTrustRequest,
  inspectionTrustRoutes,
  INSPECTION_TRUST_ROUTE_MANIFEST,
  type InspectionTrustRoute,
  type InspectionTrustRouteContext,
} from "./routes";
