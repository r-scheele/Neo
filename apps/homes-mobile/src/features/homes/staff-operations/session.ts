import { useLocalAuth } from "@/lib/auth/local-session";

export function useStaffIdentity() {
  const { isLoaded, session, refreshSession } = useLocalAuth();
  return {
    loading: !isLoaded,
    signedIn: !!session,
    isStaff: !!session?.isStaff && !!session.staffRole,
    staffRole: session?.staffRole ?? null,
    tenantId: session?.tenantId ?? null,
    sessionId: session?.sessionId ?? null,
    displayName: session?.displayName ?? null,
    refresh: refreshSession,
  };
}
