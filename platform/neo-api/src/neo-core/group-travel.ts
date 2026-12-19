import type { NeoApplicationDefinition } from "./application-definition";
import type { NeoWorkspacePermission } from "./membership";

export const NEO_GROUP_TRAVEL_REVIEWER_ROLE = {
  key: "travel_reviewer",
  name: "Travel reviewer",
  permissions: [
    "programme.read", "submission.read", "submission.review", "submission.approve", "document.read", "document.review", "payment.read",
  ],
} satisfies { key: string; name: string; permissions: NeoWorkspacePermission[] };

export const NEO_GROUP_TRAVEL_EXAMPLE: NeoApplicationDefinition = {
  contractVersion: 1,
  identity: { name: "Group Travel", type: "group_travel", slug: "group-travel" },
  records: [
    {
      key: "trip", label: "Trip", fields: [
        { key: "trip_name", label: "Trip name", type: "text", required: true, maxLength: 120 },
      ],
    },
    {
      key: "traveller", label: "Traveller", fields: [
        { key: "traveller_name", label: "Traveller name", type: "text", required: true, maxLength: 120 },
      ],
    },
    {
      key: "booking", label: "Booking", fields: [
        { key: "booking_reference", label: "Booking reference", type: "text", required: true, maxLength: 40 },
        { key: "trip", label: "Trip", type: "reference", referenceRecord: "trip", required: true },
        { key: "traveller", label: "Traveller", type: "reference", referenceRecord: "traveller", required: true },
      ],
    },
    {
      key: "booking_application", label: "Booking application", fields: [
        { key: "travel_document", label: "Travel document", type: "file_upload", required: true, allowedMimeTypes: ["application/pdf"] },
      ],
    },
    {
      key: "itinerary_stop", label: "Itinerary stop", fields: [
        { key: "trip", label: "Trip", type: "reference", referenceRecord: "trip", required: true },
        { key: "stop_name", label: "Stop", type: "text", required: true, maxLength: 120 },
        { key: "visit_date", label: "Date", type: "date", required: true },
      ],
    },
    {
      key: "accommodation", label: "Accommodation", fields: [
        { key: "booking", label: "Booking", type: "reference", referenceRecord: "booking", required: true },
        { key: "room_preference", label: "Room preference", type: "text", required: true, maxLength: 120 },
        { key: "room_assignment", label: "Room assignment", type: "text", required: false, maxLength: 120 },
      ],
    },
  ],
  forms: [
    { key: "travel_booking", title: "Travel booking", recordKey: "booking_application",
      sections: [{ key: "booking_details", title: "Booking details", fields: ["travel_document"] }] },
  ],
  roles: [NEO_GROUP_TRAVEL_REVIEWER_ROLE],
  workflow: {
    initialStage: "draft",
    stages: [
      { key: "draft", label: "Draft", kind: "draft", transitions: [{ key: "submit", to: "submitted", permission: "programme.read" }] },
      { key: "submitted", label: "Submitted", kind: "submitted", transitions: [
        { key: "approve", to: "approved", permission: "submission.approve", requiresApproval: true },
        { key: "reject", to: "rejected", permission: "submission.review" },
      ] },
      { key: "approved", label: "Approved bookings", kind: "approved", transitions: [] },
      { key: "rejected", label: "Rejected", kind: "rejected", transitions: [] },
    ],
    approvals: [{ recordKey: "booking_application", steps: [
      { key: "booking_review", label: "Travel booking review", reviewers: [{ roleKey: "travel_reviewer" }], requiredApprovals: 1 },
    ] }],
  },
  capacity: { recordKey: "booking_application", linkedRecordKey: "booking", maxRecords: 24, participantLimits: [] },
  payments: {
    currency: "NGN",
    rules: [{
      key: "trip_fee", label: "Trip fee", schedule: "instalments", amountMinorUnits: 12_000_000,
      instalments: [
        { key: "deposit", label: "Deposit", amountMinorUnits: 4_000_000, dueOffsetDays: 0 },
        { key: "balance", label: "Balance", amountMinorUnits: 8_000_000, dueOffsetDays: 14 },
      ],
    }],
  },
  capabilities: [
    { key: "web_portal", kind: "web", required: true },
    { key: "payments", kind: "payment", required: true },
    { key: "uploads", kind: "upload", required: true },
    { key: "notifications", kind: "notification", required: true },
  ],
  pages: [
    { key: "booking", title: "Travel booking", description: "Staff link each application to an existing booking. This view shows the document form and trip fees.", components: [
      { key: "form", type: "registration", capability: "web_portal", binding: { formKey: "travel_booking" } },
      { key: "trip_fee", type: "payment", capability: "payments", binding: { paymentRuleKey: "trip_fee" } },
    ] },
    { key: "trip_overview", title: "Trip overview", components: [
      { key: "bookings", type: "record_list", title: "Bookings", binding: { recordKey: "booking" }, columns: ["booking_reference"] },
      { key: "itinerary", type: "record_list", title: "Itinerary", binding: { recordKey: "itinerary_stop" }, columns: ["stop_name", "visit_date"] },
      { key: "rooms", type: "record_list", title: "Accommodation", binding: { recordKey: "accommodation" }, columns: ["room_preference", "room_assignment"] },
      { key: "review", type: "approval_card", title: "Pending review", binding: { workflowStageKey: "submitted" } },
      { key: "status", type: "status", title: "Booking status", binding: { workflowStageKey: "approved" } },
      { key: "payment_totals", type: "financial_summary", title: "Trip payments" },
    ] },
  ],
  scheduledActions: [
    { key: "trip_instalment_reminder", trigger: { type: "before_due_date", paymentRuleKey: "trip_fee", offsetDays: 0 },
      action: { type: "notify", capability: "notifications" } },
  ],
};

export const NEO_GROUP_TRAVEL_DOCUMENT_RULES = [
  { recordKey: "booking_application", fieldKey: "travel_document", validityDays: 60, retentionDays: 90 },
];
