import { homesClosedBetaPolicy, isClosedBetaPhoneAuthorized } from "../shared/closed-beta";
import type { IncomingMessage, ServerResponse } from "node:http";

import type { AppDatabase } from "../shared/db";
import { WebhookBodyError } from "../shared/webhook-body";
import { createUploadStorageFromEnv, type UploadStorage } from "../shared/uploads";
import { HomesProfilePhotoError, prepareProfilePhoto, profilePhotoPath, readProfilePhoto, saveProfilePhoto } from "./homes-profile-photo";
import { applicationUrl, apiUrl, isRemoteDeployedEnv, type RuntimeEnv } from "../shared/env";
import type { WhatsAppProvider } from "../shared/whatsapp-contracts";
import type { ChannelRoute } from "../shared/platform/channel-routing";
import { enqueueOutboxCommand } from "../shared/durable-queue";
import { homesMobileAuthMessage, homesMobileAuthRouteAvailable, type HomesMobileAuthDeliveryPayload } from "./homes-mobile-auth-delivery";
import {
  buildHomesParticipantOverview,
  createHomesMobileAuthChallenge,
  homesMobileSessionCookie,
  homesMobileSessionCookieClear,
  HomesMobileAuthError,
  HOMES_MOBILE_DEFAULT_ROUTE_ID,
  HOMES_MOBILE_DEFAULT_TENANT_ID,
  resolveHomesMobileSession,
  revokeHomesMobileSession,
  updateHomesLinkedProfile,
  verifyHomesMobileChallengeAndCreateSession,
  type HomesMobileAuthErrorCode,
  type HomesMobileSession,
  type HomesStaffRole,
} from "./homes-mobile-auth";
import {
  HOMES_STAFF_PROOF_COOKIE,
  HOMES_STAFF_PROOF_HEADER,
  HomesStaffAuthorizationError,
  redeemHomesStaffHandoff,
  stageHomesStaffHandoff,
  verifyHomesStaffAuthorization,
} from "./homes-staff-authorization";

export type HomesMobileRouteContext = {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  method: string;
  pathname: string;
  db: AppDatabase;
  env: RuntimeEnv;
  requireSession: () => Promise<HomesMobileSession>;
  requireStaffSession: () => Promise<HomesMobileSession & { userId: string; staffRole: HomesStaffRole; staffAuthorizationId: string }>;
  readJsonBody: <T = Record<string, unknown>>() => Promise<T>;
  /** Raw request bytes, for provider callbacks that sign the exact body. */
  readRawBody?: () => Promise<string>;
  callback?: { readBody(maxBytes: number): Promise<string>; rejectInvalidSignature(): Promise<boolean> };
  sendJson: (status: number, payload: unknown) => void;
};

export type HomesMobileFeatureHandler = (ctx: HomesMobileRouteContext) => Promise<boolean>;

export type HomesMobileRouterInput = {
  db: AppDatabase;
  env: RuntimeEnv;
  participantRetryAfter?: (participantId: string, method: string) => Promise<number | undefined>;
  uploadStorage?: UploadStorage;
  whatsappProvider?: WhatsAppProvider;
  whatsappRoute?: ChannelRoute;
  featureHandlers?: HomesMobileFeatureHandler[];
};

export type HomesMobileRouter = {
  handle: (ctx: Omit<HomesMobileRouteContext, "requireSession" | "requireStaffSession" | "readJsonBody" | "sendJson">) => Promise<boolean>;
};

/**
 * The single authenticated HTTP boundary for Neo Homes mobile. Feature lanes
 * register their own handlers; every request is authorised from the canonical
 * Homes participant session, never from a client-supplied owner id.
 */
export function createHomesMobileRouter(input: HomesMobileRouterInput): HomesMobileRouter {
  const featureHandlers = input.featureHandlers ?? [];

  const handle = async (base: Omit<HomesMobileRouteContext, "requireSession" | "requireStaffSession" | "readJsonBody" | "sendJson">): Promise<boolean> => {
    const { req, res, url, method, pathname, db, env } = base;
    if (!pathname.startsWith("/api/homes") && pathname !== "/api/auth/session" && pathname !== "/api/auth/sign-out") return false;

    const sendJson = (status: number, payload: unknown) => {
      const body = JSON.stringify(payload);
      if (status === 429 && !res.hasHeader("Retry-After")) res.setHeader("Retry-After", "1");
      res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(body);
    };
    if (method !== "GET" && method !== "HEAD") {
      const origin = req.headers.origin;
      const trusted = [applicationUrl(env), apiUrl(env), env.NEO_HOMES_SITE_URL, `${url.protocol}//${req.headers.host}`]
        .filter((value): value is string => Boolean(value)).map((value) => new URL(value).origin);
      if ((origin && !trusted.includes(origin)) || (req.headers["sec-fetch-site"] === "cross-site" && !origin)) {
        sendJson(403, { ok: false, error: "forbidden_origin" });
        return true;
      }
      const hasBody = Number(req.headers["content-length"] ?? 0) > 0 || Boolean(req.headers["transfer-encoding"]);
      const rawMedia = /^\/api\/homes\/listings\/draft\/[^/]+\/media$/.test(pathname);
      if (hasBody && !rawMedia && !req.headers["content-type"]?.split(";")[0].trim().match(/^application\/json$/i)) {
        sendJson(415, { ok: false, error: "json_required" });
        return true;
      }
    }
    if (isRemoteDeployedEnv(env) && !env.HOMES_ENABLED) {
      sendJson(404, { ok: false, error: "homes_unavailable" });
      return true;
    }
    // Signed provider callbacks are not app sessions; their handler verifies
    // the provider signature and answers 503 when no provider is configured.
    const signedCallback = method === "POST" && (pathname === "/api/homes/access-passes/webhook" || pathname === "/api/homes/mover-rewards/provider/paystack");
    const readRawBody = async (): Promise<string> => {
      if (signedCallback && base.callback) return await base.callback.readBody(64 * 1024);
      if (!pathname.startsWith("/api/homes/auth/") && !signedCallback) await requireSession();
      const bodyLimit = pathname === "/api/homes/me/profile/photo" ? 7 * 1024 * 1024 : /^\/api\/homes\/listings\/draft\/[^/]+\/media$/.test(pathname) ? 28 * 1024 * 1024
        : /^\/api\/homes\/inspection-trust\/requests\/[^/]+\/evidence\/photo$/.test(pathname) ? 8 * 1024 * 1024 : 64 * 1024;
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buffer.length;
        if (size > bodyLimit) throw new HomesMobileRequestError(413, "body_too_large", "That request is too large.");
        chunks.push(buffer);
      }
      return Buffer.concat(chunks).toString("utf8");
    };
    const readJsonBody = async <T = Record<string, unknown>>(): Promise<T> => {
      const raw = await readRawBody();
      if (!raw.trim()) return {} as T;
      try {
        const parsed: unknown = JSON.parse(raw);
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new HomesMobileRequestError(400, "invalid_json", "Send a JSON object.");
        }
        return parsed as T;
      } catch {
        throw new HomesMobileRequestError(400, "invalid_json", "That request could not be read.");
      }
    };

    let token: string | undefined;
    try { token = homesMobileTokenFromRequest(req); } catch {
      sendJson(400, { ok: false, error: "invalid_cookie" });
      return true;
    }
    let session: HomesMobileSession | undefined;
    let staffAuthorizationId: string | undefined;
    let ordinarySession: ReturnType<typeof resolveHomesMobileSession> | undefined;
    const resolveSession = () => ordinarySession ??= resolveHomesMobileSession(db, { tenantId: HOMES_MOBILE_DEFAULT_TENANT_ID, token });
    const requireSession = async (): Promise<HomesMobileSession> => {
      if (!session) {
        const ordinary = await resolveSession();
        // Staff scope comes only from a verified explicit staff proof bound to this session.
        const credential = ordinary ? homesStaffProofFromRequest(req) : undefined;
        const staff = ordinary && credential ? await verifyHomesStaffAuthorization(db, { credential, session: ordinary }) : undefined;
        if (staff) staffAuthorizationId = staff.authorizationId;
        session = ordinary && staff ? { ...ordinary, userId: staff.userId, staffRole: staff.staffRole, isStaff: true } : ordinary;
      }
      if (!session) throw new HomesMobileRequestError(401, "unauthenticated", "Sign in with your WhatsApp number to continue.");
      await requireHomesAdmission(db, env, session.canonicalPhone);
      return session;
    };
    const requireStaffSession = async (): Promise<HomesMobileSession & { userId: string; staffRole: HomesStaffRole; staffAuthorizationId: string }> => {
      const current = await requireSession();
      if (!current.isStaff || !current.staffRole || !current.userId || !staffAuthorizationId) {
        throw new HomesMobileRequestError(403, "staff_required", "This action is for authorised Neo Homes staff.");
      }
      return { ...current, userId: current.userId, staffRole: current.staffRole, staffAuthorizationId };
    };

    const ctx: HomesMobileRouteContext = { ...base, db, env, requireSession, requireStaffSession, readJsonBody, readRawBody, sendJson,
      callback: signedCallback ? base.callback : undefined };

    try {
      if (method === "POST" && pathname === "/api/homes/auth/challenge") {
        await handleChallenge(ctx, input);
        return true;
      }
      if (method === "POST" && pathname === "/api/homes/auth/verify") {
        await handleVerify(ctx, input, res);
        return true;
      }
      if (method === "POST" && (pathname === "/api/homes/auth/sign-out" || pathname === "/api/auth/sign-out")) {
        await handleSignOut(ctx, res, await resolveSession());
        return true;
      }
      if (token && !signedCallback && input.participantRetryAfter) {
        const current = await resolveSession();
        if (current) {
          let retryAfter: number | undefined;
          try {
            retryAfter = await input.participantRetryAfter(current.participantId, method);
          } catch {
            res.setHeader("Retry-After", "1");
            sendJson(503, { ok: false, error: "limit_unavailable", message: "Request limit could not be checked. Please retry." });
            return true;
          }
          if (retryAfter !== undefined) {
            res.setHeader("Retry-After", String(retryAfter));
            sendJson(429, { ok: false, error: "rate_limited", message: "Too many requests. Please retry shortly." });
            return true;
          }
        }
      }
      if (method === "GET" && (pathname === "/api/homes/auth/session" || pathname === "/api/auth/session")) {
        await handleSession(ctx);
        return true;
      }
      if (method === "POST" && pathname === "/api/homes/staff/handoff") {
        const current = await requireSession();
        const body = await readJsonBody<{ verifierHash?: unknown }>();
        const staged = await stageHomesStaffHandoff(db, { session: current, verifierHash: typeof body.verifierHash === "string" ? body.verifierHash : "" });
        sendJson(200, { ok: true, handoffId: staged.handoffId, expiresAt: staged.expiresAt, approvalUrl: `/admin/homes-staff/${staged.handoffId}` });
        return true;
      }
      const redeem = method === "POST" ? /^\/api\/homes\/staff\/handoff\/([^/]+)\/redeem$/.exec(pathname) : null;
      if (redeem) {
        const current = await requireSession();
        const body = await readJsonBody<{ verifier?: unknown }>();
        const redeemed = await redeemHomesStaffHandoff(db, { handoffId: decodeURIComponent(redeem[1]), verifier: typeof body.verifier === "string" ? body.verifier : "", session: current });
        if (current.platform === "web") {
          const secure = env.APP_ENV !== "local" && env.APP_ENV !== "test" ? "; Secure" : "";
          res.setHeader("set-cookie", `${HOMES_STAFF_PROOF_COOKIE}=${encodeURIComponent(redeemed.credential)}; HttpOnly; SameSite=Strict; Path=/api/homes; Max-Age=${Math.max(0, Math.floor((Date.parse(redeemed.expiresAt) - Date.now()) / 1000))}${secure}`);
          sendJson(200, { ok: true, expiresAt: redeemed.expiresAt });
        } else {
          sendJson(200, { ok: true, staffProof: redeemed.credential, expiresAt: redeemed.expiresAt });
        }
        return true;
      }
      if (method === "GET" && pathname === "/api/homes/me") {
        await handleMe(ctx);
        return true;
      }
      if ((method === "GET" || method === "POST") && pathname === "/api/homes/me/profile/photo") {
        await handleProfilePhoto(ctx, input.uploadStorage ?? createUploadStorageFromEnv(env));
        return true;
      }
      if (method === "PATCH" && pathname === "/api/homes/me/profile") {
        await handleProfileUpdate(ctx);
        return true;
      }

      for (const handler of featureHandlers) {
        if (await handler(ctx)) return true;
      }
      return false;
    } catch (error) {
      if (signedCallback && error instanceof WebhookBodyError) throw error;
      if (error instanceof HomesProfilePhotoError) {
        sendJson(400, { ok: false, error: "invalid_profile_photo", message: error.message });
        return true;
      }
      if (error instanceof HomesMobileRequestError) {
        sendJson(error.status, { ok: false, error: error.code, message: error.message });
        return true;
      }
      if (error instanceof HomesStaffAuthorizationError) {
        sendJson(error.status, { ok: false, error: error.code, message: error.message });
        return true;
      }
      if (error instanceof HomesMobileAuthError) {
        if (error.retryAfterSeconds !== undefined) res.setHeader("Retry-After", String(error.retryAfterSeconds));
        sendJson(homesMobileAuthStatus(error.code), { ok: false, error: error.code, message: error.message });
        return true;
      }
      console.error("homes.mobile.request_failed", error instanceof Error ? error.message : String(error));
      sendJson(500, { ok: false, error: "server_error", message: "Something went wrong. Please try again." });
      return true;
    }
  };

  return { handle };
}

export class HomesMobileRequestError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
    this.name = "HomesMobileRequestError";
  }
}

export function homesMobileAuthStatus(code: HomesMobileAuthErrorCode): number {
  switch (code) {
    case "invalid_verification_code":
      return 401;
    case "challenge_consumed":
      return 409;
    case "challenge_expired":
      return 410;
    case "challenge_not_found":
      return 404;
    case "challenge_rate_limited":
    case "challenge_attempts_exceeded":
      return 429;
    default:
      return 400;
  }
}

async function requireHomesAdmission(db: AppDatabase, env: RuntimeEnv, phone: string): Promise<void> {
  if (isRemoteDeployedEnv(env) && !env.HOMES_OPEN_BETA_ENABLED && !await isClosedBetaPhoneAuthorized(db, homesClosedBetaPolicy(env), phone)) {
    throw new HomesMobileRequestError(403, "tester_required", "This account is not approved for access.");
  }
}

async function handleChallenge(ctx: HomesMobileRouteContext, input: HomesMobileRouterInput): Promise<void> {
  const body = await ctx.readJsonBody<{ phone?: string; displayName?: string; tenantId?: string; mode?: "whatsapp_code" | "whatsapp_link" }>();
  const phone = typeof body.phone === "string" ? body.phone : "";
  if (!phone.trim()) throw new HomesMobileRequestError(400, "phone_required", "Enter the WhatsApp number you use with Neo Homes.");

  if (isRemoteDeployedEnv(input.env) && (!input.whatsappProvider || input.whatsappProvider.name === "mock")) {
    throw new HomesMobileRequestError(503, "verification_unavailable", "WhatsApp verification is unavailable.");
  }
  const queued = input.env.WHATSAPP_DELIVERY_MODE === "outbox";
  if ((isRemoteDeployedEnv(input.env) && !queued) || (queued && !homesMobileAuthRouteAvailable(input.whatsappRoute, input.env, input.whatsappProvider))) {
    throw new HomesMobileRequestError(503, "verification_unavailable", "WhatsApp verification is unavailable.");
  }
  await requireHomesAdmission(ctx.db, ctx.env, phone);
  if (queued) {
    const challenge = await ctx.db.transaction(async transaction => {
      const challenge = await createHomesMobileAuthChallenge(transaction, { tenantId: HOMES_MOBILE_DEFAULT_TENANT_ID,
        routeId: input.whatsappRoute!.routeId, phoneNumber: phone, mode: body.mode === "whatsapp_link" ? "whatsapp_link" : "whatsapp_code", codeSecret: input.env.AUTH_SESSION_SECRET });
      const key = `homes_auth_challenge:${challenge.challengeId}`;
      await enqueueOutboxCommand<HomesMobileAuthDeliveryPayload>(transaction, { tenantId: HOMES_MOBILE_DEFAULT_TENANT_ID, domain: "homes",
        commandContractVersion: "neo-homes-provider-commands-v1", commandType: "whatsapp_send", aggregateType: "homes_auth_challenge", aggregateId: challenge.challengeId,
        actionId: key, idempotencyKey: key, orderingSequence: 0, provider: input.whatsappProvider!.name, traceId: key,
        payload: { kind: "homes_mobile_auth_v1", challengeId: challenge.challengeId, routeId: input.whatsappRoute!.routeId, sourceEventId: key,
          message: { messageType: "template", toPhoneNumber: challenge.canonicalPhone } } });
      return challenge;
    });
    ctx.sendJson(200, { ok: true, challengeId: challenge.challengeId, canonicalPhone: challenge.canonicalPhone, maskedPhone: challenge.maskedPhone,
      expiresAt: challenge.expiresAt, deliveryChannel: "whatsapp", deliveryStatus: "queued" });
    return;
  }
  const challenge = await createHomesMobileAuthChallenge(ctx.db, {
    tenantId: HOMES_MOBILE_DEFAULT_TENANT_ID,
    routeId: HOMES_MOBILE_DEFAULT_ROUTE_ID,
    phoneNumber: phone,
    mode: body.mode === "whatsapp_link" ? "whatsapp_link" : "whatsapp_code",
  });

  const delivered = await deliverChallengeCode(input, challenge.canonicalPhone, challenge.code).catch((error) => {
    console.error("homes.mobile.challenge_delivery_failed", error instanceof Error ? error.message : String(error));
    throw new HomesMobileRequestError(502, "code_delivery_failed", "We could not send your verification code. Please try again.");
  });
  ctx.sendJson(200, {
    ok: true,
    challengeId: challenge.challengeId,
    canonicalPhone: challenge.canonicalPhone,
    maskedPhone: challenge.maskedPhone,
    expiresAt: challenge.expiresAt,
    deliveryChannel: "whatsapp",
    ...(delivered ? {} : { verificationCodePreview: challenge.code }),
  });
}

async function handleVerify(ctx: HomesMobileRouteContext, input: HomesMobileRouterInput, res: ServerResponse): Promise<void> {
  const body = await ctx.readJsonBody<{ challengeId?: string; code?: string; platform?: "native" | "web"; deviceLabel?: string }>();
  const challengeId = typeof body.challengeId === "string" ? body.challengeId : "";
  const code = typeof body.code === "string" ? body.code : "";
  if (!challengeId || !code) throw new HomesMobileRequestError(400, "verification_required", "Enter the verification code you received.");

  const platform = ctx.req.headers["x-roam-platform"] === "native" ? "native" : "web";
  const created = await verifyHomesMobileChallengeAndCreateSession(ctx.db, {
    tenantId: HOMES_MOBILE_DEFAULT_TENANT_ID,
    challengeId,
    code,
    platform,
    deviceLabel: typeof body.deviceLabel === "string" ? body.deviceLabel.slice(0, 120) : "",
    admit: async (phone) => await requireHomesAdmission(ctx.db, ctx.env, phone),
  });
  const overview = await buildHomesParticipantOverview(ctx.db, { participantId: created.session.participantId });

  if (platform === "web") {
    res.setHeader("set-cookie", homesMobileSessionCookie(created.token, { secure: isRemoteDeployedEnv(input.env) }));
  }
  ctx.sendJson(200, {
    ok: true,
    token: created.token,
    session: created.session,
    user: mobileUserFromSession(created.session),
    overview,
  });
}

async function handleSession(ctx: HomesMobileRouteContext): Promise<void> {
  let session: HomesMobileSession | undefined;
  try { session = await ctx.requireSession(); } catch (error) {
    if (!(error instanceof HomesMobileRequestError) || error.code !== "unauthenticated") throw error;
  }
  if (!session) {
    ctx.sendJson(200, { ok: true, user: null, session: null, overview: null });
    return;
  }
  const overview = await buildHomesParticipantOverview(ctx.db, { participantId: session.participantId });
  ctx.sendJson(200, { ok: true, user: mobileUserFromSession(session), session, overview });
}

async function handleSignOut(ctx: HomesMobileRouteContext, res: ServerResponse, session: HomesMobileSession | undefined): Promise<void> {
  if (session) await revokeHomesMobileSession(ctx.db, { sessionId: session.sessionId, participantId: session.participantId });
  res.setHeader("set-cookie", homesMobileSessionCookieClear());
  ctx.sendJson(200, { ok: true });
}

async function handleMe(ctx: HomesMobileRouteContext): Promise<void> {
  const session = await ctx.requireSession();
  const overview = await buildHomesParticipantOverview(ctx.db, { participantId: session.participantId });
  ctx.sendJson(200, { ok: true, user: mobileUserFromSession(session), session, overview });
}

async function handleProfilePhoto(ctx: HomesMobileRouteContext, storage: UploadStorage): Promise<void> {
  const session = await ctx.requireSession();
  if (ctx.method === "GET") {
    const photo = await readProfilePhoto(ctx.db, storage, session, ctx.url.searchParams.get("version"));
    if (!photo) { ctx.sendJson(404, { ok: false, error: "photo_not_found" }); return; }
    ctx.res.writeHead(200, { "content-type": "image/jpeg", "content-length": photo.length, "cache-control": "private, no-store", "x-content-type-options": "nosniff" });
    ctx.res.end(photo);
    return;
  }
  const body = await ctx.readJsonBody<{ contentType?: unknown; dataBase64?: unknown }>();
  const photo = await prepareProfilePhoto(body);
  const version = await saveProfilePhoto(ctx.db, storage, session, photo);
  ctx.sendJson(200, { ok: true, imageUrl: profilePhotoPath(version) });
}

async function handleProfileUpdate(ctx: HomesMobileRouteContext): Promise<void> {
  const session = await ctx.requireSession();
  const body = await ctx.readJsonBody<{ firstName?: string; lastName?: string; location?: string }>();
  const firstName = typeof body.firstName === "string" ? body.firstName.trim().slice(0, 60) : "";
  const lastName = typeof body.lastName === "string" ? body.lastName.trim().slice(0, 60) : "";
  const location = typeof body.location === "string" ? body.location.trim().slice(0, 120) : "";
  const fullName = [firstName, lastName].filter(Boolean).join(" ");
  const now = new Date().toISOString();

  // Shared profile data is written only through the participant's canonical link. A legacy
  // unlinked participant stays domain-only and creates no Commerce user here.
  if (!await updateHomesLinkedProfile(ctx.db, session, { name: fullName || null, location: location || null, now })) {
    throw new HomesMobileRequestError(409, "profile_link_required", "Your profile cannot be updated until this Homes account is linked to your Neo account.");
  }

  const updatedSession = { ...session, displayName: fullName || null, location };
  const overview = await buildHomesParticipantOverview(ctx.db, { participantId: session.participantId });
  ctx.sendJson(200, { ok: true, user: mobileUserFromSession(updatedSession), session: updatedSession, overview });
}

async function deliverChallengeCode(input: HomesMobileRouterInput, phoneNumber: string, code: string): Promise<boolean> {
  const provider = input.whatsappProvider;
  if (!provider || provider.name === "mock") return false;
  await provider.sendMessage(homesMobileAuthMessage(phoneNumber, code));
  return true;
}

function mobileUserFromSession(session: HomesMobileSession) {
  return {
    id: session.participantId,
    participantId: session.participantId,
    tenantId: session.tenantId,
    canonicalPhone: session.canonicalPhone,
    conversationIdentity: session.conversationIdentity,
    email: "",
    firstName: session.displayName?.split(" ")[0] ?? "",
    lastName: session.displayName?.split(" ").slice(1).join(" ") ?? "",
    fullName: session.displayName ?? "",
    location: session.location ?? "",
    hasImage: Boolean(session.photoVersion),
    imageUrl: session.photoVersion ? profilePhotoPath(session.photoVersion) : null,
    isStaff: session.isStaff,
    staffRole: session.staffRole ?? null,
  };
}

function homesStaffProofFromRequest(req: IncomingMessage): string | undefined {
  const header = req.headers[HOMES_STAFF_PROOF_HEADER];
  if (typeof header === "string" && header.trim()) return header.trim();
  const cookie = typeof req.headers.cookie === "string"
    ? req.headers.cookie.split(";").map((part) => part.trim()).find((part) => part.startsWith(`${HOMES_STAFF_PROOF_COOKIE}=`))
    : undefined;
  if (!cookie) return undefined;
  try { return decodeURIComponent(cookie.slice(HOMES_STAFF_PROOF_COOKIE.length + 1)) || undefined; } catch { return undefined; }
}

export function homesMobileTokenFromRequest(req: IncomingMessage): string | undefined {
  const authorization = req.headers.authorization;
  if (typeof authorization === "string" && /^bearer\s+/i.test(authorization)) {
    return authorization.replace(/^bearer\s+/i, "").trim();
  }
  const cookieHeader = req.headers.cookie;
  if (typeof cookieHeader === "string") {
    const cookie = cookieHeader.split(";").map((part) => part.trim()).find((part) => part.startsWith("homes_mobile_session="));
    if (cookie) return decodeURIComponent(cookie.slice("homes_mobile_session=".length));
  }
  return undefined;
}
