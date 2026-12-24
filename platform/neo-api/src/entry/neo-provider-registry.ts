import type { AppDatabase } from "../shared/db";
import type { RuntimeEnv } from "../shared/env";
import { ProviderManifestError, providerObject, type ProviderManifestRules } from "../neo-core/provider-manifest";
import {
  createProviderRegistry, PROVIDER_CHANGE_REASONS, PROVIDER_LIFECYCLE_ACTIONS, PROVIDER_LIFECYCLE_REASONS,
  PROVIDER_MANIFEST_SOURCES, ProviderRegistryError, type LifecycleDenial, type ProviderLifecycleTransition,
} from "../neo-core/provider-registry";
import { isFixtureProviderOperation, providerRegistryRules, type ProviderLifecycleFixture } from "../neo-core/provider-registry-rules";
import type { WebResponse } from "./web";

const ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const DIGEST = /^[0-9a-f]{64}$/;

function json(status: number, value: unknown): WebResponse {
  return {
    status, contentType: "application/json; charset=utf-8", body: JSON.stringify(value),
    headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
  };
}

function allowed<T extends string>(value: unknown, field: string, options: readonly T[]): T {
  if (typeof value === "string" && options.includes(value as T)) return value as T;
  throw new ProviderManifestError(field, "Unsupported value.");
}

function expectedGeneration(value: unknown): number {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value < 2147483647) return value;
  throw new ProviderManifestError("expectedGeneration", "Use the reviewed draft generation.");
}

function lifecycleTransition(targetId: string, body: Record<string, unknown>): ProviderLifecycleTransition {
  const { revisionId, expectedSelectedRevisionId, operation, allowContinuation } = body;
  if ((revisionId !== undefined && (typeof revisionId !== "string" || !ID.test(revisionId)))
    || (expectedSelectedRevisionId !== undefined && (typeof expectedSelectedRevisionId !== "string" || !ID.test(expectedSelectedRevisionId)))
    || (operation !== undefined && (typeof operation !== "string" || !isFixtureProviderOperation(operation)))
    || (allowContinuation !== undefined && typeof allowContinuation !== "boolean")) {
    throw new ProviderManifestError("body", "Invalid provider lifecycle transition.");
  }
  return {
    targetId, revisionId, expectedSelectedRevisionId, operation, allowContinuation,
    action: allowed(body.action, "action", PROVIDER_LIFECYCLE_ACTIONS),
    reason: allowed(body.reason, "reason", PROVIDER_LIFECYCLE_REASONS),
    expectedGeneration: expectedGeneration(body.expectedGeneration),
  };
}

export async function neoProviderRegistryResponse(db: AppDatabase, env: RuntimeEnv, input: {
  method: string;
  parts: string[];
  search: URLSearchParams;
  rawBody: string;
  contentType?: string;
  cookie?: string;
  csrfToken: (sessionId: string) => string;
  validCsrf: (token: string, sessionId: string) => boolean;
  resolveCapability?: ProviderManifestRules["resolveCapability"];
  rules?: ProviderManifestRules;
  lifecycleFixture?: ProviderLifecycleFixture;
}): Promise<WebResponse> {
  const registry = createProviderRegistry(db, env.APP_ENV,
    input.rules ?? { ...providerRegistryRules, resolveCapability: input.resolveCapability }, input.lifecycleFixture);
  const operator = { cookie: input.cookie, secret: env.AUTH_SESSION_SECRET };
  const [targetOrAction, action] = input.parts;
  const transitionTarget = input.method === "POST" && targetOrAction && ID.test(targetOrAction)
    && action === "transition" && input.parts.length === 2 ? targetOrAction : undefined;
  let authenticatedActorId: string | undefined;
  async function auditDenial(code: LifecycleDenial) {
    if (transitionTarget) await registry.auditLifecycleDenial(operator, transitionTarget, code, authenticatedActorId);
  }
  async function invalidRequest(status: number, error: string) {
    await auditDenial("invalid_transition");
    return json(status, { error });
  }
  try {
    const session = await registry.authorize(operator);
    authenticatedActorId = session.user.id;
    if (input.method === "GET") {
      if (!targetOrAction) return json(200, { csrfToken: input.csrfToken(session.session.id), targets: await registry.list(operator) });
      if (ID.test(targetOrAction) && input.parts.length <= 2) {
        if (!action) return json(200, await registry.inspect(operator, targetOrAction));
        if (action === "status") return json(200, await registry.status(operator, targetOrAction));
        const revision = input.search.get("revision");
        if (action === "export" && (revision === null || ID.test(revision))) {
          return json(200, await registry.exportManifest(operator, targetOrAction, revision ?? undefined));
        }
      }
      return json(404, { error: "not_found" });
    }
    if (input.method !== "POST") return json(405, { error: "method_not_allowed" });
    const validating = targetOrAction === "validate" && input.parts.length === 1;
    const saving = targetOrAction === "draft" && input.parts.length === 1;
    const publishing = targetOrAction && ID.test(targetOrAction) && action === "publish" && input.parts.length === 2;
    if (!validating && !saving && !publishing && !transitionTarget) return json(404, { error: "not_found" });
    if (input.contentType?.split(";")[0]?.trim().toLowerCase() !== "application/json") return await invalidRequest(415, "json_required");
    if (Buffer.byteLength(input.rawBody) > 65536) return await invalidRequest(413, "manifest_too_large");
    let parsed: unknown;
    try { parsed = JSON.parse(input.rawBody); } catch { return await invalidRequest(400, "invalid_json"); }
    const fields = transitionTarget ? ["csrfToken", "action", "reason", "expectedGeneration", "revisionId", "expectedSelectedRevisionId", "operation", "allowContinuation"]
      : validating ? ["csrfToken", "manifest", "source"]
      : saving ? ["csrfToken", "manifest", "source", "reason", "expectedGeneration"]
        : ["csrfToken", "expectedGeneration", "expectedDigest", "reason"];
    const body = providerObject(parsed, "body", fields);
    if (typeof body.csrfToken !== "string" || !input.validCsrf(body.csrfToken, session.session.id)) {
      await auditDenial("csrf");
      return json(403, { error: "csrf" });
    }

    if (transitionTarget) return json(200, await registry.transition(operator, lifecycleTransition(transitionTarget, body)));
    if (validating) return json(200, await registry.validate(operator, body.manifest, allowed(body.source, "source", PROVIDER_MANIFEST_SOURCES)));
    const reason = allowed(body.reason, "reason", PROVIDER_CHANGE_REASONS);
    const generation = expectedGeneration(body.expectedGeneration);
    if (saving) return json(200, await registry.saveDraft(operator, {
      manifest: body.manifest, source: allowed(body.source, "source", PROVIDER_MANIFEST_SOURCES), expectedGeneration: generation, reason,
    }));
    if (typeof body.expectedDigest !== "string" || !DIGEST.test(body.expectedDigest)) {
      throw new ProviderManifestError("expectedDigest", "Use the reviewed draft digest.");
    }
    return json(201, await registry.publish(operator, {
      targetId: targetOrAction, expectedGeneration: generation, expectedDigest: body.expectedDigest, reason,
    }));
  } catch (error) {
    try {
      if (error instanceof ProviderManifestError) {
        await auditDenial("invalid_transition");
        return transitionTarget ? json(400, { error: "invalid_transition" })
          : json(400, { error: "invalid_manifest", field: error.field, message: error.message });
      }
      if (error instanceof ProviderRegistryError) {
        await auditDenial(error.denial ?? "operator_required");
        return json({ forbidden: 403, not_found: 404, conflict: 409 }[error.code],
          { error: error.code, message: error.message, ...(error.denial ? { reason: error.denial } : {}) });
      }
    } catch {
      // A denial audit failure must not expose database or request data.
    }
    // Database and parser errors may contain fragments of the request. Keep errors generic at the HTTP boundary.
    return { ...json(500, { error: "provider_registry_unavailable" }), operationError: new Error("Provider registry operation failed.") };
  }
}
