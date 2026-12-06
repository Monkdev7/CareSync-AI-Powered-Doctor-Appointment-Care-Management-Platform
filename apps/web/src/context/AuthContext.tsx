import React, { createContext, useContext, useState, useEffect, useCallback } from "react";
import { api } from "../api";
import { clearSession, initialAuth, parseUser, restoreSession, saveSession, type AuthStatus, type SessionUser } from "./auth.logic";

type User = SessionUser;
interface AuthCtx {
  user: User | null;
  token: string | null;
  /** "restoring" while a saved session is confirmed after a page load. */
  status: AuthStatus;
  login: (email: string, password: string) => Promise<void>;
  register: (data: any) => Promise<void>;
  logout: () => void;
  /** Try to confirm the saved session again (after "unavailable"). */
  retry: () => void;
}
const AuthContext = createContext<AuthCtx>(null!);
export const useAuth = () => useContext(AuthContext);

const storage = () => window.localStorage;

export function AuthProvider({ children }: { children: React.ReactNode }) {
  // Read once, before the first render: an expired or malformed saved token is
  // dropped immediately; a plausible one starts in "restoring".
  const [initial] = useState(() => initialAuth(storage(), Date.now()));
  const [user, setUser] = useState<User | null>(null);
  const [token, setToken] = useState<string | null>(initial.token);
  const [status, setStatus] = useState<AuthStatus>(initial.status);

  const logout = useCallback(() => {
    clearSession(storage());
    setToken(null);
    setUser(null);
    setStatus("anonymous");
  }, []);

  useEffect(() => {
    if (status !== "restoring" || !token) return;
    let cancelled = false;
    void restoreSession(api, token, Date.now()).then((result) => {
      if (cancelled) return;
      if (result.kind === "authenticated") { setUser(result.user); setStatus("authenticated"); }
      else if (result.kind === "invalid") logout();
      else setStatus("unavailable"); // keep the saved token; the user can retry
    });
    return () => { cancelled = true; };
  }, [status, token, logout]);

  const startSession = (newToken: string, rawUser: unknown) => {
    const parsed = parseUser(rawUser);
    if (!newToken || !parsed) throw new Error("Sign-in failed. Please try again.");
    saveSession(storage(), newToken);
    setToken(newToken);
    setUser(parsed);
    setStatus("authenticated");
  };

  const login = async (email: string, password: string) => {
    const res = await api.post("/api/auth/login", { email, password });
    if (res.data) startSession(res.data.token, res.data.user);
    else {
      const details = res.error?.details;
      const msg = details?.length ? details.map((d: any) => d.message).join(". ") : (res.error?.message || "Login failed");
      throw new Error(msg);
    }
  };
  const register = async (data: any) => {
    const res = await api.post("/api/auth/register", data);
    if (res.data) startSession(res.data.token, res.data.user);
    else {
      const details = res.error?.details;
      const msg = details?.length ? details.map((d: any) => d.message).join(". ") : (res.error?.message || "Registration failed");
      throw new Error(msg);
    }
  };
  const retry = useCallback(() => { if (token) setStatus("restoring"); }, [token]);

  return <AuthContext.Provider value={{ user, token, status, login, register, logout, retry }}>{children}</AuthContext.Provider>;
}
