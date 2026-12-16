import {
  NeoApplicationDefinitionError,
  type NeoApplicationDefinition,
  type NeoScheduledActionDefinition,
} from "./application-definition";

const ACTIONS_BY_TRIGGER: Record<NeoScheduledActionDefinition["trigger"]["type"], readonly NeoScheduledActionDefinition["action"]["type"][]> = {
  after_submission: ["notify"],
  on_stage: ["notify"],
  on_payment_verified: ["notify"],
  before_due_date: ["notify", "request_payment"],
  before_deadline: ["close_registration"],
  on_capacity_reached: ["close_registration"],
};
const SUBMISSION_STAGES = new Set(["submitted", "under_review", "changes_requested", "approved", "rejected"]);

export function scheduledActionProblem(definition: NeoApplicationDefinition, rule: NeoScheduledActionDefinition): string | undefined {
  const { action, trigger, guard } = rule;
  if (!ACTIONS_BY_TRIGGER[trigger.type].includes(action.type)) {
    return "The selected action is unavailable for this trigger.";
  }
  const offset = trigger.offsetDays ?? 0;
  if (offset < 0 || (["before_deadline", "on_capacity_reached", "on_payment_verified"].includes(trigger.type) && offset !== 0)) {
    return "The trigger does not support this day offset.";
  }

  if (action.type === "close_registration") {
    if (action.capability || guard) return "Closing registration cannot invoke a capability or depend on a document answer.";
  } else if (!definition.capabilities.some(({ key, kind }) => key === action.capability && kind === "notification")) {
    return "Reminders require a declared notification capability.";
  }

  if (trigger.type === "on_stage") {
    const stage = definition.workflow.stages.find(({ key }) => key === trigger.stageKey);
    if (!stage || !SUBMISSION_STAGES.has(stage.kind)) return "The trigger requires a supported submission stage.";
  }
  if (trigger.type === "before_due_date") {
    const payment = definition.payments.rules.find(({ key }) => key === trigger.paymentRuleKey);
    if (definition.payments.rules.length !== 1 || payment?.schedule !== "instalments"
      || !payment.instalments?.every(({ dueOffsetDays }) => dueOffsetDays !== undefined)) {
      return "Instalment reminders require one published payment rule with a due offset for every instalment.";
    }
    if (payment.instalments.some((item, index, all) => index > 0 && item.dueOffsetDays! < all[index - 1]!.dueOffsetDays!)) {
      return "Instalment due offsets must follow the payment schedule order.";
    }
  }
  if (guard) {
    const record = definition.records.find(({ key }) => key === definition.capacity.recordKey);
    if (!record?.fields.some(({ key, type }) => key === guard.fieldKey && type === "file_upload")) {
      return "A missing document guard requires a document question on the application record.";
    }
  }
}

export function assertSupportedScheduledActions(definition: NeoApplicationDefinition): void {
  for (const [index, rule] of definition.scheduledActions.entries()) {
    const reason = scheduledActionProblem(definition, rule);
    if (reason) throw new NeoApplicationDefinitionError("invalid_value", `$.scheduledActions[${index}]`, reason);
  }
}
