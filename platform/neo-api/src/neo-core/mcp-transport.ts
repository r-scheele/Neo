import { randomUUID } from "node:crypto";
import { isIP } from "node:net";

import type { AppEnv } from "../shared/env";
import { createGuardedFetch, GuardedHttpsError } from "../shared/guarded-https";
import type { Observability } from "../shared/observability";
import type { ProviderState } from "../shared/platform/domain-provider";

const versions = { modern: "2026-07-28", handshake: "2025-11-25" } as const;
export type McpRevision = typeof versions[keyof typeof versions];
export type McpTargetScope = Readonly<{
  deployment: string;
  environment: AppEnv;
  mode: Extract<ProviderState, "sandbox" | "live">;
}>;

export type McpServerRegistration = McpTargetScope & Readonly<{
  key: string;
  revision: number;
  provider: string;
  targetRef: string;
  registryTargetId?: string;
  endpoint: string;
  resource: string;
  metadataOrigins: readonly string[];
  issuerOrigins: readonly string[];
  clientId: string;
  profile: keyof typeof versions;
  allowedRevisions: readonly McpRevision[];
  toolPolicyRef: string;
  timeoutMs: number;
  maxBytes: number;
  enabled: boolean;
}>;

export type McpErrorCode = GuardedHttpsError["code"] | "registration" | "version" | "capability"
  | "session" | "status" | "content_type" | "reply" | "rpc" | "result_type" | "connection" | "tool_policy" | "intent_unknown";
type SendState = GuardedHttpsError["sendState"];

export class McpError extends Error {
  constructor(readonly code: McpErrorCode, readonly sendState: SendState = "not_sent") {
    super(code === "intent_unknown" ? "An earlier attempt for this subject and scope is still in progress or its outcome is unknown." : `MCP request refused (${code}).`);
    this.name = "McpError";
  }
}

const keyPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;
const appEnvs = new Set(["local", "test", "staging", "production"]);

function reviewedHttps(raw: string): URL {
  try {
    const url = new URL(raw);
    if (url.protocol === "https:" && url.href === raw && !url.username && !url.password
      && !url.port && !url.hash && !isIP(url.hostname) && !url.hostname.startsWith("[")) return url;
  } catch { /* report only the bounded registration error */ }
  throw new McpError("registration");
}

export function createMcpServerResolver(records: readonly McpServerRegistration[]) {
  const entries = new Map<string, McpServerRegistration>();
  const targets = new Set<string>();
  for (const record of records) {
    reviewedHttps(record.endpoint);
    reviewedHttps(record.resource);
    const origins = [...record.metadataOrigins, ...record.issuerOrigins];
    const target = JSON.stringify([record.provider, record.targetRef]);
    if (origins.some((origin) => reviewedHttps(`${origin}/`).origin !== origin)
      || ![record.key, record.deployment, record.provider, record.targetRef, record.toolPolicyRef].every((key) => keyPattern.test(key))
      || (record.registryTargetId !== undefined && !keyPattern.test(record.registryTargetId))
      || typeof record.clientId !== "string" || !record.clientId.trim() || record.clientId.length > 256
      || !Number.isSafeInteger(record.revision) || record.revision < 1
      || !appEnvs.has(record.environment) || !["sandbox", "live"].includes(record.mode)
      || !Object.hasOwn(versions, record.profile)
      || record.allowedRevisions.length !== 1 || record.allowedRevisions[0] !== versions[record.profile]
      || !Number.isSafeInteger(record.timeoutMs) || record.timeoutMs < 1 || record.timeoutMs > 60_000
      || !Number.isSafeInteger(record.maxBytes) || record.maxBytes < 1 || record.maxBytes > 1_048_576
      || typeof record.enabled !== "boolean" || entries.has(record.key) || targets.has(target)) {
      throw new McpError("registration");
    }
    targets.add(target);
    entries.set(record.key, Object.freeze({
      ...record, allowedRevisions: Object.freeze([...record.allowedRevisions]),
      metadataOrigins: Object.freeze([...record.metadataOrigins]), issuerOrigins: Object.freeze([...record.issuerOrigins]),
    }));
  }
  return (key: string, scope: McpTargetScope): McpServerRegistration => {
    const record = entries.get(key);
    if (!record?.enabled || record.environment !== scope.environment
      || record.mode !== scope.mode || record.deployment !== scope.deployment) throw new McpError("registration");
    return record;
  };
}

type Data = Record<string, unknown>;
type Method = "initialize" | "notifications/initialized" | "server/discover" | "tools/list" | "tools/call";
type Reply = { result: Data; error?: never } | { result?: never; error: Data };

export function mcpObject(value: unknown): Data | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Data : undefined;
}

function invalid(code: McpErrorCode): never {
  throw new McpError(code, "may_have_been_sent");
}

async function readBody(response: Response, maxBytes: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > maxBytes) invalid("response_size");
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

const maxDepth = 48;
const maxTools = 100;
const maxToolBytes = 16_384;
const maxNotifications = 100;
const schemaMaps = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas", "dependencies"]);
const schemaArrays = new Set(["allOf", "anyOf", "oneOf", "prefixItems"]);
const schemaValues = new Set(["items", "additionalItems", "additionalProperties", "contains", "propertyNames", "not",
  "if", "then", "else", "unevaluatedProperties", "unevaluatedItems", "contentSchema"]);

export function boundedJson(value: unknown): boolean {
  const pending = [{ value, depth: 0 }];
  let nodes = 0;
  while (pending.length) {
    const item = pending.pop()!;
    if (++nodes > 100_000 || item.depth > maxDepth) return false;
    if (item.value && typeof item.value === "object") {
      for (const child of Object.values(item.value)) pending.push({ value: child, depth: item.depth + 1 });
    }
  }
  return true;
}

export function validateMcpBearer(value: string | undefined): void {
  if (value !== undefined && (typeof value !== "string" || !/^[A-Za-z0-9._~+/-]+=*$/u.test(value) || value.length > 4096)) {
    throw new McpError("tool_policy");
  }
}

/** Header annotations are supported for discovery only when statically reachable and valid. */
export function mcpHeaderAnnotations(schema: unknown): "none" | "present" | "invalid" {
  if (!mcpObject(schema) || !boundedJson(schema)) return "invalid";
  const pending = [{ value: schema, property: false, reachable: true }];
  const headers = new Set<string>();
  while (pending.length) {
    const { value, property, reachable } = pending.pop()!;
    if (!value || typeof value !== "object") continue;
    const object = mcpObject(value);
    if (object && Object.hasOwn(object, "x-mcp-header")) {
      const header = object["x-mcp-header"];
      if (!property || !reachable || typeof header !== "string" || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u.test(header)
        || typeof object.type !== "string" || !["string", "integer", "boolean"].includes(object.type) || headers.has(header.toLowerCase())) return "invalid";
      headers.add(header.toLowerCase());
    }
    if (!object) continue;
    for (const [key, child] of Object.entries(object)) {
      const map = schemaMaps.has(key) ? mcpObject(child) : undefined;
      if (map) {
        for (const definition of Object.values(map)) {
          pending.push({ value: definition, property: key === "properties", reachable: reachable && key === "properties" });
        }
      } else if ((schemaArrays.has(key) || key === "items") && Array.isArray(child)) {
        for (const definition of child) pending.push({ value: definition, property: false, reachable: false });
      } else if (schemaValues.has(key)) {
        pending.push({ value: child, property: false, reachable: false });
      }
    }
  }
  return headers.size ? "present" : "none";
}

async function readReply(response: Response, maxBytes: number, contentType: string, id: string): Promise<Reply> {
  let reply: Reply | undefined;
  let notifications = 0;
  function parse(text: string, stream: boolean): void {
    const message = mcpObject(JSON.parse(text));
    if (message?.jsonrpc !== "2.0" || !boundedJson(message)) invalid("reply");
    if (stream && typeof message.method === "string" && message.method.length > 0
      && !Object.hasOwn(message, "id") && !Object.hasOwn(message, "result") && !Object.hasOwn(message, "error")
      && (!Object.hasOwn(message, "params") || mcpObject(message.params) || Array.isArray(message.params))) {
      if (++notifications > maxNotifications) invalid("reply");
      return;
    }
    if (reply || message.id !== id || Object.hasOwn(message, "method")) invalid("reply");
    const result = mcpObject(message.result);
    const error = mcpObject(message.error);
    if (result && !Object.hasOwn(message, "error")) reply = { result };
    else if (error && !Object.hasOwn(message, "result") && Number.isSafeInteger(error.code)
      && typeof error.message === "string") reply = { error };
    else invalid("reply");
  }
  if (contentType === "application/json") {
    parse(await readBody(response, maxBytes), false);
    return reply ?? invalid("reply");
  }
  const reader = response.body?.getReader();
  if (!reader) invalid("reply");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let line = "";
  let data: string[] = [];
  let skipLf = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        decoder.decode();
        return reply ?? invalid("reply");
      }
      bytes += value.byteLength;
      if (bytes > maxBytes) invalid("response_size");
      const chunk = decoder.decode(value, { stream: true });
      for (const char of chunk) {
        if (skipLf && char === "\n") {
          skipLf = false;
          continue;
        }
        skipLf = char === "\r";
        if (char !== "\n" && !skipLf) {
          line += char;
          continue;
        }
        if (!line) {
          const event = data.join("\n");
          if (event) parse(event, true);
          data = [];
        } else if (line === "data" || line.startsWith("data:")) {
          data.push(line.slice(5).replace(/^ /u, ""));
        }
        line = "";
      }
      // Process the whole chunk for duplicate replies, then close instead of waiting for a server EOF.
      if (reply) return reply;
    }
  } finally {
    reader.releaseLock();
  }
}

/** Internal wire adapter. Callers must use the connection service to dispatch tools. */
export function createMcpWire(
  record: McpServerRegistration, log?: Observability["log"], fixtureFetch?: typeof fetch,
) {
  const revision = versions[record.profile];
  const host = new URL(record.endpoint).hostname;
  if (fixtureFetch && (record.environment !== "test" || record.mode !== "sandbox" || !host.endsWith(".invalid"))) {
    throw new McpError("registration");
  }
  const request = fixtureFetch ?? createGuardedFetch({
    allowedHosts: [host], idleTimeoutMs: record.timeoutMs, totalTimeoutMs: record.timeoutMs,
    maxRequestBytes: record.maxBytes, maxResponseBytes: record.maxBytes,
  });

  async function exchange(method: Method, params: Data, signal?: AbortSignal, bearer?: string): Promise<Data | undefined> {
    const start = performance.now();
    let failure: McpErrorCode | undefined;
    let response: Response | undefined;
    const deadline = AbortSignal.timeout(record.timeoutMs);
    try {
      if (signal?.aborted) throw new McpError("cancelled");
      const headers: Record<string, string> = {
        Accept: "application/json, text/event-stream", "Content-Type": "application/json",
        "MCP-Protocol-Version": revision,
      };
      const id = method === "notifications/initialized" ? undefined : randomUUID();
      if (record.profile === "modern") {
        params = { ...params, _meta: {
          "io.modelcontextprotocol/protocolVersion": revision, "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "Neo", version: "1" },
        } };
        headers["Mcp-Method"] = method;
        if (method === "tools/call") headers["Mcp-Name"] = String(params.name);
      }
      validateMcpBearer(bearer);
      if (bearer !== undefined) {
        headers.Authorization = `Bearer ${bearer}`;
      }
      const body = JSON.stringify({ jsonrpc: "2.0", id, method, params });
      if (Buffer.byteLength(body, "utf8") > record.maxBytes) throw new McpError("request_size");
      response = await request(record.endpoint, {
        method: "POST", headers, body, redirect: "error", signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      });
      if (response.redirected || (response.status >= 300 && response.status < 400)) invalid("redirect");
      if (response.headers.has("mcp-session-id")) invalid("session");
      if (id === undefined) {
        if (response.status !== 202 || (await readBody(response, record.maxBytes)) !== "") invalid("reply");
        return;
      }
      const modernBadRequest = record.profile === "modern" && response.status === 400;
      if (response.status !== 200 && !modernBadRequest) invalid("status");
      const mediaType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
      if (mediaType !== "application/json" && (modernBadRequest || mediaType !== "text/event-stream")) invalid("content_type");
      const reply = await readReply(response, record.maxBytes, mediaType, id);
      if (reply.error) {
        if (record.profile === "modern" && reply.error.code === -32022) {
          // This profile has one implemented revision. An error for that revision cannot select a different one.
          invalid("version");
        }
        invalid(modernBadRequest && method !== "server/discover" ? "status" : "rpc");
      }
      if (modernBadRequest) invalid("status");
      if (record.profile === "modern" && reply.result.resultType !== undefined && reply.result.resultType !== "complete"
        && !(method === "tools/call" && reply.result.resultType === "input_required")) invalid("result_type");
      if (method === "server/discover" || method === "initialize") {
        const { supportedVersions, protocolVersion, capabilities } = reply.result;
        if (method === "server/discover" ? !Array.isArray(supportedVersions) || !supportedVersions.includes(revision)
          : protocolVersion !== revision) invalid("version");
        if (!mcpObject(mcpObject(capabilities)?.tools)) invalid("capability");
      }
      if (method === "tools/list" && (!Array.isArray(reply.result.tools)
        || (reply.result.nextCursor !== undefined && typeof reply.result.nextCursor !== "string"))) invalid("reply");
      if (bearer && JSON.stringify(reply.result).includes(bearer)) invalid("reply");
      return reply.result;
    } catch (error) {
      const safeError = error instanceof McpError ? error
        : error instanceof GuardedHttpsError
          ? new McpError(error.code === "cancelled" && deadline.aborted && !signal?.aborted ? "total_timeout" : error.code, error.sendState)
        : new McpError(signal?.aborted ? "cancelled" : deadline.aborted ? "total_timeout"
          : response ? "reply" : "transport", "may_have_been_sent");
      failure = safeError.code;
      throw safeError;
    } finally {
      await response?.body?.cancel().catch(() => {});
      try {
        log?.({ event: "mcp.transport", provider: record.provider, serverKey: record.key, mode: record.mode,
          revision, method, durationMs: Math.round(performance.now() - start), failure });
      } catch { /* logging cannot change the observed outcome */ }
    }
  }

  return {
    async negotiate(signal?: AbortSignal): Promise<McpRevision> {
      if (record.profile === "modern") await exchange("server/discover", {}, signal);
      else {
        await exchange("initialize", { protocolVersion: revision, capabilities: {},
          clientInfo: { name: "Neo", version: "1" } }, signal);
        await exchange("notifications/initialized", {}, signal);
      }
      return revision;
    },
    async toolsPage(cursor?: string, bearer?: string, signal?: AbortSignal) {
      const result = await exchange("tools/list", cursor === undefined ? {} : { cursor }, signal, bearer);
      if (!result) invalid("reply");
      const tools = result.tools as unknown[];
      if (tools.length > maxTools) invalid("response_size");
      return {
        tools: tools.filter((tool) => Buffer.byteLength(JSON.stringify(tool), "utf8") <= maxToolBytes
          && mcpHeaderAnnotations(mcpObject(tool)?.inputSchema) === "none"),
        nextCursor: result.nextCursor as string | undefined,
      };
    },
    async call(name: string, args: Data, bearer?: string, signal?: AbortSignal) {
      return await exchange("tools/call", { name, arguments: args }, signal, bearer) ?? invalid("reply");
    },
  };
}
