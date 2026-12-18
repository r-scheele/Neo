import type { AppDatabase } from "../shared/db";
import { NeoDocumentError } from "../neo-core/document-templates";
import { downloadNeoDocument } from "../neo-core/documents";
import { NeoPublicAccessError } from "../neo-core/public-access";
import { NeoTenantIsolationError } from "../neo-core/tenant-isolation";
import { resolveNeoProgrammeSession } from "./neo-programme-session";
import type { WebResponse } from "./web";

export async function neoDocumentDownloadResponse(db: AppDatabase, input: {
  method: string; versionId: string; workspaceId: string; seller: boolean;
  cookie?: string; secret?: string; authorization?: string;
}): Promise<WebResponse> {
  const failed = (status: number): WebResponse => ({
    status, contentType: "text/plain; charset=utf-8", body: "Document unavailable.",
    headers: { "Cache-Control": "private, no-store", ...(status === 405 ? { Allow: "GET" } : {}) },
  });
  if (input.method !== "GET") return failed(405);
  try {
    const scope = { workspaceId: input.workspaceId, versionId: input.versionId };
    if (input.authorization !== undefined) {
      const token = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(input.authorization)?.[1];
      if (!token) return failed(404);
      return { status: 200, ...await downloadNeoDocument(db, { ...scope, token }) };
    }
    const actorUserId = (await resolveNeoProgrammeSession(db, input.seller, input.cookie, input.secret))?.actorUserId;
    if (!actorUserId) return failed(401);
    return { status: 200, ...await downloadNeoDocument(db, { ...scope, actorUserId }) };
  } catch (error) {
    if (error instanceof NeoDocumentError || error instanceof NeoPublicAccessError || error instanceof NeoTenantIsolationError) {
      return failed(404);
    }
    throw error;
  }
}
