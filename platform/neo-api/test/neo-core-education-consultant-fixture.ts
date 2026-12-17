import type { NeoApplicationDefinition } from "../src/neo-core/application-definition";
import { NEO_TRAINING_ACADEMY_EXAMPLE } from "../src/neo-core/application-examples";

export const educationChecklist = [
  ["academic_transcript", "Academic transcript"],
  ["cv", "CV"],
  ["degree_certificate", "Degree certificate"],
  ["english_proficiency_letter", "English proficiency letter"],
  ["international_passport", "International passport"],
  ["recommendation_letters", "Recommendation letters"],
  ["statement_of_purpose", "Statement of purpose"],
] as const;

export const educationForm = {
  pageKey: "registration",
  formKey: "applicant_registration",
  sectionKey: "applicant_details",
  recordKey: "applicant",
} as const;

export const educationDocumentPolicy = educationChecklist.map(([fieldKey]) => ({
  recordKey: educationForm.recordKey, fieldKey, validityDays: 30, remindBeforeDays: 7, retentionDays: 60,
}));

export const educationReviewerPermissions = ["document.read", "document.review"] as const;

export const educationConsultantDefinition: NeoApplicationDefinition = {
  contractVersion: 1,
  identity: { name: "Education Applications", type: "document_collection", slug: "education-applications" },
  records: [{
    key: educationForm.recordKey, label: "Applicant",
    fields: [
      { key: "applicant_name", label: "Applicant name", type: "text", required: true },
      ...educationChecklist.map(([key, label]) => ({
        key, label, type: "file_upload" as const, required: true, allowedMimeTypes: ["application/pdf"],
      })),
    ],
  }],
  forms: [{
    key: educationForm.formKey, title: "Applicant registration", recordKey: educationForm.recordKey,
    sections: [{
      key: educationForm.sectionKey, fields: ["applicant_name", ...educationChecklist.map(([key]) => key)],
    }],
  }],
  roles: [
    NEO_TRAINING_ACADEMY_EXAMPLE.roles[0]!,
    { key: "reviewer", name: "Document reviewer", permissions: [...educationReviewerPermissions] },
  ],
  workflow: NEO_TRAINING_ACADEMY_EXAMPLE.workflow,
  capacity: { maxRecords: 500, recordKey: educationForm.recordKey, participantLimits: [] },
  // The definition contract requires a payment rule. This fixture exposes no payment component.
  payments: { currency: "NGN", rules: [{ key: "fixture_fee", label: "Fixture fee", schedule: "one_off", amountMinorUnits: 1 }] },
  capabilities: [
    { key: "web_portal", kind: "web", required: true },
    { key: "uploads", kind: "upload", required: true },
  ],
  pages: [{
    key: educationForm.pageKey, title: "Education applications",
    components: [
      { key: "application_form", type: "form", capability: "web_portal", binding: { formKey: educationForm.formKey } },
      { key: "documents", type: "upload", capability: "uploads", binding: { formKey: educationForm.formKey } },
    ],
  }],
  scheduledActions: [],
};
