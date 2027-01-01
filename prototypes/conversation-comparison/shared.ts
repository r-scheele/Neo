// What every arm shares: the instructions, the tools, and how one choice becomes a plan Neo already understands.
// Neo keeps the records, the ownership checks and every confirmation, so no tool here changes anything.
import "./local-only";
import { z } from "zod";
import type { ConversationPlan, ConversationPlannerInput } from "../../platform/neo-api/src/shared/commerce-conversation-contracts";

export const BASE_URL = process.env.MODEL_URL ?? "http://127.0.0.1:8124/v1";
if (!/^http:\/\/127\.0\.0\.1:\d+\/v1$/.test(BASE_URL)) throw new Error("The model must be on 127.0.0.1.");

const operation = z.enum(["show", "continue", "revise", "pause", "resume", "cancel", "complete"]);
const LAST = "the one just discussed", UNCLEAR = "not clear which";
const all = {
  use_saved_record: { offered: "activities", description: "See, check for news on, return to, change, pause, resume, cancel or finish something Neo already keeps for them.",
    input: z.object({ operation, record: z.string(), words: z.string() }) },
  set_home_alert: { offered: "homes", description: "Be told when a home to rent turns up.", input: z.object({}) },
  set_reminder: { offered: "reminders", description: "Set a new reminder for the person themself.", input: z.object({}) },
  find_products: { offered: "shopping", description: "Find a product to buy. Never for a home to rent.",
    input: z.object({ query: z.string(), max_price_naira: z.int().describe("0 when they gave none") }) },
  browse_products: { offered: "shopping", description: "See what is for sale in general.", input: z.object({}) },
  track_order: { offered: "orders", description: "Check an order they placed.", input: z.object({}) },
  sell_item: { offered: "sell_item", description: "Sell something of their own.", input: z.object({}) },
  shop_orders: { offered: "shop", description: "See orders in the shop they own.", input: z.object({}) },
  shop_customers: { offered: "shop", description: "See customers of the shop they own.", input: z.object({}) },
  delete_my_data: { offered: "privacy", description: "Ask for their Neo data to be deleted.", input: z.object({}) },
  ask_which: { offered: "conversation", description: "Ask one short question, only when two things fit equally well.", input: z.object({ question: z.string() }) },
  talk: { offered: "conversation", description: "Anything else: conversation, questions, advice, greetings, thanks.", input: z.object({}) },
} as const;
export type ToolName = keyof typeof all;
export type Choice = { tool: ToolName; args: Record<string, unknown> };
export const TALK: Choice = { tool: "talk", args: {} };
export const isTool = (name: string): name is ToolName => name in all;

export type Turn = { id: string; message: string; saved: string; records: string[]; last?: string; offered: ToolName[] };
/** The person's own records become the only values the model may pick, so it cannot describe one that is not there. */
export const toolset = (t: Turn) => t.offered.map((name) => ({ name, description: all[name].description, input: name !== "use_saved_record" ? all[name].input
  : z.object({ record: z.enum([...new Set(t.records), ...(t.last ? [LAST] : []), UNCLEAR] as [string, ...string[]]), words: z.string().describe("The person's own word for it, such as shoes or dentist"), operation }) }));
const KIND: Record<string, string> = { home_search: "home search", item_request: "request to find an item", listing: "item they are selling", reminder: "reminder" };
// Neo does not give a model the text of a reminder, so all reminders are one choice and the person's word tells them apart.
const option = (a: { kind: string; label: string }) => a.kind === "reminder" ? "a reminder" : `${KIND[a.kind] ?? a.kind}: ${a.label}`;

export function turn(input: ConversationPlannerInput, id: string, last?: string): Turn {
  const offered = new Set<string>(["conversation", "privacy", ...(input.offered ?? [])]);
  const saved = input.savedActivities ?? [];
  return { id, message: input.body ?? "", saved: saved.map((a) => `- ${option(a)} (${a.state})`).join("\n") || "- nothing", records: saved.map(option), last,
    offered: (Object.keys(all) as ToolName[]).filter((name) => offered.has(all[name].offered) && (saved.length || name !== "use_saved_record")) };
}

export const INSTRUCTIONS = "You choose what Neo does with one WhatsApp message. Neo is a personal assistant; people write in English, Pidgin and with typing mistakes. "
  + "Choose exactly one tool for the latest message. A person has several things open at once and moves between them. "
  + "Use a saved record only when they mean one of the records listed. Questions, facts, advice, feelings and writing help are talk, even about the same subject.\n"
  + "Examples, when Neo keeps a request for a blue kettle, a house search in Ajah and a reminder:\n"
  + "- any luck with the kettle -> use_saved_record, show\n- I don buy am already -> use_saved_record, complete\n- hold the house one small -> use_saved_record, pause\n"
  + "- make it a bigger one -> use_saved_record, revise\n- I don take the medicine -> use_saved_record, a reminder, complete, words: medicine\n- how kettle dey work -> talk\n"
  + "- how you dey -> talk\n- which country get the most people -> talk\n- I need a phone charger -> find_products\n- stop my search, when two searches fit -> ask_which";
export const ask = (t: Turn) => `Neo already keeps:\n${t.saved}${t.last ? `\nJust discussed: ${t.last}` : ""}\n\nLatest message: ${t.message}`;

/** The one model call an arm without its own agent loop makes. */
export async function decide(t: Turn, earlier: readonly string[], signal?: AbortSignal): Promise<Choice> {
  const response = await fetch(BASE_URL + "/chat/completions", { method: "POST", signal, headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "local", temperature: 0, tool_choice: "required",
      tools: toolset(t).map(({ name, description, input }) => ({ type: "function", function: { name, description, parameters: z.toJSONSchema(input) } })),
      messages: [{ role: "system", content: INSTRUCTIONS }, { role: "user", content: (earlier.length ? `Earlier messages:\n${earlier.join("\n")}\n\n` : "") + ask(t) }] }) });
  if (!response.ok) throw new Error("model " + response.status);
  const call = ((await response.json()) as any).choices[0].message.tool_calls?.[0]?.function;
  return call && isTool(call.name) ? { tool: call.name, args: JSON.parse(call.arguments) } : TALK;
}
export const line = (t: Turn, { tool, args }: Choice) => `- ${t.message.slice(0, 200)} (${tool}${tool === "use_saved_record" ? `: ${args.operation} ${args.record}` : ""})`;
export const KEEP = 6;

const naira = (value: unknown) => Number.isSafeInteger(value) && Number(value) > 0 ? Number(value) : undefined;
export function toPlan(choice: Choice): ConversationPlan {
  const plan: ConversationPlan = { intent: "unknown", roleContext: "unknown", confidence: 0.95, replyMode: "text", action: "none", selectionIndex: 0,
    needsClarification: false, clarificationQuestion: "", language: "en", reason: choice.tool, purpose: "answer" };
  const a = choice.args as any;
  switch (choice.tool) {
    case "use_saved_record": return { ...plan, purpose: "existing_activity", activity: { operation: a.operation, position: 0, day: "none", ...referenceOf(String(a.record), String(a.words ?? "")) } };
    case "set_home_alert": return { ...plan, purpose: "request_home_alert" };
    case "set_reminder": return { ...plan, purpose: "request_reminder" };
    case "find_products": return { ...plan, intent: "buyer_discovery", roleContext: "buyer",
      extractedEntities: { productQuery: String(a.query ?? ""), ...(naira(a.max_price_naira) && { maximumPriceNaira: naira(a.max_price_naira) }) } as never };
    case "browse_products": return { ...plan, intent: "buyer_discovery", roleContext: "buyer", catalogueOverview: true };
    case "track_order": return { ...plan, intent: "order_tracking", roleContext: "buyer" };
    case "sell_item": return { ...plan, intent: "product_creation", roleContext: "seller" };
    case "shop_orders": return { ...plan, intent: "seller_orders", roleContext: "seller" };
    case "shop_customers": return { ...plan, intent: "seller_customers", roleContext: "seller" };
    case "delete_my_data": return { ...plan, intent: "privacy_request" };
    case "ask_which": return { ...plan, needsClarification: true, clarificationQuestion: String(a.question ?? "").slice(0, 200) || "Which one do you mean?" };
    case "talk": return plan;
  }
}

function referenceOf(record: string, words: string) {
  const none = { reference: "none" as const, kind: "any" as const, name: "" };
  if (record === LAST) return { ...none, reference: "focus" as const };
  if (record === "a reminder") {
    const name = words.toLowerCase().replace(/[^\p{L}\p{N} ]/gu, " ").split(/\s+/).filter((w) => w && !/^(?:a|an|the|my|that|this|one|other|reminders?|cancel|stop|show|pause|resume|it)$/.test(w)).join(" ");
    return { ...none, kind: "reminder" as const, ...(name && { reference: "named" as const, name }) };
  }
  const kind = Object.keys(KIND).find((k) => record.startsWith(KIND[k] + ": "));
  return kind ? { reference: "named" as const, kind: kind as never, name: record.slice(KIND[kind]!.length + 2) } : none;
}
