import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { Platform } from "react-native";

import { apiJson, restoreNativeToken, storeNativeToken } from "@/lib/local-api";
import type { ProfilePhoto } from "@/lib/profile-photo";
import type { LocalUser } from "@/lib/auth/user";
import { dropBrowse } from "@/lib/homes/last-browse";
import type { HomesAuthChallenge, HomesMobileSession, HomesParticipantOverview, HomesSessionResponse } from "@/lib/homes/types";

type AuthContextValue = {
  isLoaded: boolean;
  isSignedIn: boolean;
  user: LocalUser | null;
  session: HomesMobileSession | null;
  overview: HomesParticipantOverview | null;
  requestWhatsAppChallenge: (phone: string, options?: { displayName?: string; mode?: "whatsapp_code" | "whatsapp_link" }) => Promise<HomesAuthChallenge>;
  verifyWhatsAppChallenge: (input: { challengeId: string; code: string }) => Promise<void>;
  refreshSession: () => Promise<void>;
  signOut: () => Promise<void>;
  /** Kept for callers that expect the older shape; Homes identity is WhatsApp-only. */
  signIn: (phoneOrEmail: string, code: string) => Promise<void>;
  signUp: (name: string, phoneOrEmail: string, code: string) => Promise<void>;
  saveProfilePhoto: (photo: ProfilePhoto) => Promise<void>;
  updateProfile: (firstName: string, lastName: string, location: string) => Promise<void>;
};

const AuthContext = createContext<AuthContextValue | null>(null);

/**
 * The mobile session is the same canonical WhatsApp participant that the
 * Neo conversation uses. Nothing here creates a second account: the
 * backend resolves the participant from the verified phone number.
 */
export function LocalAuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<LocalUser | null>(null);
  const [session, setSession] = useState<HomesMobileSession | null>(null);
  const [overview, setOverview] = useState<HomesParticipantOverview | null>(null);
  const [isLoaded, setLoaded] = useState(false);
  const generation = useRef(0);
  const account = useRef<Pick<LocalUser, "id" | "tenantId"> | null>(null);
  const profileRevision = useRef({ details: 0, photo: 0 });
  const tokenWrites = useRef(Promise.resolve());
  const persistToken = useCallback((token: string | null, expected: number) => {
    const next = tokenWrites.current.catch(() => {}).then(async () => {
      if (generation.current === expected) await storeNativeToken(token);
    });
    tokenWrites.current = next;
    return next;
  }, []);

  const applySession = useCallback((payload: HomesSessionResponse, observed = profileRevision.current) => {
    const next = payload.user ?? null;
    if (account.current?.id !== next?.id || account.current?.tenantId !== next?.tenantId) {
      generation.current += 1;
      dropBrowse();
      account.current = next ? { id: next.id, tenantId: next.tenantId } : null;
    }
    setUser(current => {
      if (!current || !next || current.id !== next.id || current.tenantId !== next.tenantId) return next;
      // A response started before a successful edit cannot replace its newer fields.
      return {
        ...next,
        ...(observed.details !== profileRevision.current.details ? { firstName: current.firstName, lastName: current.lastName, fullName: current.fullName, location: current.location } : {}),
        ...(observed.photo !== profileRevision.current.photo ? { hasImage: current.hasImage, imageUrl: current.imageUrl } : {}),
      };
    });
    setSession(payload.session ?? null);
    setOverview(payload.overview ?? null);
  }, []);

  useEffect(() => {
    let active = true;
    const expected = generation.current;
    (async () => {
      await restoreNativeToken();
      const result = await apiJson<HomesSessionResponse>("/api/homes/auth/session");
      if (active && generation.current === expected) applySession(result);
    })().catch(() => {
      if (active && generation.current === expected) applySession({ ok: true, user: null, session: null, overview: null });
    }).finally(() => {
      if (active) setLoaded(true);
    });
    return () => {
      active = false;
    };
  }, [applySession]);

  const requestWhatsAppChallenge = useCallback(async (phone: string, options?: { displayName?: string; mode?: "whatsapp_code" | "whatsapp_link" }) => {
    return await apiJson<HomesAuthChallenge>("/api/homes/auth/challenge", {
      method: "POST",
      body: JSON.stringify({ phone, ...(options?.displayName ? { displayName: options.displayName } : {}), ...(options?.mode ? { mode: options.mode } : {}) }),
    });
  }, []);

  const verifyWhatsAppChallenge = useCallback(async (input: { challengeId: string; code: string }) => {
    const expected = ++generation.current;
    const result = await apiJson<HomesSessionResponse>("/api/homes/auth/verify", {
      method: "POST",
      body: JSON.stringify({ challengeId: input.challengeId, code: input.code, platform: Platform.OS === "web" ? "web" : "native" }),
    });
    if (result.token) await persistToken(result.token, expected);
    if (generation.current === expected) applySession(result);
  }, [applySession, persistToken]);

  const refreshSession = useCallback(async () => {
    const expected = generation.current;
    const observed = { ...profileRevision.current };
    const result = await apiJson<HomesSessionResponse>("/api/homes/auth/session");
    if (generation.current === expected) applySession(result, observed);
  }, [applySession]);

  const signOut = useCallback(async () => {
    const expected = ++generation.current;
    await apiJson("/api/homes/auth/sign-out", { method: "POST" });
    await persistToken(null, expected);
    if (generation.current === expected) applySession({ ok: true, user: null, session: null, overview: null });
  }, [applySession, persistToken]);

  const signIn = useCallback(async (phoneOrEmail: string, code: string) => {
    throw new Error("Use the WhatsApp verification code to sign in.");
  }, []);

  const signUp = useCallback(async (_name: string, _phoneOrEmail: string, _code: string) => {
    throw new Error("Neo accounts are created on WhatsApp.");
  }, []);

  const updateProfile = useCallback(async (firstName: string, lastName: string, location: string) => {
    const expected = generation.current;
    const observed = { ...profileRevision.current };
    const result = await apiJson<HomesSessionResponse>("/api/homes/me/profile", {
      method: "PATCH",
      body: JSON.stringify({ firstName, lastName, location }),
    });
    if (generation.current === expected) {
      profileRevision.current.details += 1;
      applySession(result, { ...observed, details: profileRevision.current.details });
    }
  }, [applySession]);

  const saveProfilePhoto = useCallback(async (photo: ProfilePhoto) => {
    const expected = generation.current;
    const result = await apiJson<{ imageUrl: string }>("/api/homes/me/profile/photo", { method: "POST", body: JSON.stringify(photo) });
    if (generation.current === expected) {
      profileRevision.current.photo += 1;
      setUser(current => current ? { ...current, hasImage: true, imageUrl: result.imageUrl } : null);
    }
  }, []);

  const value = useMemo<AuthContextValue>(() => ({
    isLoaded,
    isSignedIn: !!user,
    user,
    session,
    overview,
    requestWhatsAppChallenge,
    verifyWhatsAppChallenge,
    refreshSession,
    signOut,
    signIn,
    signUp,
    updateProfile,
    saveProfilePhoto,
  }), [isLoaded, user, session, overview, requestWhatsAppChallenge, verifyWhatsAppChallenge, refreshSession, signOut, signIn, signUp, updateProfile, saveProfilePhoto]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useLocalAuth() {
  const auth = useContext(AuthContext);
  if (!auth) throw new Error("Homes session provider is missing.");
  return auth;
}
