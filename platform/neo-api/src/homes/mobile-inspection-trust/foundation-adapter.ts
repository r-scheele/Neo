import type { AppDatabase } from "../../shared/db";
import type { RuntimeEnv } from "../../shared/env";
import { createUploadStorageFromEnv } from "../../shared/uploads";
import type { UploadStorage } from "../../shared/uploads";
import { inspectionForbidden } from "./authorization";
import { handleInspectionTrustRequest } from "./routes";

// Structural subset of HomesMobileRouteContext, so lanes compile before shared integration.
type Session = { tenantId: string; participantId: string; isStaff: boolean; userId?: string | null; staffRole?: string | null };
export type InspectionTrustFoundationContext = {
  db: AppDatabase;
  pathname: string;
  method: string;
  url: URL;
  env: RuntimeEnv;
  requireSession(): Promise<Session>;
  requireStaffSession(): Promise<Session & { userId: string; staffRole: string }>;
  readJsonBody<T = Record<string, unknown>>(): Promise<T>;
  sendJson(status: number, payload: unknown): void;
};

/** Register this handler with the shared Homes router. Identity comes only from its session. */
export async function inspectionTrustFeatureHandler(ctx: InspectionTrustFoundationContext, storage?: UploadStorage): Promise<boolean> {
  if (!ctx.pathname.startsWith("/api/homes/inspection-trust/")) return false;
  const operations = ctx.pathname.includes("/operations/");
  const session = operations ? await ctx.requireStaffSession() : await ctx.requireSession();
  let staffRole: "admin" | "operations" | undefined;
  if (session.isStaff && session.staffRole !== "support_admin") {
    const staff = await ctx.requireStaffSession();
    if (staff.staffRole === "super_admin") staffRole = "admin";
    if (staff.staffRole === "ops_admin") staffRole = "operations";
  }
  if (operations && !staffRole) throw inspectionForbidden("This action is limited to Homes operations staff.");
  const body = ctx.method === "POST" ? await ctx.readJsonBody() : undefined;
  const response = await handleInspectionTrustRequest(ctx.db, new Request(ctx.url, {
    method: ctx.method,
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  }), {
    env: ctx.env,
    actor: { tenantId: session.tenantId, participantId: session.participantId, staffRole, staffUserId: staffRole ? session.userId ?? undefined : undefined },
    ...(ctx.pathname.endsWith("/photo") ? { storage: storage ?? createUploadStorageFromEnv(ctx.env) } : {}),
  });
  if (!response) ctx.sendJson(404, { error: "not_found" });
  else ctx.sendJson(response.status, await response.json());
  return true;
}
