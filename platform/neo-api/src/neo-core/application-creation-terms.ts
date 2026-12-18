import type { NeoApplicationDefinition } from "./application-definition";

type Term = "capacity" | "participants" | "requirements" | "fee" | "instalments" | "approval" | "deadline" | "refund" | "scheduled_actions";

const PARTICIPANT = "players?|participants?|members?|guests?|attendees?|travell?ers?";
const PREFIX_SCOPE = /(?:for|from)\s+(?:each|every|all)\s+([\p{L}][\p{L} -]*?),\s*/u;
const OBLIGATION = "must|should|shall|needs? to|(?:is|are) (?:(?:required|expected) )?to|has to|have to";
const UPPER_BOUND = "up to|at most|no more than|(?:a )?maximum of";

function clauses(text: string) {
  return text.split(/[.!?;](?=\s|$)/).map((clause) => clause.trim()).filter(Boolean);
}

function fieldName(value: string) {
  const name = value.replace(/^(?:a|an|the|their|your|his|her)\s+/, "").trim();
  if (/^phone(?: numbers?)?$/.test(name)) return "phone number";
  if (/^e-?mails?(?: addresses?)?$/.test(name)) return "email address";
  if (/^(?:full )?names?$/.test(name)) return "name";
  return name;
}

function matchesRequiredFields(text: string, definition: NeoApplicationDefinition, record: NeoApplicationDefinition["records"][number]) {
  const formKeys = new Set(definition.pages.flatMap(({ components }) => components.flatMap(({ binding }) =>
    binding?.formKey ? [binding.formKey] : [],
  )));
  const forms = definition.forms.filter((form) => form.recordKey === record.key && formKeys.has(form.key));
  const recordTerms = /^travell?er$/i.test(record.label) ? "travell?ers?" : units(record.label);
  const primary = new RegExp("^(?:" + recordTerms + "|applicants?|registrants?)$");
  const repeatLabels = forms.flatMap(({ sections }) => sections.flatMap((section) =>
    section.repeatable ? [section.key, ...(section.title ? [section.title] : [])] : [],
  ));
  const repeatTerms = ["participants?", ...repeatLabels.map((label) => units(label.replace(/s$/i, "")))].join("|");
  const repeat = new RegExp("^(?:" + repeatTerms + ")$");
  const subject = "(?:each |every |all |the )?(?<subject>" + recordTerms + "|" + PARTICIPANT + "|" + repeatTerms + "|applicants?|registrants?)";
  const quantified = "(?:each|every|all) (?<other>[\\p{L}][\\p{L} -]*?)";
  const supply = "gives?|provides?|enters?|submits?|supply|supplies|lists?|shares?|fill in";
  const form = "(?:the )?(?:(?:registration|application|sign-up) )?form";
  const declarative = new RegExp(
    "^(?:" + subject + " (?:(?:" + OBLIGATION + ") )?(?:" + supply + ")|"
      + form + " (?:(?:" + OBLIGATION + ") )?(?:includes?|requires?|needs?|collects?|asks? for)) (?<fields>.+)$",
  );
  const addressed = new RegExp("^(?:please )?ask (?:" + subject + "|" + quantified + ") (?:for|to (?:" + supply + ")) (?<fields>.+)$", "u");
  const collection = /^(?:(?:(?:please )?(?:collect|capture|gather|record|request|ask for|require)|we require)\s+|(?:required (?:form |registration )?fields?|mandatory fields?)\s*:\s*)(?<fields>.+)$/;
  const fieldMention = /\b(?:names?|phone(?: numbers?)?|e-?mails?(?: addresses?)?|fields?|addresses?|date of birth|passport(?: numbers?)?|contact (?:details|information))\b/;
  const passive = /^(?<fields>.+?)\s+(?:(?:is|are|will be|must be|shall be)\s+(?:required|mandatory|compulsory)|must be\s+(?:provided|entered|submitted|collected|captured))(?:\s+(?:on|in) the (?:registration |application )?form|\s+for registration|\s+(?:by|for)\s+(?<subject>(?:each|every|all|the)\s+.+))?$/;
  const subjectRequirement = new RegExp("^(?:" + subject + "|" + quantified + ") (?:" + OBLIGATION + ")\\b", "u");
  const formRequirement = new RegExp("^" + form + " (?:" + OBLIGATION + ")\\b");
  const directFields = /^(?:please )?(?:add|include|provide|enter|submit|we need)\s+(?<fields>.+)$/;
  const makeRequired = /^(?:please )?make\s+(?<fields>.+?)\s+(?:required|mandatory|compulsory)(?:\s+(?:for|by)\s+(?<subject>(?:each|every|all|the)\s+.+))?$/;
  const otherTerm = /\b(?:approval|payment|fees?|deposits?|instal{1,2}ments?)\b/;
  const formContext = /\s+(?:on|in|to) the (?:registration |application |sign-up )?form$|\s+for registration$/;
  const possessive = /^(?:each |every |all |the )?(?<subject>[\p{L}][\p{L} -]*?)(?:'s|s')\s+/u;
  const perPerson = /\s+(?:for|from|per)\s+(?:(?:each|every|all|the) )?(?<subject>[\p{L}][\p{L} -]*)$/u;

  const prefixScope = new RegExp("^" + PREFIX_SCOPE.source, "u");
  const quantifier = /^(?:each|every|all|the)\s+/;
  const roster = new RegExp("\\s(?:" + PARTICIPANT + ")\\s+(?:per|in each)\\s+" + units(record.label) + "$");

  // Only interpret field lists attached to a request. Mentions in descriptions do not define form fields.
  const requirements = text.split(/\r?\n/).flatMap((line) => clauses(line.replace(/\s+/g, " ")))
    .flatMap((clause) => clause.split(/(?:,\s*(?:and\s+)?|\s+and\s+)(?=(?:please\s+)?(?:collect|capture|gather|ask for|require)\s)/));
  return requirements.every((raw) => {
    const line = raw.replace(/^[-•]\s+/, "");
    const scope = prefixScope.exec(line);
    const clause = line.slice(scope?.[0].length ?? 0).replace(/^(?:for registration|on the registration form),\s*/, "");
    const directive = /^(?:please )?(?:ensure|make sure)(?: that)?\s+/.exec(clause);
    const request = clause.slice(directive?.[0].length ?? 0);
    if (/^(?:allow|require|include)\s/.test(clause) && roster.test(clause)) return true;
    const hasFieldContext = fieldMention.test(clause) || formContext.test(clause);
    const stated = declarative.exec(request) ?? addressed.exec(request) ?? collection.exec(request)
      ?? (hasFieldContext || !otherTerm.test(clause) ? passive.exec(clause) ?? makeRequired.exec(clause) : null)
      ?? (hasFieldContext ? directFields.exec(clause) : null);
    let fields = stated?.groups?.fields;
    if (!fields) {
      return !(subjectRequirement.test(clause) && (hasFieldContext || /\b(?:complete|fill|provide|supply|submit|enter)\b/.test(clause)))
        && !(hasFieldContext && /\b(?:required|mandatory|compulsory)\s+(?:if|unless|when)\b/.test(clause))
        && !formRequirement.test(clause) && !(directive && hasFieldContext);
    }

    fields = fields.replace(formContext, "");
    const prefix = possessive.exec(fields);
    const suffix = perPerson.exec(fields);
    const subjects = [stated?.groups?.subject ?? stated?.groups?.other, prefix?.groups?.subject, suffix?.groups?.subject, scope?.[1]]
      .flatMap((value) => value === undefined ? [] : [value.replace(quantifier, "")]);
    const repeating = subjects.some((value) => !primary.test(value));
    if (repeating && subjects.some((value) => primary.test(value) || !repeat.test(value))) return false;

    const names = fields.slice(prefix?.[0].length ?? 0, suffix?.index).split(/\s*,\s*(?:and\s+)?|\s+and\s+/);
    const labelPrefix = new RegExp("^(?:" + (repeating ? repeatTerms : recordTerms) + ")\\s+");
    const fieldsByForm = forms.map(({ sections }) => new Set(sections
      .filter(({ repeatable }) => Boolean(repeatable) === repeating)
      .flatMap(({ fields }) => fields)));
    return fieldsByForm.length > 0 && names.every((entry) => {
      const name = fieldName(entry);
      if (!/^[\p{L}\p{N}]+(?:[ -][\p{L}\p{N}]+)*$/u.test(name)
        || /\b(?:optional|optionally|if|unless|when|or|only|must|per|each|from|not)\b/.test(name)) return false;
      const type = name === "phone number" ? "phone" : name === "email address" ? "email" : name === "name" ? "text" : undefined;
      const upload = /\b(?:scan|attachment|upload)s?$/.test(name);
      const matches = record.fields.filter((field) => {
        const label = field.label.toLowerCase();
        return (!upload || field.type === "file_upload") && fieldsByForm.some((keys) => keys.has(field.key))
          && (fieldName(label) === name || fieldName(label.replace(labelPrefix, "")) === name) && (!type || field.type === type);
      });
      const field = matches[0];
      return matches.length === 1 && field?.required && !field.visibleWhen && field.type !== "identifier"
        && !field.calculateSumOf && fieldsByForm.every((keys) => keys.has(field.key));
    });
  });
}

function literal(value: string) {
  return value.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function units(label: string) {
  return `${literal(label)}(?:s|es)?`;
}

function moneyMinor(value: string) {
  const [whole, fractional = ""] = value.split(".");
  return Number(whole) * 100 + Number(fractional.padEnd(2, "0"));
}

export function missingApplicationTerms(
  description: string, definition: NeoApplicationDefinition, roles: ReadonlyArray<{ key: string; name: string }>,
): Term[] {
  const normalized = description.toLowerCase().replace(/’/g, "'").replace(/(?<=\d),(?=\d{3}\b)/g, "");
  const text = normalized.replace(/\s+/g, " ").trim();
  const { capacity, payments, workflow, forms, records, scheduledActions } = definition;
  const record = records.find(({ key }) => key === capacity.recordKey)!;
  const missing = new Set<Term>();
  const recordUnits = units(record.label);
  const registrationUnits = `(?:${recordUnits}|registrations?)`;
  const registrationCount = new RegExp(
    `\\b(?:(?:for|accept)\\s+(?:(?:${UPPER_BOUND})\\s+)?|(?:capacity|limit)(?: of| is|:)?\\s+)(\\d+)\\s+${registrationUnits}\\b`, "g",
  );
  const counts = [...text.matchAll(registrationCount)];
  if (counts.length !== 1 || Number(counts[0]?.[1]) !== capacity.maxRecords
    || new RegExp(`\\b(?:at least|no fewer than|minimum(?: of)?|exactly)\\s+\\d+\\s+${registrationUnits}\\b|\\b\\d+\\s+${registrationUnits}\\s+(?:at least|minimum|exactly)\\b`).test(text)
    || /\b(?:not for|do not accept|do not charge|must not charge)\b/.test(text)) missing.add("capacity");

  // The original compact football request lists team count, roster size and team fee in that order.
  const compact = /\bfootball competition\b[^.!?]*\bfor \d+(?: or \d+)? teams,\s*(\d+) players,\s*(?:₦|ngn\s*)\d+(?:\.\d{1,2})?(?=\s*,)/.exec(text);
  // Start a new requirement at an explicit obligation, even after introductory text.
  const subject = `(?:each |every |all |the )?(?:${recordUnits}|${PARTICIPANT}|applicants?|registrants?|(?:(?:registration|application|sign-up) )?form)`;
  // Keep "for each guest," attached to the requirement it qualifies.
  const obligationStart = new RegExp(
    `(?:^|,\\s*|\\s+)(?:and\\s+)?((?:${PREFIX_SCOPE.source})?${subject} (?:${OBLIGATION})\\b)`, "gu",
  );
  const separated = normalized.replace(/[^\S\r\n]+/g, " ").replace(obligationStart, "; $1");
  const rosterText = separated.replace(/\s+/g, " ");
  const participantClauses = clauses((compact ? rosterText.replace(compact[0], "") : rosterText).replace(registrationCount, "")).filter((clause) =>
    new RegExp(`\\b(?:${PARTICIPANT})\\s+(?:per|in each)\\b|\\b(?:each|per)\\s+${recordUnits}\\b.*\\b(?:${PARTICIPANT})\\b|\\b\\d+\\s+(?:${PARTICIPANT})\\b`).test(clause),
  );
  const participantTail = `\\s+(?:${PARTICIPANT})\\s+(?:per|in each)\\s+${recordUnits}$`;
  const parseParticipants = new RegExp(
    `^(?:(?:allow|require|include)\\s+)?(?:(?<upper>${UPPER_BOUND})\\s+(?<maximum>\\d+)|(?:exactly\\s+)?(?<exact>\\d+)|(?<min>\\d+)\\s*(?:to|[-–])\\s*(?<max>\\d+)|between\\s+(?<from>\\d+)\\s+and\\s+(?<to>\\d+))${participantTail}`,
  );
  const bound = participantClauses.length === 1 && !compact ? parseParticipants.exec(participantClauses[0]!)?.groups : undefined;
  const requestedParticipants = compact && !participantClauses.length ? [Number(compact[1]), Number(compact[1])]
    : bound?.upper ? [0, Number(bound.maximum)]
    : bound?.exact ? [Number(bound.exact), Number(bound.exact)]
    : bound ? [Number(bound.min ?? bound.from), Number(bound.max ?? bound.to)] : undefined;
  const repeats = forms.flatMap(({ recordKey, sections }) => sections.flatMap(({ repeatable }) =>
    repeatable ? [{ ...repeatable, recordKey }] : [],
  ));
  const limits = capacity.participantLimits;
  if (requestedParticipants) {
    const [min, max] = requestedParticipants;
    if (repeats.length !== 1 || limits.length !== 1
      || repeats[0]?.recordKey !== capacity.recordKey || limits[0]?.recordKey !== capacity.recordKey
      || repeats[0]?.min !== min || repeats[0]?.max !== max || limits[0]?.minPerRecord !== min || limits[0]?.maxPerRecord !== max) {
      missing.add("participants");
    }
  } else if (repeats.length || limits.length || participantClauses.length) {
    missing.add("participants");
  }
  if (!matchesRequiredFields(separated, definition, record)) missing.add("requirements");

  const currency = payments.currency === "NGN" ? "(?:₦|\\bngn\\b|\\bnaira\\b)" : `\\b${literal(payments.currency)}\\b`;
  const number = "(\\d+(?:\\.\\d{1,2})?)(?!\\d|\\.\\d)";
  const amount = `(?:${currency}\\s*${number}|(?<![\\d.])${number}\\s*${currency})`;
  const fee = [...text.matchAll(new RegExp(
    `(?:\\b(?:charge|fee(?: is| of|:)?|total(?: fee)?)\\s+${amount}\\s+(?:per|for each)\\s+(?:${recordUnits}|registration)\\b)`, "g",
  ))];
  const compactFee = compact && new RegExp(`teams,\\s*\\d+ players,\\s*${amount}(?=\\s*,)`).exec(compact[0] + ",");
  const requestedFee = fee.length === 1 ? fee[0] : fee.length === 0 ? compactFee : undefined;
  const amounts = [...text.matchAll(new RegExp(amount, "g"))];
  const backedFee = requestedFee && moneyMinor(requestedFee[1] ?? requestedFee[2]!);
  const rule = payments.rules[0];
  const hasInstalments = /\binstal{1,2}ments?\b/.test(text);
  if (!rule || payments.rules.length !== 1 || backedFee !== rule.amountMinorUnits
    || amounts.length !== (hasInstalments ? 2 : 1)
    || (capacity.maxAmountMinorUnits !== undefined && capacity.maxAmountMinorUnits !== capacity.maxRecords * backedFee)) {
    missing.add("fee");
  }
  if (hasInstalments || rule?.schedule === "instalments") {
    const instalments = new RegExp(`${amount}\\s+instal{1,2}ments?\\s+due on days?\\s+(\\d+(?:(?:,\\s*|\\s+and\\s+)\\d+)*)\\b`).exec(text);
    const dueDays = instalments?.[3]?.match(/\d+/g)?.map(Number);
    const expectedAmount = instalments && moneyMinor(instalments[1] ?? instalments[2]!);
    const items = rule?.instalments;
    if (!dueDays || !items || items.length !== dueDays.length || !hasInstalments
      || items.some((item, index) => item.amountMinorUnits !== expectedAmount || item.dueOffsetDays !== dueDays[index])) {
      missing.add("instalments");
    }
  }

  const noApproval = /\b(?:no approval(?: required)?|approval (?:is )?not required|without approval)\b/.test(text);
  const positiveApproval = text.replace(/\b(?:no approval(?: required)?|approval (?:is )?not required|without approval)\b/g, "");
  const negativeApprover = /\b(?:no .+ approval|(?:not|without) .+ approval|must not approve)\b/.test(positiveApproval);
  const approvalMention = /\b(?:approval|approve[sd]?|review(?:s)?)\b/.test(positiveApproval);
  const requestedRoles = roles.filter(({ key, name }) => [key, name].some((alias) => new RegExp(
    `\\b(?:${literal(alias)}\\s+approval|approval\\s+(?:by|from)\\s+(?:the\\s+)?${literal(alias)}|(?:the\\s+)?${literal(alias)}\\s+(?:must approve|approves))\\b`,
  ).test(positiveApproval)));
  const requestedRole = requestedRoles.length === 1 ? requestedRoles[0]
    : requestedRoles.length === 0 && compact && /\borgani[sz]er approval\b/.test(positiveApproval)
      ? roles.find(({ key }) => key === "owner") : undefined;
  const steps = workflow.approvals?.flatMap(({ steps }) => steps) ?? [];
  const approval = steps[0];
  const oneExactApproval = steps.length === 1 && approval?.requiredApprovals === 1 && approval.reviewers.length === 1
    && approval.reviewers[0]?.roleKey === requestedRole?.key && Boolean(requestedRole)
    && !approval.when && !approval.deadline && !approval.allowDelegation && !approval.requireStepUp;
  const usesApproval = workflow.stages.some(({ transitions }) => transitions.some(({ requiresApproval }) => requiresApproval));
  if (noApproval ? approvalMention || steps.length > 0 || usesApproval : negativeApprover || !oneExactApproval
    || /\b(?:approval|approve|approves)\b[^,.!?]*\b(?:or|and|if|unless)\b/.test(positiveApproval)) missing.add("approval");

  const closeAt = capacity.registrationClosesAt?.toLowerCase();
  const dates = [...text.matchAll(/\b(?:registration closes(?: at| on)?|registration deadline(?: is|:| at)?)\s+(\d{4}-\d{2}-\d{2}t\d{2}:\d{2}:\d{2}(?:\.\d{3})?z)\b/g)];
  if (dates.length > 1 || (dates[0]?.[1]?.replace(".000z", "z") !== closeAt?.replace(".000z", "z"))
    || (!closeAt && /\b(?:registration closes|registration deadline)\b/.test(text))) missing.add("deadline");

  const noRefund = /\b(?:non[- ]refundable|no refunds?)\b/.test(text);
  const refundable = /\b(?:refundable|refunds?)\b/.test(text.replace(/\b(?:non[- ]refundable|no refunds?)\b/g, ""));
  if ((noRefund && refundable) || Boolean(rule?.refundable) !== refundable
    || (refundable && !/\b(?:fee (?:is )?(?:fully )?refundable|full refunds? (?:allowed|available))\b/.test(text))) missing.add("refund");

  const closeOnCapacity = /(?:^|[.!?] )close registration when (?:capacity is reached|full)(?:[.!?]|$)/.test(text);
  if (scheduledActions.length !== Number(closeOnCapacity)
    || scheduledActions.some(({ action, trigger }) => action.type !== "close_registration" || trigger.type !== "on_capacity_reached")
    || (!closeOnCapacity && /\bclose registration when\b/.test(text) && !/\bdo not close registration when\b/.test(text))
    || /\b(?:remind(?:er|ers)?|notify|notification|scheduled|expire drafts)\b/.test(text)) missing.add("scheduled_actions");
  return [...missing];
}
