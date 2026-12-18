import { compileNeoApplicationDraft, type NeoApplicationDefinition } from "./application-definition";
import { compileNeoDocumentPolicy, type NeoDocumentRule } from "./document-policy";
import { educationConsultantDefinition, educationDocumentPolicy } from "./education-consultant";
import { ABUJA_FOOTBALL_DOCUMENT_RULES, abujaFootballCompetitionDefinition } from "./football-competition";
import { NEO_GROUP_TRAVEL_DOCUMENT_RULES, NEO_GROUP_TRAVEL_EXAMPLE, NEO_GROUP_TRAVEL_REVIEWER_ROLE } from "./group-travel";
import type { NeoWorkspacePermission } from "./membership";
import { assertSupportedScheduledActions } from "./scheduled-action-rules";
import { trainingAcademyTemplateDefinition } from "./training-academy";

export const INDUSTRY_TEMPLATE_CONTRACT_VERSION = 1;
export const INDUSTRY_EXTENSION_CONTRACT_VERSION = 1;

type StarterRole = { key: string; name: string; permissions: readonly NeoWorkspacePermission[] };

export type NeoIndustryExtension = {
  contractVersion: typeof INDUSTRY_EXTENSION_CONTRACT_VERSION;
  roles?: readonly StarterRole[];
  documentRules?: readonly NeoDocumentRule[];
};

type Listing = { id: string; name: string; description: string };
type Template = Listing & {
  version: number;
  onboarding: readonly string[];
  definition: NeoApplicationDefinition;
  extension?: NeoIndustryExtension;
};

const football = abujaFootballCompetitionDefinition();
football.identity.description = "Abuja team registration. Register 18 players and provide an eligibility letter for organiser review.";
football.forms[0]!.description = football.identity.description;
const academy = trainingAcademyTemplateDefinition();
const validated: readonly Template[] = [
  {
    id: "football-competition", version: 1, name: football.identity.name,
    description: "Team registration, squad eligibility and organiser review.",
    onboarding: ["Set the registration deadline and assign an organiser with programme scope.", "Review the team fee and open team registration."],
    definition: football,
    extension: {
      contractVersion: INDUSTRY_EXTENSION_CONTRACT_VERSION,
      roles: football.roles.filter(({ key }) => key === "organiser").map(({ key, name, permissions }) =>
        ({ key, name, permissions: permissions as NeoWorkspacePermission[] })),
      documentRules: ABUJA_FOOTBALL_DOCUMENT_RULES,
    },
  },
  {
    id: "training-academy", version: 1, name: academy.definition.identity.name,
    description: "Student enrolment, admissions review and tuition instalments.",
    onboarding: ["Review tuition, intake capacity and the admissions checklist.", "Open student enrolment when the intake is ready."],
    definition: academy.definition,
    extension: { contractVersion: INDUSTRY_EXTENSION_CONTRACT_VERSION, documentRules: academy.documentRules },
  },
  {
    id: "education-document-collection", version: 1, name: educationConsultantDefinition.identity.name,
    description: "Applicant document checklists, replacements and review.",
    onboarding: ["Assign document reviewers and check the checklist and expiry settings.", "Open the intake and issue scoped applicant links."],
    definition: educationConsultantDefinition,
    extension: { contractVersion: INDUSTRY_EXTENSION_CONTRACT_VERSION, documentRules: educationDocumentPolicy },
  },
  {
    id: "group-travel", version: 1, name: NEO_GROUP_TRAVEL_EXAMPLE.identity.name,
    description: "Traveller bookings, itineraries, accommodation and trip fees.",
    onboarding: ["Create trip, traveller and booking records, then assign travel reviewers.", "Open the staff-managed intake and link each application to its booking."],
    definition: NEO_GROUP_TRAVEL_EXAMPLE,
    extension: {
      contractVersion: INDUSTRY_EXTENSION_CONTRACT_VERSION, roles: [NEO_GROUP_TRAVEL_REVIEWER_ROLE],
      documentRules: NEO_GROUP_TRAVEL_DOCUMENT_RULES,
    },
  },
];

const planned: readonly Listing[] = [
  { id: "membership-association", name: "Membership association", description: "Membership cards, dues and renewals." },
  { id: "appointment-booking", name: "Appointment booking", description: "Staff availability, service durations and commissions." },
  { id: "event-management", name: "Event management", description: "Tickets, QR check-in and capacity." },
  { id: "property-management", name: "Property management", description: "Leases, rent and maintenance." },
  { id: "solar-aftercare", name: "Solar aftercare", description: "Equipment serials, warranties and service cases." },
];

export function industryTemplateCatalogue() {
  return {
    contractVersion: INDUSTRY_TEMPLATE_CONTRACT_VERSION,
    templates: [
      ...validated.map(({ id, version, name, description, definition: { payments } }) => ({
        id, version, name, description, status: "validated" as const,
        currency: payments.currency,
        paymentItems: [...payments.rules].sort((left, right) => left.key < right.key ? -1 : left.key > right.key ? 1 : 0).flatMap((rule) =>
          (rule.instalments ?? [rule]).map(({ key, label }) => ({ ruleKey: rule.key, key, label }))),
      })),
      ...planned.map((listing) => ({ ...listing, status: "planned" as const })),
    ],
  };
}

export function resolveIndustryTemplate(templateId: string, version: number) {
  const template = validated.find(({ id, version: current }) => id === templateId && current === version);
  if (!template) return;
  const compiled = compileNeoApplicationDraft(template.definition);
  assertSupportedScheduledActions(compiled.definition);
  return {
    id: template.id, version, name: template.name, description: template.description, onboarding: [...template.onboarding],
    compiled, extension: compileIndustryExtension(compiled.definition, template.extension),
  };
}

export function compileIndustryExtension(definition: NeoApplicationDefinition, extension?: NeoIndustryExtension) {
  if (!extension) return;
  if (extension.contractVersion !== INDUSTRY_EXTENSION_CONTRACT_VERSION) throw new Error("Unsupported industry extension contract.");
  for (const role of extension.roles ?? []) {
    const declared = definition.roles.find(({ key }) => key === role.key);
    if (declared?.name !== role.name || [...declared.permissions].sort().join() !== [...role.permissions].sort().join()) {
      throw new Error("An industry extension role must match the application definition.");
    }
  }
  return {
    contractVersion: extension.contractVersion, roles: structuredClone(extension.roles ?? []),
    documentRules: extension.documentRules ? compileNeoDocumentPolicy(definition, extension.documentRules) : [],
  };
}
