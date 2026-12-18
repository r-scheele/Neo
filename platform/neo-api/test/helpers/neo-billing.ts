import type { createNeoWorkspaceBilling } from "../../src/neo-core/workspace-billing";

type Billing = ReturnType<typeof createNeoWorkspaceBilling>;

export async function confirmTestBillingChange(billing: Billing, input: Parameters<Billing["previewChange"]>[0]) {
  const { expectedDigest } = await billing.previewChange(input);
  return billing.change({ ...input, expectedDigest });
}
