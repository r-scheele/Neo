import type { ConversationPlan, OpenItem } from "../../../platform/neo-api/src/shared/commerce-conversation-contracts";
import { areaNamed, extractHomesFollowUpDemandCriteria, isHomesDemandIntent, isHomesSupplyIntent, readHomesDetails, readHomesSearchEdit } from "../../../platform/neo-api/src/homes/homes-language";

type Reading = Pick<ConversationPlan, "purpose" | "openItem" | "extractedEntities">;
const news = /\b(?:any (?:news|updates?)|anything new|updates?\b.*\bapartment|check (?:it |this )?again|(?:did|have) you f(?:i|ou)nd)\b/i;
const alerts = /\b(?:watch out|notify me|let me know|message me|alert me|alerts? for (?:this|it))\b/i;
const aside = /\b(?:come back to|later|not now|leave it)\b/i;
const unsaved = /\b(?:(?:do\s+not|don['’]?t|never)\b(?:\s+\w+){0,5}\s+(?:sav(?:e|ed|ing)|keep)\b|without\s+(?:saving|keeping))/i;
const ends = /\b(?:(?:found|got) (?:a|one|another)\b|no longer (?:need|want))/i;
const amountTo = /^(?:actually,? )?(?:make it|(?:change|raise|lower|set) (?:my |the )?(?:apartment |flat )?(?:rent|budget|limit)(?: limit| budget)? to)\s+(.+?)[.!]*$/i;

/**
 * What a model would say about a message on homes, for local runs and tests that have none. It reads plain sentences only.
 * Live planners never use it: there, words are understood by the model, and code only checks what it says.
 */
export function offlineHomeReading(body: string, openItems: readonly OpenItem[] = []): Reading | undefined {
  const text = body.trim(), now = new Date().toISOString(), open = openItems.length > 0, named = /\b(?:apartment|flat|home|house|rental|property|duplex|bungalow|bed(?:room)?s?)\b/i.test(text);
  if (!text || isHomesSupplyIntent(text)) return;
  const item = openItems.length === 1 ? { openItem: openItems[0]!.id } : {};
  if (open && /\bstop looking\b/i.test(text)) return { purpose: "stop_home", ...item };
  const edit = open ? readHomesSearchEdit(text, now, {}) : undefined, amount = open ? amountTo.exec(text)?.[1] : undefined;
  const list = readHomesDetails(amount ? amount + " yearly" : text, now);
  const asked = edit && "criteria" in edit ? edit.criteria : isHomesDemandIntent(text) ? extractHomesFollowUpDemandCriteria(text, now).criteria : undefined;
  const found = asked ? { ...asked, areaLabel: asked.areaLabel && areaNamed(asked.areaLabel).place, rent: asked.maxRentMinorUnits ?? asked.unresolvedBudgetMinorUnits }
    : list && !list.several ? { ...list, areaLabel: list.areaLabel ?? list.areaToConfirm, rent: list.maxRentMinorUnits } : undefined;
  const wishes = found?.preferences || (extractHomesFollowUpDemandCriteria(text, now).criteria.hardRequirements ? "a must-have" : undefined);
  const details = found && { extractedEntities: { ...(found.areaLabel ? { location: found.areaLabel } : {}), ...(found.apartmentType ? { size: found.apartmentType } : {}),
    ...(found.rent ? { maximumPriceNaira: found.rent / 100 } : {}), ...(wishes ? { otherWishes: wishes } : {}), ...(unsaved.test(text) ? { saveHome: "no" as const } : {}) } };
  if (details && Object.keys(details.extractedEntities).length) {
    if (!edit && isHomesDemandIntent(text)) return { purpose: "start_home", ...details };
    return open ? { purpose: "change_home", ...details, ...item } : found!.apartmentType ? { purpose: "start_home", ...details } : undefined;
  }
  if (!open) return;
  if (unsaved.test(text)) return { purpose: "change_home", extractedEntities: { saveHome: "no" } };
  if (ends.test(text)) return { purpose: "stop_home", ...item };
  if (named && aside.test(text)) return { purpose: "leave_home" };
  if (news.test(text)) return { purpose: "resume_home" };
  return alerts.test(text) ? { purpose: "request_home_alert" } : undefined;
}
