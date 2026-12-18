import type { NeoApplicationDefinition } from "./application-definition";
import { NEO_TRAINING_ACADEMY_EXAMPLE } from "./application-examples";
import type { NeoDocumentRule } from "./document-policy";

export function trainingAcademyTemplateDefinition(): { definition: NeoApplicationDefinition; documentRules: NeoDocumentRule[] } {
  const definition = structuredClone(NEO_TRAINING_ACADEMY_EXAMPLE);
  const record = definition.records[0]!;
  const form = definition.forms[0]!;
  const documentFields = ["school_letter", "photograph"];
  record.fields.push(
    { key: "school_letter", label: "Qualification evidence", type: "file_upload", required: true, allowedMimeTypes: ["application/pdf"] },
    { key: "photograph", label: "Photograph", type: "file_upload", required: true, allowedMimeTypes: ["image/png"] },
    { key: "qualification", label: "Highest qualification", type: "text", required: true },
    { key: "learning_schedule", label: "Preferred schedule", type: "select", required: true,
      options: [{ value: "weekday", label: "Weekdays" }, { value: "weekend", label: "Weekends" }] },
  );
  form.sections[0]!.fields.push(...documentFields, "qualification", "learning_schedule");
  definition.workflow.approvals = [{
    recordKey: record.key, requiredReviewedDocumentFields: documentFields, requiresVerifiedPayment: true,
    steps: [{ key: "admissions_review", label: "Admissions review", reviewers: [{ roleKey: "owner" }], requiredApprovals: 1 }],
  }];
  return { definition, documentRules: documentFields.map((fieldKey) =>
    ({ recordKey: record.key, fieldKey, validityDays: 90, retentionDays: 120 })) };
}
