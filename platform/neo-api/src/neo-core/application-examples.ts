import type { NeoApplicationDefinition } from "./application-definition";

export const NEO_FOOTBALL_COMPETITION_EXAMPLE: NeoApplicationDefinition = {
  contractVersion: 1,
  identity: { name: "Football Competition", type: "programme", slug: "football-competition", description: "32-team football competition registration" },
  records: [
    {
      key: "team",
      label: "Team",
      fields: [
        { key: "team_name", label: "Team name", type: "text", required: true, minLength: 2, maxLength: 120 },
        { key: "manager_phone", label: "Manager phone", type: "phone", required: true },
        { key: "player_name", label: "Player name", type: "text", required: true, minLength: 2, maxLength: 120 },
        { key: "player_age", label: "Player age", type: "number", required: true, min: 10, max: 80 },
        { key: "player_identifier", label: "Player ID", type: "identifier", required: true, identifierPrefix: "NEO-FB-", identifierPadding: 5 },
      ],
    },
  ],
  forms: [
    {
      key: "team_registration",
      title: "Team registration",
      recordKey: "team",
      sections: [
        { key: "team_details", title: "Team details", fields: ["team_name", "manager_phone"] },
        { key: "players", title: "Players", repeatable: { min: 18, max: 18 }, fields: ["player_name", "player_age", "player_identifier"] },
      ],
    },
  ],
  roles: [
    { key: "organiser", name: "Organiser", permissions: ["workspace.read", "programme.read", "programme.manage", "submission.review"] },
    { key: "reviewer", name: "Reviewer", permissions: ["workspace.read", "submission.read", "submission.review", "submission.approve"] },
    { key: "finance", name: "Finance", permissions: ["workspace.read", "payment.read", "payment.manage", "payment.refund_approve"] },
  ],
  workflow: {
    initialStage: "draft",
    stages: [
      { key: "draft", label: "Draft", kind: "draft", transitions: [{ key: "submit", to: "submitted", permission: "programme.read" }] },
      { key: "submitted", label: "Submitted", kind: "submitted", transitions: [
        { key: "start_review", to: "under_review", permission: "submission.review" },
        { key: "withdraw", to: "withdrawn", permission: "programme.read" },
      ] },
      { key: "under_review", label: "Under review", kind: "under_review", transitions: [
        { key: "approve", to: "approved", requiresApproval: true, permission: "submission.approve" },
        { key: "reject", to: "rejected", permission: "submission.review" },
        { key: "request_changes", to: "changes_requested", permission: "submission.review" },
        { key: "withdraw", to: "withdrawn", permission: "programme.read" },
      ] },
      { key: "changes_requested", label: "Changes requested", kind: "changes_requested", transitions: [{ key: "resubmit", to: "submitted", permission: "programme.read" }] },
      { key: "approved", label: "Approved", kind: "approved", transitions: [] },
      { key: "rejected", label: "Rejected", kind: "rejected", transitions: [] },
      { key: "withdrawn", label: "Withdrawn", kind: "withdrawn", transitions: [] },
    ],
  },
  capacity: {
    maxRecords: 32,
    recordKey: "team",
    maxAmountMinorUnits: 320000000,
    participantLimits: [{ key: "players_per_team", recordKey: "team", minPerRecord: 18, maxPerRecord: 18 }],
  },
  payments: {
    currency: "NGN",
    rules: [{ key: "team_fee", label: "Team registration fee", schedule: "one_off", amountMinorUnits: 10000000 }],
  },
  capabilities: [
    { key: "whatsapp_channel", kind: "whatsapp", required: true },
    { key: "web_portal", kind: "web", required: true },
    { key: "payments", kind: "payment", required: true },
    { key: "uploads", kind: "upload", required: false },
    { key: "notifications", kind: "notification", required: true },
  ],
  pages: [
    {
      key: "registration",
      title: "Team registration",
      components: [
        { key: "intro", type: "text", title: "Football competition registration" },
        { key: "team_form", type: "form", title: "Team form", capability: "web_portal", binding: { formKey: "team_registration" } },
        { key: "team_payment", type: "payment", title: "Team fee", capability: "payments", binding: { paymentRuleKey: "team_fee" } },
        { key: "team_upload", type: "upload", title: "Team documents", capability: "uploads", binding: { formKey: "team_registration" } },
      ],
    },
    {
      key: "status",
      title: "Registration status",
      components: [{ key: "status_panel", type: "status", title: "Status", capability: "web_portal", binding: { workflowStageKey: "submitted" } }],
    },
  ],
  scheduledActions: [
    { key: "submission_notice", trigger: { type: "on_stage", stageKey: "submitted" }, action: { type: "notify", capability: "notifications" } },
    { key: "close_at_deadline", trigger: { type: "before_deadline", offsetDays: 0 }, action: { type: "close_registration" } },
  ],
};

export const NEO_TRAINING_ACADEMY_EXAMPLE: NeoApplicationDefinition = {
  contractVersion: 1,
  identity: { name: "Training Academy", type: "academy", slug: "training-academy", description: "Student enrolment with three instalments" },
  records: [
    {
      key: "student",
      label: "Student",
      nameFieldKey: "student_name",
      fields: [
        { key: "student_name", label: "Student name", type: "text", required: true, minLength: 2, maxLength: 120 },
        { key: "guardian_phone", label: "Guardian phone", type: "phone", required: true },
        { key: "student_identifier", label: "Student ID", type: "identifier", required: true, identifierPrefix: "NEO-ACAD-", identifierPadding: 6 },
        { key: "programme", label: "Programme", type: "select", required: true, options: [
          { value: "junior", label: "Junior programme" },
          { value: "senior", label: "Senior programme" },
        ] },
      ],
    },
  ],
  forms: [
    {
      key: "student_registration",
      title: "Student registration",
      recordKey: "student",
      sections: [{ key: "student_details", title: "Student details", fields: ["student_name", "guardian_phone", "student_identifier", "programme"] }],
    },
  ],
  roles: [
    { key: "owner", name: "Academy owner", permissions: ["workspace.read", "programme.read", "programme.manage", "submission.review", "submission.approve"] },
    { key: "finance", name: "Finance", permissions: ["workspace.read", "payment.read", "payment.manage", "payment.refund_approve"] },
  ],
  workflow: {
    initialStage: "draft",
    stages: [
      { key: "draft", label: "Draft", kind: "draft", transitions: [{ key: "submit", to: "submitted", permission: "programme.read" }] },
      { key: "submitted", label: "Submitted", kind: "submitted", transitions: [{ key: "review", to: "under_review", permission: "submission.review" }] },
      { key: "under_review", label: "Under review", kind: "under_review", transitions: [
        { key: "approve", to: "approved", requiresApproval: true, permission: "submission.approve" },
        { key: "reject", to: "rejected", permission: "submission.review" },
      ] },
      { key: "approved", label: "Approved", kind: "approved", transitions: [] },
      { key: "rejected", label: "Rejected", kind: "rejected", transitions: [] },
    ],
  },
  capacity: {
    maxRecords: 200,
    recordKey: "student",
    maxAmountMinorUnits: 3000000000,
    participantLimits: [],
  },
  payments: {
    currency: "NGN",
    rules: [{
      key: "tuition",
      label: "Tuition",
      schedule: "instalments",
      amountMinorUnits: 15000000,
      instalments: [
        { key: "first", label: "First instalment", amountMinorUnits: 5000000, dueOffsetDays: 0 },
        { key: "second", label: "Second instalment", amountMinorUnits: 5000000, dueOffsetDays: 30 },
        { key: "third", label: "Third instalment", amountMinorUnits: 5000000, dueOffsetDays: 60 },
      ],
    }],
  },
  capabilities: [
    { key: "whatsapp_channel", kind: "whatsapp", required: true },
    { key: "web_portal", kind: "web", required: true },
    { key: "payments", kind: "payment", required: true },
    { key: "notifications", kind: "notification", required: true },
  ],
  pages: [
    {
      key: "enrolment",
      title: "Student enrolment",
      components: [
        { key: "student_form", type: "form", capability: "web_portal", binding: { formKey: "student_registration" } },
        { key: "tuition_payment", type: "payment", capability: "payments", binding: { paymentRuleKey: "tuition" } },
      ],
    },
  ],
  scheduledActions: [
    { key: "instalment_reminder", trigger: { type: "before_due_date", paymentRuleKey: "tuition", offsetDays: 3 }, action: { type: "notify", capability: "notifications" } },
  ],
};
