import { NeoApplicationLifecycleError } from "../neo-core/application-lifecycle";
import { IndustryTemplateError, instantiateIndustryTemplate, listIndustryTemplates, previewIndustryTemplate } from "../neo-core/industry-template-onboarding";
import { NeoMembershipError } from "../neo-core/membership";
import { NeoProgrammeRuntimeError } from "../neo-core/programme-runtime";
import { NeoTenantIsolationError } from "../neo-core/tenant-isolation";
import { NeoWorkflowError } from "../neo-core/workflow-store";
import type { AppDatabase } from "../shared/db";
import { PlatformDomainConfirmationError } from "../shared/platform/domain-confirmation";
import type { NeoProgrammeSessionResolver } from "./neo-programme-session";
import type { WebResponse } from "./web";

export async function neoIndustryTemplateResponse(db: AppDatabase, input: {
  method: "GET" | "POST"; workspaceId: string; step?: string; body: string; contentType?: string;
  secret?: string; resolveSession: NeoProgrammeSessionResolver;
}): Promise<WebResponse> {
  const session = input.secret ? await input.resolveSession(true) : undefined;
  if (!session) return reply(401, { message: "Sign in to set up a template." });
  const actor = { workspaceId: input.workspaceId, actorUserId: session.actorUserId, sessionId: session.sessionId };
  try {
    if (input.method === "GET") return reply(200, await listIndustryTemplates(db, actor));
    if (input.contentType?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
      return reply(415, { message: "Send a JSON template setup request." });
    }
    if (Buffer.byteLength(input.body) > 4_096) return reply(413, { message: "The request is too large." });
    const body: unknown = JSON.parse(input.body);
    if (body && typeof body === "object" && !Array.isArray(body)) {
      if (input.step === "preview" && exactFields(body, ["templateId", "version", "key", "paymentAmounts"])) {
        return reply(200, await previewIndustryTemplate(db, actor, body));
      }
      if (input.step === "confirm" && exactFields(body, ["templateId", "token"])) {
        return reply(201, await instantiateIndustryTemplate(db, actor, body));
      }
    }
    return reply(400, { message: "Choose a template to preview or confirm its exact review." });
  } catch (error) {
    if (error instanceof SyntaxError) return reply(400, { message: "Send a valid JSON template setup request." });
    const workspaceFailure = error instanceof NeoApplicationLifecycleError || error instanceof NeoProgrammeRuntimeError
      || error instanceof NeoMembershipError;
    if (error instanceof NeoTenantIsolationError || (workspaceFailure && (error.code === "forbidden" || error.code === "not_found"))) {
      return reply(403, { message: "You do not have access to set up this template in the workspace." });
    }
    if (error instanceof PlatformDomainConfirmationError) {
      return reply(409, { message: "The confirmation is invalid or no longer open. Preview the template again." });
    }
    if (error instanceof IndustryTemplateError) {
      return reply(error.code === "unavailable" ? 404 : error.code === "invalid_input" ? 400 : 409, { message: error.message });
    }
    if ((workspaceFailure && error.code === "conflict") || error instanceof NeoWorkflowError) {
      return reply(409, { message: "The application key, programme key or review role conflicts with the workspace setup." });
    }
    throw error;
  }
}

function exactFields<Key extends string>(value: object, keys: readonly Key[]): value is Record<Key, unknown> {
  return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function reply(status: number, body: unknown): WebResponse {
  return {
    status, body: JSON.stringify(body), contentType: "application/json; charset=utf-8",
    headers: { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" },
  };
}
