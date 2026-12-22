import { COMMERCE_CONVERSATION_PROVIDER_REGISTRATION } from "../commerce/commerce-conversation-provider";
import type { ProviderCapabilityRef, ProviderManifestRules } from "./provider-manifest";

const native = COMMERCE_CONVERSATION_PROVIDER_REGISTRATION;

// #499 supplies the only capability directory. Until it is wired, publication fails closed.
export const providerRegistryRules: ProviderManifestRules = {
  nativeSupports: (id, key) => id === native.commandVersion && Object.hasOwn(native.commands, key),
};

// Platform wiring supplies #499's concrete CapabilityContractNotFoundError when its directory is available.
export function resolvePinnedProviderCapability(
  directory: { pinned(reference: ProviderCapabilityRef): { policyVersion: ProviderCapabilityRef["version"] } },
  ContractNotFoundError: abstract new () => Error,
): NonNullable<ProviderManifestRules["resolveCapability"]> {
  return (reference) => {
    try {
      return directory.pinned(reference);
    } catch (error) {
      if (error instanceof ContractNotFoundError) return undefined;
      throw error;
    }
  };
}
