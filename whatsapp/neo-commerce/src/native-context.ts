import type { ChatMetadata, ConversationPlannerInput } from "../../../platform/neo-api/src/shared/commerce-conversation-contracts";
import { redactedConversationHistory, type ConversationHistory } from "../../../platform/neo-api/src/shared/conversation-about-neo";

export function nativeRecent(history: ConversationHistory | undefined) {
  return redactedConversationHistory({ recent: history?.recent.slice(-6) ?? [] }).recent;
}

/** Only the task hints already available on this turn. Never forward whole session records. */
export function nativeContext(input: ConversationPlannerInput) {
  const session = input.commerceEnabled === false ? undefined : input.session;
  const metadata = session?.metadata as ChatMetadata | undefined;
  const state = metadata?.commerceState;
  const openItems = (input.openItems ?? []).map(({ id, kind, label, waitingFor }) =>
    ({ id, kind, label, ...(waitingFor && { waitingFor }) }));
  const goals = Object.fromEntries([
    ...(state?.activeGoals ?? []).filter(goal => goal.status !== "completed")
      .map(({ type, status }) => [type, status]),
    ...openItems.map(({ id, label }) => [id, label]),
  ]);
  // The session stores task state, not a transcript. Keep these hints distinct from messages.
  const hints = [
    state?.lastConfirmedAction && "Confirmed: " + state.lastConfirmedAction.split(":")[0],
    ...(state?.unresolvedQuestions ?? []).slice(-4).map(question => "Open question: " + question),
  ];
  const discovery = metadata?.buyerDiscovery;
  const query = state?.buyer?.productQuery ?? discovery?.query;
  if (query) hints.push("Shopping for: " + query);
  const references = [
    ["Buyer order", discovery?.orderNumber],
    ["Tracking", metadata?.orderTracking?.orderNumber],
    ["Return", metadata?.buyerReturn?.orderNumber],
    ["Seller order", metadata?.sellerOrders?.selectedOrderNumber],
    ["Listing", metadata?.productCreation?.title],
  ];
  for (const [label, value] of references) if (value) hints.push(label + ": " + value);
  discovery?.recommendations?.forEach((item, index) => {
    const selected = discovery.selectedVariantId && item.variantId === discovery.selectedVariantId;
    hints.push("Option " + (index + 1) + (selected ? " (selected)" : "") + ": " + item.title);
  });
  const taskHints = redactedConversationHistory({
    recent: hints.filter((text): text is string => Boolean(text)).map(text => ({ from: "neo", text })),
  }).recent.map(({ text }) => text);
  return {
    goals,
    lastTalkedAbout: session?.currentIntent && session.currentIntent !== "unknown" ? session.currentIntent : null,
    recent: input.recent ?? [],
    taskHints,
    neoAsked: input.neoAsked ?? "",
    message: input.body ?? "",
    messageType: input.messageType,
    session: session ? { roleContext: session.roleContext, currentIntent: session.currentIntent, state: session.state } : null,
    openItems,
    neoCapabilities: input.capabilities ?? [],
  };
}
