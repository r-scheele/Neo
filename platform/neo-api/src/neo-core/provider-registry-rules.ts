import { COMMERCE_CONVERSATION_PROVIDER_REGISTRATION } from "../commerce/commerce-conversation-provider";
import type { ProviderManifestRules } from "./provider-manifest";

const native = COMMERCE_CONVERSATION_PROVIDER_REGISTRATION;

// #499 supplies the only capability directory. Until it is wired, publication fails closed.
export const providerRegistryRules: ProviderManifestRules = {
  nativeSupports: (id, key) => id === native.commandVersion && Object.hasOwn(native.commands, key),
};
