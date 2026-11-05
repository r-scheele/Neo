import { syncHomesMobileNotifications } from "./events";
import type { AppDatabase } from "../../shared/db";
import { listHomesSearchAlertConsents, readHomesAlertPreferenceOptions, setHomesSearchAlertConsent } from "./alert-consents";
import {
  listHomesDeviceTokens,
  registerHomesDeviceToken,
  revokeHomesDeviceToken,
  revokeHomesDeviceTokensForSession,
} from "./devices";
import { listHomesHelpTopics, readHomesHelpTopic } from "./help";
import {
  homesNotificationKind,
  listHomesDeviceNotifications,
  markHomesDeviceNotificationRead,
  readHomesDeviceNotification,
  readHomesNotificationPreferences,
  updateHomesNotificationPreference,
} from "./notifications";
import {
  confirmHomesPrivacyRequest,
  createHomesPrivacyRequest,
  listHomesPrivacyRequests,
  readHomesListingView,
  readHomesPrivacySettings,
  updateHomesPrivacySettings,
} from "./privacy";
import { listHomesListingReports, listHomesReportReasons, submitHomesListingReport } from "./reports";
import { authorizeHomesNotificationTarget } from "./targets";
import {
  homesDevicePlatform,
  homesPrivacyRequestType,
  type HomesMobileFeatureHandler,
  type HomesMobilePrivacyRouteContext,
  type HomesMobilePrivacySession,
} from "./types";

const PREFIXES = [
  "/api/homes/privacy-notifications",
  "/api/homes/notifications",
  "/api/homes/reports",
  "/api/homes/privacy",
  "/api/homes/help",
] as const;

export const HOMES_PRIVACY_NOTIFICATIONS_FEATURE_HANDLER: HomesMobileFeatureHandler = async (ctx) => {
  const segments = routeSegments(ctx.pathname);
  if (!segments) return false;
  const db = ctx.db;
  try {
    if (segments[0] === "help" && ctx.method === "GET") return await handleHelp(ctx, segments);
    const session = await ctx.requireSession();
    switch (segments[0]) {
      case "settings":
        return await handleSettings(ctx, db, session, segments);
      case "alert-consents":
        return await handleAlertConsents(ctx, db, session, segments);
      case "devices":
        return await handleDevices(ctx, db, session, segments);
      case "notifications":
        return await handleNotifications(ctx, db, session, segments);
      case "report-reasons":
        ctx.sendJson(200, { reasons: await listHomesReportReasons(db) });
        return true;
      case "reports":
        return await handleReports(ctx, db, session, segments);
      case "privacy":
        return await handlePrivacy(ctx, db, session, segments);
      case "listings":
        return await handleListingView(ctx, db, session, segments);
      case "help":
        return await handleHelp(ctx, segments);
      default:
        return false;
    }
  } catch (error) {
    ctx.sendJson(errorStatus(error), { error: error instanceof Error ? error.message : "Homes request failed." });
    return true;
  }
};

async function handleSettings(
  ctx: HomesMobilePrivacyRouteContext,
  db: AppDatabase,
  session: HomesMobilePrivacySession,
  segments: string[],
): Promise<boolean> {
  if (segments.length === 1 && ctx.method === "GET") {
    ctx.sendJson(200, await settingsBundle(db, session));
    return true;
  }
  if (segments.length === 1 && ctx.method === "PUT") {
    const body = await ctx.readJsonBody<{ kind?: unknown; enabled?: unknown }>();
    const kind = await homesNotificationKind(db, body.kind);
    if (typeof body.enabled !== "boolean") throw new Error("Homes notification setting needs an enabled flag.");
    const preference = await updateHomesNotificationPreference(db, {
      tenantId: session.tenantId,
      participantId: session.participantId,
      kind,
      enabled: body.enabled,
    });
    ctx.sendJson(200, { preference, preferences: await readHomesNotificationPreferences(db, { tenantId: session.tenantId, participantId: session.participantId }) });
    return true;
  }
  return false;
}

async function handleAlertConsents(
  ctx: HomesMobilePrivacyRouteContext,
  db: AppDatabase,
  session: HomesMobilePrivacySession,
  segments: string[],
): Promise<boolean> {
  if (segments.length === 1 && ctx.method === "GET") {
    ctx.sendJson(200, {
      searches: await listHomesSearchAlertConsents(db, { tenantId: session.tenantId, participantId: session.participantId }),
      allowedPreferences: await readHomesAlertPreferenceOptions(db),
    });
    return true;
  }
  if (segments.length === 2 && ctx.method === "PUT") {
    const body = await ctx.readJsonBody<{ consent?: unknown; preference?: unknown; sourceEventId?: unknown }>();
    if (typeof body.consent !== "boolean") throw new Error("Homes alert consent needs a consent flag.");
    if (typeof body.sourceEventId !== "string" || !body.sourceEventId.trim()) throw new Error("Homes alert consent needs a source event.");
    const search = await setHomesSearchAlertConsent(db, {
      tenantId: session.tenantId,
      participantId: session.participantId,
      searchId: segments[1] as string,
      consent: body.consent,
      ...(typeof body.preference === "string" ? { preference: body.preference } : {}),
      sourceEventId: body.sourceEventId,
    });
    ctx.sendJson(200, { search: search });
    return true;
  }
  return false;
}

async function handleDevices(
  ctx: HomesMobilePrivacyRouteContext,
  db: AppDatabase,
  session: HomesMobilePrivacySession,
  segments: string[],
): Promise<boolean> {
  if (segments.length === 1 && ctx.method === "POST") {
    const body = await ctx.readJsonBody<{ platform?: unknown; pushToken?: unknown; appVersion?: unknown }>();
    if (typeof body.pushToken !== "string") throw new Error("Homes device registration needs a push token.");
    const registered = await registerHomesDeviceToken(db, {
      tenantId: session.tenantId,
      participantId: session.participantId,
      sessionId: session.sessionId,
      platform: homesDevicePlatform(body.platform),
      pushToken: body.pushToken,
      appVersion: typeof body.appVersion === "string" ? body.appVersion : null,
    });
    ctx.sendJson(200, { device: registered.token, created: registered.created, replacedAccount: registered.replacedAccount });
    return true;
  }
  if (segments.length === 1 && ctx.method === "GET") {
    ctx.sendJson(200, { devices: await listHomesDeviceTokens(db, { tenantId: session.tenantId, participantId: session.participantId }) });
    return true;
  }
  if (segments[1] === "revoke-session" && segments.length === 2 && ctx.method === "POST") {
    const revoked = await revokeHomesDeviceTokensForSession(db, {
      tenantId: session.tenantId,
      sessionId: session.sessionId,
      reason: "signed_out_by_owner",
    });
    ctx.sendJson(200, { revoked });
    return true;
  }
  if (segments.length === 2 && ctx.method === "DELETE") {
    const revoked = await revokeHomesDeviceToken(db, {
      tenantId: session.tenantId,
      participantId: session.participantId,
      deviceId: segments[1] as string,
    });
    if (!revoked) {
      ctx.sendJson(404, { error: "Homes device is not available for this participant." });
      return true;
    }
    ctx.sendJson(200, { revoked: true });
    return true;
  }
  return false;
}

async function handleNotifications(
  ctx: HomesMobilePrivacyRouteContext,
  db: AppDatabase,
  session: HomesMobilePrivacySession,
  segments: string[],
): Promise<boolean> {
  if (segments.length === 1 && ctx.method === "GET") {
    await syncHomesMobileNotifications(db, { tenantId: session.tenantId, participantId: session.participantId });
    const limit = Number(ctx.url.searchParams.get("limit") ?? "50");
    ctx.sendJson(200, {
      notifications: await listHomesDeviceNotifications(db, {
        tenantId: session.tenantId,
        participantId: session.participantId,
        ...(Number.isFinite(limit) ? { limit } : {}),
      }),
    });
    return true;
  }
  if (segments.length === 3 && segments[2] === "read" && ctx.method === "POST") {
    const read = await markHomesDeviceNotificationRead(db, {
      tenantId: session.tenantId,
      participantId: session.participantId,
      notificationId: segments[1] as string,
    });
    ctx.sendJson(200, { read });
    return true;
  }
  if (segments.length === 3 && segments[2] === "target" && ctx.method === "GET") {
    const notification = await readHomesDeviceNotification(db, {
      tenantId: session.tenantId,
      participantId: session.participantId,
      notificationId: segments[1] as string,
    });
    if (!notification) {
      ctx.sendJson(404, { error: "Homes notification is not available for this participant." });
      return true;
    }
    const target = await authorizeHomesNotificationTarget(db, {
      tenantId: session.tenantId,
      participantId: session.participantId,
      targetType: notification.targetType,
      targetId: notification.targetId,
    });
    ctx.sendJson(200, { notification, target });
    return true;
  }
  return false;
}

async function handleReports(
  ctx: HomesMobilePrivacyRouteContext,
  db: AppDatabase,
  session: HomesMobilePrivacySession,
  segments: string[],
): Promise<boolean> {
  if (segments[1] === "reasons" && segments.length === 2 && ctx.method === "GET") {
    ctx.sendJson(200, { reasons: await listHomesReportReasons(db) });
    return true;
  }
  if (segments.length === 1 && ctx.method === "GET") {
    ctx.sendJson(200, { reports: await listHomesListingReports(db, { tenantId: session.tenantId, reporterParticipantId: session.participantId }) });
    return true;
  }
  if (segments.length === 1 && ctx.method === "POST") {
    const body = await ctx.readJsonBody<{
      listingId?: unknown; reasonCode?: unknown; details?: unknown; evidence?: unknown; sourceEventId?: unknown;
    }>();
    if (typeof body.listingId !== "string" || !body.listingId.trim()) throw new Error("Homes report needs the listing to report.");
    if (typeof body.reasonCode !== "string" || !body.reasonCode.trim()) throw new Error("Homes report needs a reason.");
    if (typeof body.sourceEventId !== "string" || !body.sourceEventId.trim()) throw new Error("Homes report needs a source event.");
    const evidence = Array.isArray(body.evidence)
      ? body.evidence.filter((item): item is { kind: string; note?: string } => !!item && typeof (item as { kind?: unknown }).kind === "string")
      : [];
    const report = await submitHomesListingReport(db, {
      tenantId: session.tenantId,
      listingId: body.listingId,
      reporterParticipantId: session.participantId,
      reasonCode: body.reasonCode,
      ...(typeof body.details === "string" ? { details: body.details } : {}),
      evidence,
      sourceEventId: body.sourceEventId,
    });
    ctx.sendJson(201, { report });
    return true;
  }
  return false;
}

async function handlePrivacy(
  ctx: HomesMobilePrivacyRouteContext,
  db: AppDatabase,
  session: HomesMobilePrivacySession,
  segments: string[],
): Promise<boolean> {
  if (segments.length === 1 && ctx.method === "GET") {
    ctx.sendJson(200, {
      settings: await readHomesPrivacySettings(db, { tenantId: session.tenantId, participantId: session.participantId }),
      requests: await listHomesPrivacyRequests(db, { tenantId: session.tenantId, participantId: session.participantId }),
    });
    return true;
  }
  if (segments.length === 1 && ctx.method === "PUT") {
    const body = await ctx.readJsonBody<{ exactLocationVisible?: unknown; contactVisibleAfterIntroduction?: unknown }>();
    const settings = await updateHomesPrivacySettings(db, {
      tenantId: session.tenantId,
      participantId: session.participantId,
      ...(typeof body.exactLocationVisible === "boolean" ? { exactLocationVisible: body.exactLocationVisible } : {}),
      ...(typeof body.contactVisibleAfterIntroduction === "boolean" ? { contactVisibleAfterIntroduction: body.contactVisibleAfterIntroduction } : {}),
    });
    ctx.sendJson(200, { settings });
    return true;
  }
  if (segments[1] === "requests" && segments.length === 2 && ctx.method === "GET") {
    ctx.sendJson(200, { requests: await listHomesPrivacyRequests(db, { tenantId: session.tenantId, participantId: session.participantId }) });
    return true;
  }
  if (segments[1] === "requests" && segments.length === 2 && ctx.method === "POST") {
    const body = await ctx.readJsonBody<{ requestType?: unknown; subjectId?: unknown; sourceEventId?: unknown }>();
    if (typeof body.sourceEventId !== "string" || !body.sourceEventId.trim()) throw new Error("Homes privacy request needs a source event.");
    const created = await createHomesPrivacyRequest(db, {
      tenantId: session.tenantId,
      participantId: session.participantId,
      requestType: homesPrivacyRequestType(body.requestType),
      ...(typeof body.subjectId === "string" ? { subjectId: body.subjectId } : {}),
      sourceEventId: body.sourceEventId,
    });
    ctx.sendJson(201, created);
    return true;
  }
  if (segments[1] === "requests" && segments.length === 4 && segments[3] === "confirm" && ctx.method === "POST") {
    const body = await ctx.readJsonBody<{ confirmationEventId?: unknown }>();
    if (typeof body.confirmationEventId !== "string" || !body.confirmationEventId.trim()) {
      throw new Error("Homes privacy request needs a confirmation event.");
    }
    const request = await confirmHomesPrivacyRequest(db, {
      tenantId: session.tenantId,
      participantId: session.participantId,
      requestId: segments[2] as string,
      confirmationEventId: body.confirmationEventId,
    });
    ctx.sendJson(200, { request });
    return true;
  }
  if (segments[1] === "listings" && segments.length === 4 && segments[3] === "view" && ctx.method === "GET") {
    const view = await readHomesListingView(db, {
      tenantId: session.tenantId,
      listingId: segments[2] as string,
      participantId: session.participantId,
      isStaff: session.isStaff === true,
    });
    ctx.sendJson(200, { listing: view });
    return true;
  }
  return false;
}

async function handleListingView(
  ctx: HomesMobilePrivacyRouteContext,
  db: AppDatabase,
  session: HomesMobilePrivacySession,
  segments: string[],
): Promise<boolean> {
  if (segments.length === 3 && segments[2] === "view" && ctx.method === "GET") {
    const view = await readHomesListingView(db, {
      tenantId: session.tenantId,
      listingId: segments[1] as string,
      participantId: session.participantId,
      isStaff: session.isStaff === true,
    });
    ctx.sendJson(200, { listing: view });
    return true;
  }
  return false;
}

async function handleHelp(ctx: HomesMobilePrivacyRouteContext, segments: string[]): Promise<boolean> {
  if (segments.length === 1 && ctx.method === "GET") {
    ctx.sendJson(200, { topics: listHomesHelpTopics() });
    return true;
  }
  if (segments.length === 2 && ctx.method === "GET") {
    const topic = readHomesHelpTopic(segments[1] as string);
    if (!topic) {
      ctx.sendJson(404, { error: "Homes help topic is not available." });
      return true;
    }
    ctx.sendJson(200, { topic });
    return true;
  }
  return false;
}

async function settingsBundle(db: AppDatabase, session: HomesMobilePrivacySession): Promise<unknown> {
  return {
    preferences: await readHomesNotificationPreferences(db, { tenantId: session.tenantId, participantId: session.participantId }),
    allowedPreferences: await readHomesAlertPreferenceOptions(db),
    devices: await listHomesDeviceTokens(db, { tenantId: session.tenantId, participantId: session.participantId }),
    searches: await listHomesSearchAlertConsents(db, { tenantId: session.tenantId, participantId: session.participantId }),
    privacy: await readHomesPrivacySettings(db, { tenantId: session.tenantId, participantId: session.participantId }),
  };
}

function routeSegments(pathname: string): string[] | undefined {
  const prefix = PREFIXES.filter((candidate) => pathname === candidate || pathname.startsWith(`${candidate}/`))
    .sort((left, right) => right.length - left.length)[0];
  if (!prefix) return undefined;
  const rest = pathname.slice(prefix.length);
  const segments = rest.split("/").filter((segment) => segment !== "");
  if (prefix === "/api/homes/notifications") return ["notifications", ...segments];
  if (prefix === "/api/homes/reports") return ["reports", ...segments];
  if (prefix === "/api/homes/privacy") return ["privacy", ...segments];
  if (prefix === "/api/homes/help") return ["help", ...segments];
  return segments;
}

function errorStatus(error: unknown): number {
  const message = error instanceof Error ? error.message : String(error);
  if (/session|unauthor|sign in|expired|not signed/i.test(message)) return 401;
  if (/not available for this participant|not authorized|forbidden|cannot report your own/i.test(message)) return 403;
  if (/not found|is not available in this tenant|not available\./i.test(message)) return 404;
  if (/already|conflict/i.test(message)) return 409;
  return 400;
}
