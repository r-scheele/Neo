import { channel } from "node:diagnostics_channel";
import { normalizeLabel } from "../../../platform/neo-api/src/shared/presentation/interaction";
import { WHATSAPP_PRESENTATION_LIMITS as L } from "../../../platform/neo-api/src/shared/presentation/limits";
import { choiceSurface } from "../../../platform/neo-api/src/shared/presentation/selector";
import type { WhatsAppOutboundMessagePayload } from "../../../platform/neo-api/src/shared/whatsapp-contracts";

const surfaces = {
  activity: { prefix: "activity:", button: "View activity" },
  reminder: { prefix: "rt:", button: "My reminders" },
  property: { prefix: "pw:", button: "Choose an option" },
  shopping: { prefix: "shop:", button: "Choose size" },
  listing: { prefix: "listing:", button: "My listings" },
  saved: { prefix: "saved-request:", button: "My request" },
};
export type PrivateWorkflow = keyof typeof surfaces;
export type PrivateReply = {
  body: string;
  choices?: readonly { id: string; title: string; description?: string }[];
  /** Label of the list button when the surface's usual one would be wrong. */
  button?: string;
  outcome?: "cancelled" | "completed" | "expired";
};

// No message content, participant, task or control identifiers in diagnostics.
const metrics = channel("neo.whatsapp.private-turn");
export function recordPrivateTurn(workflow: PrivateWorkflow, event: string) {
  metrics.publish({ workflow, event });
}

/** These choices already carry the owning workflow's versioned IDs. Never mint replacement authority. */
export function presentPrivateReply(workflow: PrivateWorkflow, reply: PrivateReply): WhatsAppOutboundMessagePayload {
  const { body, choices = [] } = reply;
  if (reply.outcome === "cancelled" || reply.outcome === "completed" || reply.outcome === "expired") recordPrivateTurn(workflow, reply.outcome);
  if (!choices.length) return { messageType: "text", body };
  recordPrivateTurn(workflow, "eligible");
  const fallback = (reason: string): WhatsAppOutboundMessagePayload => {
    recordPrivateTurn(workflow, reason);
    const safe = choices.length <= L.listRows && choices.every(({ title }) =>
      title.trim() && title.length <= 80 && !/[\r\n]|(?:rt|pw|shop|activity|listing):/i.test(title));
    const labels = safe ? choices.map(({ title }) => title.trim()) : [];
    const hint = labels.length && new Set(labels.map(normalizeLabel)).size === labels.length
      ? "Reply with " + labels.map(label => "“" + label + "”").join(" or ") + "."
      : "Please ask again for updated options.";
    return { messageType: "text", body: body.length + hint.length + 1 <= L.textBody ? body + "\n" + hint : body };
  };
  if (body.length > L.body || choices.length > L.listRows) return fallback("surface_limit");
  const { prefix } = surfaces[workflow];
  const button = reply.button ?? surfaces[workflow].button;
  const ids = new Set<string>(), labels = new Set<string>();
  for (const { id, title, description } of choices) {
    const label = normalizeLabel(title);
    const homeAction = workflow === "activity" && /^pw:activity:[a-f0-9]{32}$/.test(id);
    if ((!homeAction && !id.startsWith(prefix)) || id.length <= prefix.length || id.length > 200 || /\s/.test(id) || ids.has(id)
      || !label || labels.has(label) || /[\r\n]/.test(title) || (description?.length ?? 0) > L.listRowDescription) {
      return fallback("invalid_choices");
    }
    ids.add(id);
    labels.add(label);
  }
  const surface = choiceSurface(choices.map(({ title, description }) => ({ label: title, description })));
  if (surface === "text") return fallback("overlong_label");
  recordPrivateTurn(workflow, surface);
  return { messageType: "interactive", body, interactive: surface === "buttons"
    ? { type: "button", body, buttons: choices.map(({ id, title }) => ({ id, title })) }
    : { type: "list", body, buttonText: button, sections: [{ rows: choices.map(({ id, title, description }) => ({ id, title, description })) }] } };
}
