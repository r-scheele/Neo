import type {
  HomesMobileFeatureHandler,
  HomesMobileRouteContext,
  StaffActionType,
  StaffActor,
  StaffOperationsCard,
  StaffOperationsOverview,
} from "./types";
import { StaffCapabilityError } from "./capability";
import { listAbuseReports, startAbuseReportReview } from "./abuse";
import { listActivityHistory } from "./activity";
import { staffPerformanceDashboard } from "./dashboard";
import { getModerationListing, listModerationListings } from "./moderation";
import { findParticipantForStaff, listAccessGrants, listAccessProducts } from "./passes";
import { readLaunchControls } from "./launch";
import { confirmStaffOperation, staffOperationsCard, staffOperationsOverview, stageStaffOperation } from "./service";
import type { StaffInspectionTrustPort, StaffLaunchFlags } from "./types";

export const HOMES_STAFF_OPERATIONS_PREFIXES = ["/api/homes/staff-operations", "/api/homes/staff"] as const;

export type StaffRouteOptions = {
  inspectionTrust?: StaffInspectionTrustPort;
};

const ACTION_TYPES: readonly StaffActionType[] = [
  "register_inspection_agent", "publish_inspection_slots", "assign_inspection_agent",
  "create_access_product", "expire_access_grant", "add_approved_tester", "approve_verified", "reject_verified", "revoke_verified",
  "reject_listing",
  "resolve_abuse_report",
  "activate_access_grant",
  "revoke_access_grant",
  "update_launch_flags",
  "revoke_approved_tester",
];

/**
 * The staff HTTP surface. Every route resolves the staff identity from the
 * verified session and the authority from the role, so the mobile client can
 * never widen its own access.
 */
export const handleHomesStaffOperationsRoute: HomesMobileFeatureHandler = async (ctx) =>
  await handleStaffRoute(ctx, {});

export function createHomesStaffOperationsHandler(options: StaffRouteOptions): HomesMobileFeatureHandler {
  return async (ctx) => await handleStaffRoute(ctx, options);
}

async function handleStaffRoute(ctx: HomesMobileRouteContext, options: StaffRouteOptions): Promise<boolean> {
  const prefix = HOMES_STAFF_OPERATIONS_PREFIXES.find((candidate) => ctx.pathname === candidate || ctx.pathname.startsWith(`${candidate}/`));
  if (!prefix) return false;
  const segments = ctx.pathname.slice(prefix.length).split("/").filter(Boolean);
  try {
    const session = await ctx.requireStaffSession();
    if (!session.isStaff || !session.staffRole || !session.userId) {
      ctx.sendJson(403, { error: "Homes staff operations require a staff role." });
      return true;
    }
    const actor: StaffActor = {
      userId: session.userId,
      role: session.staffRole,
      tenantId: session.tenantId,
      phoneNumber: session.canonicalPhone,
      sessionId: session.sessionId,
      ...(session.displayName ? { name: session.displayName } : {}),
    };
    const route = segments.join("/");
    const method = ctx.method.toUpperCase();

    if (method === "GET" && (route === "" || route === "overview")) {
      const overview: StaffOperationsOverview = await staffOperationsOverview(ctx.db, actor, options);
      ctx.sendJson(200, overview);
      return true;
    }
    if (method === "GET" && route === "card") {
      const card: StaffOperationsCard = await staffOperationsCard(ctx.db, actor);
      ctx.sendJson(200, card);
      return true;
    }
    if (method === "GET" && route === "moderation") {
      ctx.sendJson(200, {
        listings: await listModerationListings(ctx.db, actor, {
          status: ctx.url.searchParams.get("status") ?? undefined,
          areaLabel: ctx.url.searchParams.get("area") ?? undefined,
          limit: numberParam(ctx.url.searchParams.get("limit")),
          offset: numberParam(ctx.url.searchParams.get("offset")),
          inspectionTrust: options.inspectionTrust,
        }),
      });
      return true;
    }
    if (method === "GET" && segments[0] === "moderation" && segments.length === 2) {
      ctx.sendJson(200, { listing: await getModerationListing(ctx.db, actor, segments[1], options.inspectionTrust) });
      return true;
    }
    if (method === "GET" && route === "reports") {
      ctx.sendJson(200, {
        reports: await listAbuseReports(ctx.db, actor, {
          status: ctx.url.searchParams.get("status") ?? undefined,
          listingId: ctx.url.searchParams.get("listingId") ?? undefined,
          limit: numberParam(ctx.url.searchParams.get("limit")),
          offset: numberParam(ctx.url.searchParams.get("offset")),
        }),
      });
      return true;
    }
    if (method === "POST" && segments[0] === "reports" && segments[2] === "review" && segments.length === 3) {
      await ctx.readJsonBody();
      ctx.sendJson(200, {
        report: await ctx.db.transaction(async transaction => await startAbuseReportReview(transaction, {
          actor,
          reportId: segments[1],
          sourceEventId: `staff-review:${session.sessionId}:${segments[1]}`,
          traceId: traceId(ctx),
        })),
      });
      return true;
    }
    if (method === "GET" && route === "passes") {
      ctx.sendJson(200, {
        products: await listAccessProducts(ctx.db, actor),
        grants: await listAccessGrants(ctx.db, actor, {
          status: ctx.url.searchParams.get("status") ?? undefined,
          limit: numberParam(ctx.url.searchParams.get("limit")),
          offset: numberParam(ctx.url.searchParams.get("offset")),
        }),
      });
      return true;
    }
    if (method === "GET" && route === "passes/participant") {
      const phone = ctx.url.searchParams.get("phone") ?? "";
      ctx.sendJson(200, await findParticipantForStaff(ctx.db, actor, phone));
      return true;
    }
    if (method === "GET" && route === "activity") {
      ctx.sendJson(200, {
        entries: await listActivityHistory(ctx.db, actor, {
          category: (ctx.url.searchParams.get("category") ?? "all") as never,
          subjectId: ctx.url.searchParams.get("subjectId") ?? undefined,
          actorId: ctx.url.searchParams.get("actorId") ?? undefined,
          fromTimestamp: ctx.url.searchParams.get("from") ?? undefined,
          toTimestamp: ctx.url.searchParams.get("to") ?? undefined,
          limit: numberParam(ctx.url.searchParams.get("limit")),
          offset: numberParam(ctx.url.searchParams.get("offset")),
        }),
      });
      return true;
    }
    if (method === "GET" && route === "dashboard") {
      ctx.sendJson(200, await staffPerformanceDashboard(ctx.db, actor, {
        fromTimestamp: ctx.url.searchParams.get("from") ?? undefined,
        toTimestamp: ctx.url.searchParams.get("to") ?? undefined,
        areaLabel: ctx.url.searchParams.get("area") ?? undefined,
      }));
      return true;
    }
    if (method === "GET" && route === "launch") {
      ctx.sendJson(200, await readLaunchControls(ctx.db, actor));
      return true;
    }
    if (method === "POST" && segments[0] === "actions" && segments[2] === "stage" && segments.length === 3) {
      const actionType = segments[1] as StaffActionType;
      if (!ACTION_TYPES.includes(actionType)) {
        ctx.sendJson(400, { error: "Unknown Homes staff action." });
        return true;
      }
      const body = readActionBody(await ctx.readJsonBody(), false);
      ctx.sendJson(200, await stageStaffOperation(ctx.db, actor, {
        actionType,
        subjectId: body.subjectId ?? "",
        reason: body.reason ?? "",
        options: body.options ?? {},
        expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
        inspectionTrust: options.inspectionTrust,
      }));
      return true;
    }
    if (method === "POST" && segments[0] === "actions" && segments[2] === "confirm" && segments.length === 3) {
      const actionType = segments[1] as StaffActionType;
      if (!ACTION_TYPES.includes(actionType)) {
        ctx.sendJson(400, { error: "Unknown Homes staff action." });
        return true;
      }
      const body = readActionBody(await ctx.readJsonBody(), true);
      ctx.sendJson(200, await confirmStaffOperation(ctx.db, actor, {
        actionType,
        subjectId: body.subjectId ?? "",
        token: body.token ?? "",
        sourceEventId: `staff-confirm:${body.subjectId}:${Date.now()}`,
        traceId: traceId(ctx),
        inspectionTrust: options.inspectionTrust,
      }));
      return true;
    }
    ctx.sendJson(404, { error: "Homes staff operation not found." });
    return true;
  } catch (error) {
    if (ctx.res.headersSent) return true;
    if (error instanceof StaffCapabilityError) {
      ctx.sendJson(403, { error: error.message, code: error.code });
      return true;
    }
    if (error && typeof error === "object" && "status" in error && (error.status === 401 || error.status === 403)) {
      ctx.sendJson(error.status, { error: error instanceof Error ? error.message : "Staff session required." });
      return true;
    }
    const message = error instanceof Error ? error.message : "Homes staff operation failed.";
    ctx.sendJson(400, { error: message });
    return true;
  }
}

function numberParam(value: string | null): number | undefined {
  if (!value) return undefined;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 100000) throw new Error("Page values must be nonnegative whole numbers up to 100000.");
  return parsed;
}

function traceId(ctx: HomesMobileRouteContext): string {
  const header = ctx.req.headers["x-request-id"];
  const value = Array.isArray(header) ? header[0] : header;
  return value && value.trim() ? value.trim() : `homes-staff:${Date.now()}`;
}

export type { StaffLaunchFlags };

function readActionBody(value: unknown, confirm: boolean): { subjectId: string; reason: string; token: string; options: Record<string, string> } {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("An action object is required.");
  const body = value as Record<string, unknown>;
  const text = (key: string, max: number) => {
    const item = body[key];
    if (typeof item !== "string" || !item.trim() || item.length > max) throw new Error(`Invalid ${key}.`);
    return item.trim();
  };
  const allowed = confirm ? ["subjectId", "token"] : ["subjectId", "reason", "options"];
  if (Object.keys(body).some(key => !allowed.includes(key))) throw new Error("Unknown action input.");
  const options = body.options ?? {};
  if (!options || typeof options !== "object" || Array.isArray(options) || Object.entries(options).some(([key, value]) => key.length > 100 || typeof value !== "string" || value.length > 10000)) throw new Error("Action options must contain text values.");
  return { subjectId: text("subjectId", 200), reason: confirm ? "" : text("reason", 1000), token: confirm ? text("token", 2000) : "", options: options as Record<string, string> };
}
