/**
 * Google Calendar connection lifecycle: connect, status, disconnect and token
 * refresh. Tokens are encrypted at rest (AES-256-GCM, a separate authenticated
 * context for each token and user) and never leave this module in plaintext
 * except to the caller of getValidAccessToken. Nothing here logs token material.
 */
import { prisma } from "../db.js";
import type { GoogleOAuthConfig } from "../config/google-config.js";
import { createOAuthState, purgeExpiredOAuthStates } from "./oauth-state.js";
import { encryptToken, decryptToken } from "./token-encryption.js";
import {
  buildAuthorizationUrl,
  exchangeAuthorizationCode,
  refreshAccessToken,
  revokeGoogleToken,
  GoogleOAuthError,
  SUFFICIENT_CALENDAR_SCOPES,
  type GoogleRequestOptions,
} from "./google-oauth.client.js";

/** Refresh when the access token expires within this window. */
export const REFRESH_LEEWAY_MS = 60_000;
export const REAUTHORIZATION_REASON = "Google authorization was revoked or expired. Please reconnect your calendar.";

export type CalendarConnectionErrorCode =
  | "not_connected"
  | "reauthorization_required"
  | "missing_refresh_token"
  | "insufficient_scope";

export class CalendarConnectionError extends Error {
  constructor(public readonly code: CalendarConnectionErrorCode) {
    super(`Calendar connection error (${code})`);
    this.name = "CalendarConnectionError";
  }
}

export interface ConnectionDeps extends GoogleRequestOptions {
  config: GoogleOAuthConfig;
  /** Current instant (inject a fixed clock in tests). */
  now?: Date;
  /** Encryption key (defaults to the key in the validated configuration). */
  key?: Buffer;
}

const accessContext = (userId: string) => `calendar-access-token:${userId}`;
const refreshContext = (userId: string) => `calendar-refresh-token:${userId}`;
const nowOf = (deps: { now?: Date }) => (deps.now ?? new Date()).getTime();
const keyOf = (deps: ConnectionDeps) => deps.key ?? deps.config.encryptionKey;

/**
 * Start a connection: create a one-time state and PKCE challenge for the user
 * and return Google's consent URL. Also clears long-expired states (cheap,
 * idempotent housekeeping that needs no separate scheduled job).
 */
export async function startConnection(userId: string, deps: ConnectionDeps): Promise<string> {
  try { await purgeExpiredOAuthStates(deps.now); } catch { /* housekeeping must never block a connection */ }
  const created = await createOAuthState(userId, { now: deps.now, key: keyOf(deps) });
  return buildAuthorizationUrl(deps.config, { state: created.state, codeChallenge: created.codeChallenge });
}

/**
 * Complete a connection with an authorization code (after the state was
 * consumed and the user identified). Nothing is written unless the exchange
 * succeeds, has the required scope, and yields usable offline access, so an
 * existing connection is never damaged by a failed attempt.
 */
export async function connectWithAuthorizationCode(
  userId: string,
  code: string,
  codeVerifier: string,
  deps: ConnectionDeps
): Promise<void> {
  const tokens = await exchangeAuthorizationCode(deps.config, { code, codeVerifier }, deps);

  if (!tokens.scopes.some((s) => SUFFICIENT_CALENDAR_SCOPES.includes(s))) {
    throw new CalendarConnectionError("insufficient_scope");
  }

  const existing = await prisma.calendarConnection.findUnique({ where: { userId } });
  const key = keyOf(deps);

  // Google omits the refresh token when an already-authorized account authorizes
  // again. Keep the existing one only if it is still believed to be valid.
  let encryptedRefreshToken: string;
  if (tokens.refreshToken) {
    encryptedRefreshToken = encryptToken(tokens.refreshToken, key, refreshContext(userId));
  } else if (existing && existing.isConnected) {
    encryptedRefreshToken = existing.encryptedRefreshToken;
  } else {
    throw new CalendarConnectionError("missing_refresh_token");
  }

  const encryptedAccessToken = encryptToken(tokens.accessToken, key, accessContext(userId));
  const tokenExpiry = new Date(nowOf(deps) + tokens.expiresInSeconds * 1000);

  await prisma.calendarConnection.upsert({
    where: { userId },
    create: { userId, encryptedAccessToken, encryptedRefreshToken, tokenExpiry, isConnected: true, disconnectedReason: null },
    update: { encryptedAccessToken, encryptedRefreshToken, tokenExpiry, isConnected: true, disconnectedReason: null },
  });
}

export interface ConnectionStatus {
  /** A connection record exists for this user. */
  connected: boolean;
  /** The stored credentials are currently usable (false after revocation). */
  isConnected: boolean;
  disconnectedReason: string | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

/** Safe, token-free connection status. */
export async function getConnectionStatus(userId: string): Promise<ConnectionStatus> {
  const row = await prisma.calendarConnection.findUnique({
    where: { userId },
    select: { isConnected: true, disconnectedReason: true, createdAt: true, updatedAt: true },
  });
  if (!row) return { connected: false, isConnected: false, disconnectedReason: null, createdAt: null, updatedAt: null };
  return { connected: true, isConnected: row.isConnected, disconnectedReason: row.disconnectedReason, createdAt: row.createdAt, updatedAt: row.updatedAt };
}

/**
 * Disconnect: try to revoke the refresh token at Google, then ALWAYS delete the
 * local credentials, even if revocation fails (network error, already invalid,
 * undecryptable). CalendarEvent history and appointments are left untouched, so
 * queued updates and deletions stay available for a later reconnection.
 */
export async function disconnectCalendar(userId: string, deps: ConnectionDeps): Promise<{ disconnected: true; hadConnection: boolean }> {
  const connection = await prisma.calendarConnection.findUnique({ where: { userId } });
  if (!connection) return { disconnected: true, hadConnection: false };

  try {
    const refreshToken = decryptToken(connection.encryptedRefreshToken, keyOf(deps), refreshContext(userId));
    await revokeGoogleToken(refreshToken, deps);
  } catch (error) {
    const code = error instanceof GoogleOAuthError ? error.code : "local_error";
    console.warn(`[calendar] Google token revocation did not complete (${code}); local credentials were removed`);
  }

  await prisma.calendarConnection.deleteMany({ where: { userId } });
  return { disconnected: true, hadConnection: true };
}

/**
 * Refresh and persist a user's access token (the unguarded core). A conditional
 * update on updatedAt means that when several refreshes race (even across
 * processes) exactly one result is stored and the others adopt it.
 * invalid_grant marks the connection as needing reauthorization.
 */
export async function refreshConnectionTokens(
  userId: string,
  deps: ConnectionDeps,
  options: { force?: boolean } = {}
): Promise<string> {
  const key = keyOf(deps);

  for (let attempt = 0; attempt < 3; attempt++) {
    const connection = await prisma.calendarConnection.findUnique({ where: { userId } });
    if (!connection || !connection.isConnected) throw new CalendarConnectionError("not_connected");

    // Another refresh may have finished since the caller looked. A forced refresh
    // (Google answered 401 although the stored expiry looked valid) skips this
    // check on the first pass only, then adopts a racing winner's result.
    const forced = options.force === true && attempt === 0;
    if (!forced && connection.tokenExpiry.getTime() - nowOf(deps) > REFRESH_LEEWAY_MS) {
      return decryptToken(connection.encryptedAccessToken, key, accessContext(userId));
    }

    const refreshToken = decryptToken(connection.encryptedRefreshToken, key, refreshContext(userId));
    let tokens;
    try {
      tokens = await refreshAccessToken(deps.config, refreshToken, deps);
    } catch (error) {
      if (error instanceof GoogleOAuthError && error.code === "invalid_grant") {
        await prisma.calendarConnection.updateMany({
          where: { id: connection.id },
          data: { isConnected: false, disconnectedReason: REAUTHORIZATION_REASON },
        });
        throw new CalendarConnectionError("reauthorization_required");
      }
      throw error; // network/server problems: leave the connection as it is
    }

    const stored = await prisma.calendarConnection.updateMany({
      where: { id: connection.id, updatedAt: connection.updatedAt },
      data: {
        encryptedAccessToken: encryptToken(tokens.accessToken, key, accessContext(userId)),
        tokenExpiry: new Date(nowOf(deps) + tokens.expiresInSeconds * 1000),
        // Store a rotated refresh token; otherwise the existing one is kept
        ...(tokens.refreshToken ? { encryptedRefreshToken: encryptToken(tokens.refreshToken, key, refreshContext(userId)) } : {}),
      },
    });
    if (stored.count === 1) return tokens.accessToken;
    // Lost the race: loop to adopt the winner's stored token
  }
  throw new CalendarConnectionError("not_connected");
}

const inFlightRefresh = new Map<string, Promise<string>>();

/**
 * A usable access token for the user: the stored one while it has more than 60
 * seconds left, otherwise a refreshed one. Concurrent callers in one process
 * share a single refresh.
 */
export async function getValidAccessToken(userId: string, deps: ConnectionDeps): Promise<string> {
  const connection = await prisma.calendarConnection.findUnique({ where: { userId } });
  if (!connection || !connection.isConnected) throw new CalendarConnectionError("not_connected");

  if (connection.tokenExpiry.getTime() - nowOf(deps) > REFRESH_LEEWAY_MS) {
    return decryptToken(connection.encryptedAccessToken, keyOf(deps), accessContext(userId));
  }

  let pending = inFlightRefresh.get(userId);
  if (!pending) {
    pending = refreshConnectionTokens(userId, deps).finally(() => inFlightRefresh.delete(userId));
    inFlightRefresh.set(userId, pending);
  }
  return pending;
}
