// Runs arms over the conversations and scores what Neo would do with each plan, using Neo's own resolver. No database, no writes to Neo.
import { appendFileSync, writeFileSync } from "node:fs";
import { conversations, type Conversation } from "./conversations";
import { createPlanner } from "./index";
import { BASE_URL } from "./shared";
import { judge } from "./rules";
const root = process.env.NEO_ROOT ?? new URL("../..", import.meta.url).pathname;
const { resolveBoundTarget, recordBoundOutcome } = await import(root + "/platform/neo-api/src/shared/conversation-continuity.ts");
const [armList, split, out] = process.argv.slice(2); if (!armList || !out) throw new Error("run.ts <arm,arm> <tuned|untuned|all> <new file>");
writeFileSync(out, "", { flag: "wx" });
const NOW = new Date().toISOString(), binding = { sessionId: "s", actorUserId: "u", tenantId: "t", routeId: "r", now: NOW };
const offered = ["conversation", "human_support", "privacy", "homes", "reminders", "activities", "shopping", "orders", "sell_item"];

/** The model's words as a bounded request. An id never comes from the model. */
function goalOf({ operation, reference, kind: any, name, position, day }: any) {
  const kind = any === "any" ? undefined : any, at = Date.parse(NOW);
  if (reference === "named" && name.trim()) return { operation, reference: { type: "named", kind, hint: name.trim() } };
  if (reference === "ordinal") return { operation, reference: { type: "ordinal", kind, ordinal: position } };
  if (reference === "focus") return { operation, reference: { type: "focus", kind } };
  if (reference === "recent" && day !== "none") return { operation, reference: { type: "recent", kind, from: new Date(at - (day === "today" ? 0.5 : 1.5) * 86_400_000).toISOString(), to: new Date(at + 1 - (day === "today" ? 0 : 0.5) * 86_400_000).toISOString() } };
  return { operation, reference: { type: "none", kind } };
}
/** "talk", "which", a plain capability, or "cancel <record>". Show and continue both only open a record. */
function outcome(plan: any, c: Conversation, state: any) {
  const candidates = c.saved.map((s, i) => ({ ...s, id: String(i), revision: 1, updatedAt: NOW }));
  // The same conditions as Neo's turn loop, for what a planner controls. Neo marks every plan with an unknown intent as needing a question, so that
  // mark alone means nothing. A purpose counts only in a plan that asks for nothing else. Otherwise the message is a question or plain talk.
  const act = plan.conversationalAct, open = !act || act === "none" || act === "chat";
  if (plan.purpose && plan.purpose !== "answer" && plan.intent === "unknown" && open && !plan.semanticDelta && !plan.requiredTools?.length
    && !plan.intents?.some((i: any) => i.type !== "unknown" && i.type !== "general_conversation")
    && (plan.defaultedClarification || (!plan.needsClarification && !plan.clarificationQuestion?.trim())) && !plan.missingInformation?.length
    && !plan.requiresConfirmation && !plan.confirmationProvided && !plan.proposedStateChanges?.length && (plan.action ?? "none") === "none" && !plan.selectionIndex) {
    if (plan.purpose === "request_reminder") return { did: "remind" };
    if (plan.purpose === "request_home_alert") return { did: "alert" };
    // The merged planner has one purpose for a saved home and one for anything unclear; it cannot name another record.
    const wanted = plan.purpose === "resume_home" ? { operation: "show", reference: "none", kind: "home_search" } : plan.activity;
    const found = wanted ? resolveBoundTarget({ goal: goalOf(wanted), state, candidates }) : { status: "none" };
    return found.status === "resolved" ? { did: wanted.operation + " " + c.saved[Number(found.target.id)]!.label, target: found.target } : { did: "which" };
  }
  if (plan.intent === "unknown" && ["chat", "about_neo", "closing"].includes(act)) return { did: "talk" };
  if (plan.needsClarification) return { did: "which" };
  const plain: Record<string, string> = { buyer_discovery: plan.catalogueOverview ? "browse" : "shop", order_tracking: "order", product_creation: "sell", seller_registration: "sell", privacy_request: "delete", unknown: "talk", greeting: "talk" };
  return { did: plain[plan.intent] ?? plan.intent };
}
for (const arm of armList.split(",")) {
  await fetch(BASE_URL.replace("/v1", "/stats"), { method: "DELETE" });
  for (const c of conversations().filter((x) => split === "all" || x.split === split)) {
    const planner = await createPlanner(arm); let state: any = { ...binding, recent: [] };
    for (const [i, { say, accept }] of c.turns.entries()) {
      const savedActivities = c.saved.map(({ kind, state, label }) => ({ kind, state, label: kind === "reminder" ? "Reminder" : label }));
      const from = performance.now(); let did = "error", why = "", target, raw: any;
      try { raw = await planner.plan({ body: say, messageType: "text", offered: offered as never, ...(savedActivities.length && { savedActivities }) });
        ({ did, target } = outcome(raw, c, state) as { did: string; target?: any }); } catch (e) { why = String((e as Error).message).slice(0, 200); }
      // The whole plan is kept, so a later correction to this file can be replayed on it.
      appendFileSync(out, JSON.stringify({ arm, id: c.id, turn: i + 1, say, accept, did, why: why || undefined, ms: Math.round(performance.now() - from), ...judge(did, accept), raw }) + "\n");
      state = target ? recordBoundOutcome(binding, state, { capability: "x", outcome: "shown", target })
        : ["talk", "error"].includes(did) ? state : recordBoundOutcome(binding, state, { capability: "x", outcome: "switched" });
    }
  }
  console.error(arm, JSON.stringify(await (await fetch(BASE_URL.replace("/v1", "/stats"))).json(), (k, v) => k === "ms" ? { n: v.length, total: v.reduce((a: number, b: number) => a + b, 0) } : v));
}
process.exit(0);
