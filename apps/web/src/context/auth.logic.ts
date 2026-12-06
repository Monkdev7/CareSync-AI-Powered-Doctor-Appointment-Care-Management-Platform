/**
 * Session persistence and route gating (no React, no browser globals: storage,
 * clock and API client are passed in, so this is tested directly).
 *
 * The JWT is stored under "token" (unchanged). On page load the saved token is
 * checked locally for expiry, then confirmed with GET /api/users/me, which the
 * server validates as before. While that runs the app is "restoring": protected
 * routes wait instead of redirecting to the login page.
 *
 * Only a definitive answer ends a session: an expired or malformed token, or an
 * API reply that the session is not valid (401 UNAUTHORIZED, 404 user gone). A
 * network failure or server error keeps the token ("unavailable") so a refresh
 * while the API is briefly down does not sign the user out.
 */

export const TOKEN_KEY = "token";

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface SessionUser {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  role: string;
}

export interface ApiResult {
  data: any;
  error: { code?: string; message?: string } | null;
}
export interface SessionApi {
  get(url: string, token?: string | null): Promise<ApiResult>;
}

/** restoring: checking a saved token; unavailable: saved token kept, server unreachable. */
export type AuthStatus = "restoring" | "authenticated" | "anonymous" | "unavailable";

function base64UrlDecode(segment: string): string | null {
  try {
    const b64 = segment.replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    return atob(padded);
  } catch {
    return null;
  }
}

/**
 * Expiry (ms since epoch) read from the token's payload WITHOUT verifying it. Only
 * used to avoid sending an obviously expired token; the server still verifies
 * every token. undefined = malformed token, null = no expiry claim.
 */
export function tokenExpiry(token: string): number | null | undefined {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return undefined;
  const json = base64UrlDecode(parts[1]);
  if (json === null) return undefined;
  try {
    const payload = JSON.parse(json);
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
    if (payload.exp === undefined) return null;
    return typeof payload.exp === "number" && Number.isFinite(payload.exp) ? payload.exp * 1000 : undefined;
  } catch {
    return undefined;
  }
}

/** Malformed or past-expiry tokens are not worth sending. */
export function isTokenExpired(token: string, nowMs: number): boolean {
  const exp = tokenExpiry(token);
  if (exp === undefined) return true;
  return exp !== null && exp <= nowMs;
}

export function clearSession(storage: StorageLike): void {
  storage.removeItem(TOKEN_KEY);
}

export function saveSession(storage: StorageLike, token: string): void {
  storage.setItem(TOKEN_KEY, token);
}

/** Initial auth state at page load. An expired or malformed saved token is removed. */
export function initialAuth(storage: StorageLike, nowMs: number): { token: string | null; status: AuthStatus } {
  const token = storage.getItem(TOKEN_KEY);
  if (!token) return { token: null, status: "anonymous" };
  if (isTokenExpired(token, nowMs)) {
    clearSession(storage);
    return { token: null, status: "anonymous" };
  }
  return { token, status: "restoring" };
}

export type RestoreResult = { kind: "authenticated"; user: SessionUser } | { kind: "invalid" } | { kind: "unavailable" };

const INVALID_CODES = new Set(["UNAUTHORIZED", "NOT_FOUND"]);

export function parseUser(v: unknown): SessionUser | null {
  if (!v || typeof v !== "object") return null;
  const u = v as Record<string, unknown>;
  if (typeof u.id !== "string" || typeof u.role !== "string") return null;
  return {
    id: u.id,
    role: u.role,
    email: typeof u.email === "string" ? u.email : "",
    firstName: typeof u.firstName === "string" ? u.firstName : "",
    lastName: typeof u.lastName === "string" ? u.lastName : "",
  };
}

/** Confirm a saved token with the server. */
export async function restoreSession(api: SessionApi, token: string, nowMs: number): Promise<RestoreResult> {
  if (isTokenExpired(token, nowMs)) return { kind: "invalid" };
  try {
    const res = await api.get("/api/users/me", token);
    if (res.error) return INVALID_CODES.has(res.error.code ?? "") ? { kind: "invalid" } : { kind: "unavailable" };
    const user = parseUser(res.data);
    return user ? { kind: "authenticated", user } : { kind: "unavailable" };
  } catch {
    return { kind: "unavailable" };
  }
}

export type GateDecision = "loading" | "unavailable" | "login" | "forbidden" | "allow";

/** What a protected route should render. Never "login" while a saved session is being restored. */
export function routeGate(status: AuthStatus, user: SessionUser | null, roles?: string[]): GateDecision {
  if (status === "restoring") return "loading";
  if (status === "unavailable") return "unavailable";
  if (status !== "authenticated" || !user) return "login";
  if (roles && !roles.includes(user.role)) return "forbidden";
  return "allow";
}

/** The portal for a role. */
export function homePath(user: SessionUser | null): string {
  if (user?.role === "PATIENT") return "/patient";
  if (user?.role === "DOCTOR") return "/doctor";
  if (user?.role === "ADMIN") return "/admin";
  return "/login";
}

/**
 * Where to go after signing in: the page the user was sent away from, but only
 * if it is inside this user's own portal; otherwise the portal home.
 */
export function postLoginPath(from: unknown, user: SessionUser | null): string {
  const home = homePath(user);
  if (home === "/login") return home;
  if (typeof from === "string" && (from === home || from.startsWith(home + "/"))) return from;
  return home;
}
