/**
 * Neo Homes mobile — search-agent lane entrypoint.
 *
 * The foundation backend registers `createHomesSearchAgentHandler()` on the
 * canonical HTTP entrypoint. Nothing else in the platform needs to change
 * for this lane to be live.
 */

export {
  createHomesSearchAgentHandler,
  isHomesSearchAgentAction,
  homesSearchAgentScreenCards,
  type HomesSearchAgentRouteOptions,
} from "./routes";
export {
  buildAlertConsentCard,
  buildBudgetCard,
  buildCriteriaCard,
  buildMatchExplanation,
  buildMatchExplanationCard,
  buildMatchesScreen,
  buildReviewCard,
  buildSearchListScreen,
  buildSearchScreen,
  buildStatusCard,
  createHomesSearchAgent,
  homesCanonicalSearchPlanner,
  HomesSearchAgentError,
  listMatchProjections,
  ownedSearch,
  participantSearches,
  runHomesSearchAgentCommand,
  searchScopeFor,
  unavailableHomesSearchPlanner,
  SEARCH_AGENT_CARD_SCHEMA_VERSION,
  type HomesMatchExplanation,
  type HomesMatchProjection,
  type HomesSearchAgent,
  type HomesSearchAgentCommand,
  type HomesSearchAgentCommandResult,
  type HomesSearchPlanner,
  type HomesSearchPlannerResult,
} from "./service";
export {
  HOMES_GENERATIVE_ACTION_TYPES,
  HOMES_GENERATIVE_CARD_TYPES,
  isHomesGenerativeActionType,
  isHomesGenerativeCardType,
  type HomesAlertConsentCardData,
  type HomesBudgetRentFeeCardData,
  type HomesGenerativeActionEnvelope,
  type HomesGenerativeActionType,
  type HomesGenerativeCard,
  type HomesGenerativeCardAction,
  type HomesGenerativeCardType,
  type HomesGenerativeScreen,
  type HomesHomeMenuCardData,
  type HomesInterestConfirmCardData,
  type HomesMatchExplanationCardData,
  type HomesMobileFeatureHandler,
  type HomesMobileRouteContext,
  type HomesMobileSession,
  type HomesSearchCriteriaCardData,
  type HomesSearchReviewConfirmCardData,
  type HomesSearchStatusControlsCardData,
} from "./types";
