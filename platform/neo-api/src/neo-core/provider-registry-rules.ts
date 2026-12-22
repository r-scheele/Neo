import { COMMERCE_CONVERSATION_PROVIDER_REGISTRATION } from "../commerce/commerce-conversation-provider";
import { COMMERCE_CONVERSATION_TOOL_REGISTRATION } from "../commerce/commerce-conversation-tools";
import { HOMES_TOOL_REGISTRATION } from "../homes/homes-domain";
import { qualifiedDomainToolName, type DomainToolRegistration } from "../shared/platform/domain-tools";
import type { ProviderManifestRules } from "./provider-manifest";

const native = COMMERCE_CONVERSATION_PROVIDER_REGISTRATION;

const toolPolicies = new Map<string, string>();
const registrations: readonly DomainToolRegistration<string, string, string, string, string>[] =
  [COMMERCE_CONVERSATION_TOOL_REGISTRATION, HOMES_TOOL_REGISTRATION];
for (const registration of registrations) {
  for (const [key, tool] of Object.entries(registration.tools)) {
    toolPolicies.set(`${qualifiedDomainToolName(registration, key)}@${registration.registryVersion}`, `${registration.domain}.${tool.authorization}`);
  }
}

export const providerRegistryRules: ProviderManifestRules = {
  policyFor: ({ name, version }) => toolPolicies.get(`${name}@${version}`),
  nativeSupports: (id, key) => id === native.commandVersion && Object.hasOwn(native.commands, key),
};
