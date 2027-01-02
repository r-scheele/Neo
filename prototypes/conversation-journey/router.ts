// The part a framework would not supply: what the model is told, which capabilities it may choose, and what each one does.
// Both routing arms use this file unchanged.
import { MODEL_URL } from "./model";
import type { Control } from "./neo";

export type State = { active?: string; goals: Record<string, string>; recent: string[] };
export type Decision = { name: string; args: Record<string, string | number> };
export const emptyState = (): State => ({ goals: {}, recent: [] });

const tool = (name: string, description: string, properties: Record<string, "string" | "integer"> = {}) => ({
  type: "function" as const,
  function: { name, description, parameters: { type: "object", additionalProperties: false, required: Object.keys(properties),
    properties: Object.fromEntries(Object.entries(properties).map(([key, type]) => [key, { type }])) } },
});
export const tools = [
  tool("find_home", "Start a new search for a home to rent.", { area: "string", bedrooms: "integer", max_yearly_rent_naira: "integer", preference: "string" }),
  tool("change_home_budget", "Change the rent limit of the existing home search.", { max_yearly_rent_naira: "integer" }),
  tool("alert_for_home_search", "Ask to be alerted about the existing home search."),
  tool("show_home_search", "Show the existing home search and anything new for it."),
  tool("find_item", "Look for a product to buy and ask to be told when it is found.", { item: "string", max_price_naira: "integer" }),
  tool("item_details", "Answer the question about condition and area for the product being looked for.", { condition: "string", area: "string" }),
  tool("cancel_item_request", "Stop looking for the product."),
  tool("create_reminder", "Set a reminder.", { what: "string", when: "string" }),
  tool("list_reminders", "Show the reminders."),
  tool("pass_to_neo", "Anything else: hand the person's own words to Neo unchanged."),
];

export function prompt(state: State, message: string) {
  return [
    { role: "system", content: "You route one WhatsApp message for Neo. Choose exactly one tool. A person keeps several goals at once and moves between them; "
      + "words like it, this or that mean the goal they were last talking about, or the goal they name. Never drop or change a goal they did not mention. /no_think" },
    { role: "user", content: JSON.stringify({ goals: state.goals, lastTalkedAbout: state.active ?? null, recent: state.recent, message }) },
  ];
}

export async function decide(state: State, message: string): Promise<Decision> {
  if (process.env.SCRIPTED) return (await import("./scripted")).scripted(message);
  const response = await fetch(MODEL_URL + "/chat/completions", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "local", temperature: 0, seed: 7, max_tokens: 300, messages: prompt(state, message), tools, tool_choice: "required",
      chat_template_kwargs: { enable_thinking: false } }) });
  if (!response.ok) throw new Error(`Model HTTP ${response.status}: ${await response.text()}`);
  const call = ((await response.json()) as any).choices?.[0]?.message?.tool_calls?.[0]?.function;
  if (!call || !tools.some((t) => t.function.name === call.name)) return { name: "pass_to_neo", args: {} };
  try { return { name: call.name, args: JSON.parse(call.arguments || "{}") }; } catch { return { name: "pass_to_neo", args: {} }; }
}

const naira = (value: unknown) => "₦" + Math.round(Number(value)).toLocaleString("en-NG");

/** A decision becomes one sentence Neo already understands, so records, confirmations and replies stay Neo's. */
export function neoWords(decision: Decision, message: string): string {
  const a = decision.args;
  switch (decision.name) {
    case "find_home": return `I’m looking for a ${a.bedrooms}-bedroom apartment in ${a.area}, preferably ${a.preference || "anything"}. My budget is ${naira(a.max_yearly_rent_naira)} per year.`;
    case "change_home_budget": return `Actually, make it ${naira(a.max_yearly_rent_naira)}`;
    // Neo's home search takes this wording after other goals; a longer request is claimed by saved shopping requests.
    case "alert_for_home_search": return "Notify me";
    case "show_home_search": return "Any updates on the apartment?";
    case "find_item": return `I need ${a.item} under ${naira(a.max_price_naira)}. Let me know when you find them.`;
    // The person's own words: a rewritten answer loses what Neo accepts (“anywhere” became “any”).
    case "item_details": return message;
    case "cancel_item_request": return "Cancel my request";
    case "create_reminder": return `Remind me ${a.when} to ${a.what}`;
    case "list_reminders": return "Show my reminders.";
    default: return message;
  }
}

const goalOf: Record<string, string> = { find_home: "home", change_home_budget: "home", alert_for_home_search: "home", show_home_search: "home",
  find_item: "item", item_details: "item", cancel_item_request: "item", create_reminder: "reminder", list_reminders: "reminder" };

export function remember(state: State, decision: Decision | undefined, message: string, reply: { body: string; controls: Control[] }): State {
  const goal = decision && goalOf[decision.name];
  const goals = { ...state.goals };
  if (goal && decision) goals[goal] = `${decision.name} ${JSON.stringify(decision.args)} -> ${reply.body.slice(0, 160)}`;
  return { active: goal ?? state.active, goals, recent: [...state.recent, `them: ${message.slice(0, 200)}`, `neo: ${reply.body.slice(0, 160)}`].slice(-6) };
}
