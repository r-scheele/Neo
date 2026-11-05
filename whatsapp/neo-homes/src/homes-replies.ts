import type { WhatsAppOutboundMessagePayload } from "../../../platform/neo-api/src/shared/whatsapp-contracts";

export type HomesChoice = { id: string; title: string; description?: string };

export function homesReply(body: string, choices: HomesChoice[] = []): WhatsAppOutboundMessagePayload {
  if (choices.length > 10) throw new Error('Homes reply has too many actions.');
  if (!choices.length || body.length > 1024) return { messageType: 'text', body };
  if (choices.length <= 3) return { messageType: 'interactive', body, interactive: { type: 'button', body, buttons: choices.map(({ id, title }) => ({ id, title: title.slice(0, 20) })) } };
  return { messageType: 'interactive', body, interactive: { type: 'list', body, buttonText: 'Choose an action', sections: [{ rows: choices.map(({ id, title, description }) => ({ id, title: title.slice(0, 24), ...(description ? { description: description.slice(0, 72) } : {}) })) }] } };
}
