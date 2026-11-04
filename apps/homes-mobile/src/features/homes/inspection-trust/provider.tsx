import { createContext, useContext, useMemo, type ReactNode } from "react";

import { createInspectionTrustClient, type InspectionTrustClient } from "./client";
import { createAppInspectionTrustTransport } from "./transport";

const InspectionTrustContext = createContext<InspectionTrustClient | null>(null);

/**
 * Holds the one client the feature uses.
 *
 * The transport comes from the shared layer, so the feature never holds a
 * second session, token or base URL of its own.
 */
export function InspectionTrustProvider({ children, client }: { children: ReactNode; client?: InspectionTrustClient }) {
  const value = useMemo(() => client ?? createInspectionTrustClient(createAppInspectionTrustTransport()), [client]);
  return <InspectionTrustContext.Provider value={value}>{children}</InspectionTrustContext.Provider>;
}

export function useInspectionTrust(): InspectionTrustClient {
  const client = useContext(InspectionTrustContext);
  if (!client) throw new Error("The inspection trust provider is missing.");
  return client;
}
