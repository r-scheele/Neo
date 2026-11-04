/**
 * Reads the typed card payloads the search-agent API already returns.
 *
 * The screens in this flow are re-skinned, not re-plumbed: every value comes
 * from the same generative cards the API sends, and every action is one of the
 * card's own envelopes.
 */

import type { HomesGenerativeCard, HomesGenerativeCardAction, HomesGenerativeScreen } from "@/features/homes/search-agent/card-schema";
import type {
  AlertConsentData,
  BudgetData,
  ReviewData,
  SearchCriteriaData,
  StatusData,
} from "@/features/homes/search-agent/cards";

export type CreateScreenCardData = {
  criteria?: SearchCriteriaData;
  budget?: BudgetData;
  review?: ReviewData;
  status?: StatusData;
  alert?: AlertConsentData;
  criteriaAction?: HomesGenerativeCardAction;
  budgetAction?: HomesGenerativeCardAction;
  alertAction?: HomesGenerativeCardAction;
  reviewAction?: HomesGenerativeCardAction;
  locationAction?: HomesGenerativeCardAction;
};

export function findCard(
  screen: HomesGenerativeScreen | undefined,
  type: HomesGenerativeCard["type"],
): HomesGenerativeCard | undefined {
  return screen?.cards.find((card) => card.type === type);
}

function actionOf(card: HomesGenerativeCard | undefined, actionType: string): HomesGenerativeCardAction | undefined {
  return card?.actions?.find((action) => action.action.actionType === actionType);
}

export function readCreateScreen(screen: HomesGenerativeScreen | undefined): CreateScreenCardData {
  const criteria = findCard(screen, "search_criteria_card");
  const budget = findCard(screen, "budget_rent_fee_card");
  const review = findCard(screen, "search_review_confirm_card");
  const status = findCard(screen, "search_status_controls_card");
  const alert = findCard(screen, "alert_consent_card");
  return {
    criteria: criteria?.data as SearchCriteriaData | undefined,
    budget: budget?.data as BudgetData | undefined,
    review: review?.data as ReviewData | undefined,
    status: status?.data as StatusData | undefined,
    alert: alert?.data as AlertConsentData | undefined,
    criteriaAction: actionOf(criteria, "homes.search.set_criteria"),
    budgetAction: actionOf(budget, "homes.search.set_budget"),
    alertAction: actionOf(alert, "homes.search.consent_alerts"),
    reviewAction: review?.actions?.find((action) => action.action.actionType === "homes.search.stage_action"),
    locationAction: criteria?.actions?.find((action) => action.action.actionType === "homes.ui.navigate"),
  };
}

export type SearchGroup = {
  searchId: string;
  criteria: SearchCriteriaData;
  budget?: BudgetData;
  status?: StatusData;
  review?: ReviewData;
  /** The "Continue this search" card the searches list sends for a draft. */
  open?: HomesGenerativeCard;
  statusCard?: HomesGenerativeCard;
};

/**
 * My searches sends four cards per search (status, open, criteria, budget),
 * in creation order. Grouping them back by search id keeps the API contract
 * unchanged while the list renders one card per search.
 */
export function groupSearchCards(cards: HomesGenerativeCard[]): SearchGroup[] {
  const groups = new Map<string, SearchGroup>();
  for (const card of cards) {
    const data = card.data as { searchId?: unknown; action?: unknown };
    const searchId = typeof data.searchId === "string" ? data.searchId : undefined;
    if (!searchId) continue;
    let group = groups.get(searchId);
    if (!group) {
      group = { searchId, criteria: { searchId, version: 0, referenceLocationSet: false, missingFields: [] } };
      groups.set(searchId, group);
    }
    switch (card.type) {
      case "search_status_controls_card":
        group.status = card.data as StatusData;
        group.statusCard = card;
        break;
      case "search_criteria_card":
        group.criteria = card.data as SearchCriteriaData;
        break;
      case "budget_rent_fee_card":
        group.budget = card.data as BudgetData;
        break;
      case "search_review_confirm_card":
        if (data.action === "open") group.open = card;
        else group.review = card.data as ReviewData;
        break;
    }
  }
  return [...groups.values()];
}

export function groupAction(group: SearchGroup, id: string): HomesGenerativeCardAction | undefined {
  return group.statusCard?.actions?.find((action) => action.id === id);
}

export function groupActionByType(group: SearchGroup, actionType: string): HomesGenerativeCardAction | undefined {
  return actionOf(group.statusCard, actionType);
}

export function actionFor(card: HomesGenerativeCard | undefined, id: string): HomesGenerativeCardAction | undefined {
  return card?.actions?.find((action) => action.id === id);
}
