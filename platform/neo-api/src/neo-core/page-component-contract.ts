import type { NeoWorkspacePermission } from "./membership";

export type NeoPageBindingKey = "formKey" | "recordKey" | "paymentRuleKey" | "workflowStageKey";

type PageComponentContract = {
  binding: NeoPageBindingKey | null;
  permissions: readonly NeoWorkspacePermission[];
};

export const NEO_PAGE_COMPONENT_CONTRACT = {
  text: { binding: null, permissions: ["programme.read"] },
  form: { binding: "formKey", permissions: ["programme.read"] },
  record_list: { binding: "recordKey", permissions: ["submission.read"] },
  status: { binding: "workflowStageKey", permissions: ["submission.read"] },
  payment: { binding: "paymentRuleKey", permissions: ["payment.read"] },
  upload: { binding: "formKey", permissions: ["document.read"] },
  chart: { binding: "recordKey", permissions: ["submission.read"] },
  calendar: { binding: null, permissions: ["programme.read"] },
  financial_summary: { binding: null, permissions: ["payment.read"] },
  approval_card: { binding: "workflowStageKey", permissions: ["submission.read", "submission.review", "submission.approve"] },
  customer_profile: { binding: "recordKey", permissions: ["customer.read", "submission.read"] },
  status_timeline: { binding: "recordKey", permissions: ["submission.read"] },
  kanban_board: { binding: "recordKey", permissions: ["submission.read"] },
  search_filter: { binding: "recordKey", permissions: ["submission.read"] },
  navigation: { binding: null, permissions: ["programme.read"] },
  registration: { binding: "formKey", permissions: ["programme.read"] },
  report: { binding: "recordKey", permissions: ["submission.read"] },
} as const satisfies Record<string, PageComponentContract>;

export type NeoPageComponentType = keyof typeof NEO_PAGE_COMPONENT_CONTRACT;
export const NEO_PAGE_COMPONENT_TYPES = Object.keys(NEO_PAGE_COMPONENT_CONTRACT) as NeoPageComponentType[];

export const NEO_PAGE_COLUMN_TYPES = new Set(["text", "number", "select", "boolean", "date", "identifier"]);
export const NEO_PAGE_COLUMN_COMPONENTS = new Set<NeoPageComponentType>([
  "record_list", "customer_profile", "kanban_board", "search_filter",
]);

export function capabilityKindForPageComponent(type: NeoPageComponentType): "web" | "payment" | "upload" {
  if (type === "payment" || type === "financial_summary") return "payment";
  if (type === "upload") return "upload";
  return "web";
}
