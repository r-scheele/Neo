import { defineDomainPersistenceRegistration } from "../shared/platform/domain-persistence";

export const COMMERCE_CONVERSATION_PERSISTENCE = defineDomainPersistenceRegistration({
  schemaVersion: "neo-domain-persistence-registration-v1",
  domain: "commerce",
  adapterVersion: "neo-conversation-tools-v23",
  legacyTenantId: "neo",
});
