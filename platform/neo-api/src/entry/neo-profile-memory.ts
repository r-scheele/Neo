import { randomUUID } from "node:crypto";
import { matchesNeoApplicationPreview, neoApplicationPreviewExpiry, signNeoApplicationPreview } from "../neo-core/application-creation";
import {
  changeProfileMemory, PROFILE_MEMORY_FORM_MS, PROFILE_MEMORY_POLICY, PROFILE_MEMORY_PURPOSE, ProfileMemoryError, readProfileMemory,
  type ProfileMemoryAction, type ProfileMemoryCategory,
} from "../neo-core/profile-memory";
import { NeoTenantIsolationError } from "../neo-core/tenant-isolation";
import type { AppDatabase } from "../shared/db";
import { escapeHtml, programmeHtmlResponse } from "./neo-programme-pages";
import type { NeoProgrammeSessionResolver } from "./neo-programme-session";
import type { WebResponse } from "./web";

export async function neoProfileMemoryResponse(
  db: AppDatabase, method: "GET" | "POST", parts: string[],
  request: { body: string; contentType?: string; resolveSession: NeoProgrammeSessionResolver; secret?: string },
): Promise<WebResponse> {
  const seller = parts[0] === "seller";
  const workspaceId = parts[2];
  const title = "Profile memory";
  const page = (status: number, content: string) => programmeHtmlResponse(status, content, title);
  if (parts.length !== 3 || !workspaceId || !/^[A-Za-z0-9_-]{1,200}$/.test(workspaceId)) {
    return page(404, "<h1>Profile memory is unavailable.</h1>");
  }
  // Memory forms are signed with the session secret, so a server without one never serves them.
  const signIn = () => page(401, "<h1>Sign in to manage profile memory.</h1>");
  if (!request.secret) return signIn();
  const secret = request.secret;
  const session = await request.resolveSession(seller);
  if (!session) return signIn();

  const surface = seller ? "seller" : "workspace";
  const base = `/${surface}/profile-memory/${workspaceId}`;
  const actor = { ...session, workspaceId };
  function sign(category: string, action: string, event: string, revision: string, expires: number) {
    return signNeoApplicationPreview(actor, ["neo-profile-memory-v1", surface, PROFILE_MEMORY_PURPOSE, category, action, event, revision],
      expires, secret);
  }
  function form(category: ProfileMemoryCategory, action: ProfileMemoryAction, revision: string | null, fields: string, label: string) {
    const event = randomUUID();
    const current = revision ?? "";
    const token = sign(category, action, event, current, Date.now() + PROFILE_MEMORY_FORM_MS);
    return `<form method="post" action="${base}">
      <input type="hidden" name="category" value="${category}">
      <input type="hidden" name="event" value="${event}">
      <input type="hidden" name="revision" value="${current}">
      <input type="hidden" name="token" value="${token}">
      ${fields}<button name="action" value="${action}">${label}</button></form>`;
  }
  try {
    if (method === "GET") {
      const rows = await readProfileMemory(db, actor);
      return page(200, `<header><h1>Profile memory</h1>
        <p>Choose what Neo can remember for programme insights in this workspace. Consent and saved choices expire after 90 days.</p>
        <nav><a href="/${surface}/reports/${workspaceId}">Programme reports</a></nav></header>
        ${rows.map((row) => {
          const { label, choices } = PROFILE_MEMORY_POLICY[row.category];
          const active = row.expires_at !== null;
          const saved = active && row.value !== null;
          const options = Object.entries(choices).map(([key, text]) =>
            `<option value="${key}"${key === row.value ? " selected" : ""}>${text}</option>`).join("");
          const date = row.expires_at ? new Date(row.expires_at).toISOString().slice(0, 10) : "";
          return `<section class="panel"><h2>${label}</h2><p>${active
            ? `Consent expires ${date} (UTC). ${saved ? "Choice confirmed by you." : "No choice saved."}`
            : "Consent is off."}</p>
            ${active ? form(row.category, "save", row.revision,
              `<label>${label}<select name="value">${options}</select></label>`, saved ? "Save correction" : "Save choice")
                + `<p>${saved ? "Delete clears the choice. " : ""}Withdrawing consent also clears the choice and stops use.</p>`
                + '<div style="display:flex;gap:.75rem;flex-wrap:wrap">'
                + (saved ? form(row.category, "delete", row.revision, "", "Delete choice") : "")
                + form(row.category, "withdraw", row.revision, "", "Withdraw consent")
                + "</div>"
              : form(row.category, "grant", row.revision, "", "Allow for programme insights")}
            </section>`;
        }).join("")}`);
    }

    if (request.contentType?.split(";")[0]?.trim().toLowerCase() !== "application/x-www-form-urlencoded"
      || Buffer.byteLength(request.body) > 2048) return page(400, "<h1>Invalid profile memory request.</h1>");
    const fields = new URLSearchParams(request.body);
    const data = Object.fromEntries(fields);
    const { category, action, event, revision, token, value } = data;
    const expires = neoApplicationPreviewExpiry(token);
    if (fields.size !== Object.keys(data).length
      || fields.size !== (action === "save" ? 6 : 5)
      || !category || !action || !event || revision === undefined || !expires
      || !matchesNeoApplicationPreview(token, sign(category, action, event, revision, expires))) {
      return page(403, `<h1>This form has expired</h1><a href="${base}">Reload profile memory</a>`);
    }
    await changeProfileMemory(db, actor, {
      category, purpose: PROFILE_MEMORY_PURPOSE, action, event, revision: revision || null, value, eventExpiresAt: expires,
    });
    const response = page(303, "");
    return { ...response, headers: { ...response.headers, Location: base } };
  } catch (error) {
    if (error instanceof NeoTenantIsolationError || (error instanceof ProfileMemoryError && error.code === "unavailable")) {
      return page(403, "<h1>Profile memory is unavailable in this workspace.</h1>");
    }
    if (error instanceof ProfileMemoryError) {
      const message = error.code === "invalid" ? "Choose one of the available options." : "Your profile memory has changed. Reload and try again.";
      return page(error.code === "invalid" ? 400 : 409,
        `<h1>${escapeHtml(message)}</h1><a href="${base}">Reload profile memory</a>`);
    }
    throw error;
  }
}
