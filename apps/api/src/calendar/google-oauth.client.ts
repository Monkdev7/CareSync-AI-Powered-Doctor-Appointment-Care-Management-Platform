/**
 * Google OAuth 2.0 client (authorization-code flow with PKCE) built on fetch.
 *
 * - fetch is injectable, so tests never contact Google.
 * - Every request has an explicit timeout.
 * - Responses are validated (status and shape) before use.
 * - Errors carry only a short, safe code. They never contain authorization
 *   codes, tokens, client secrets, PKCE verifiers or Google's response bodies,
 *   and nothing in this module logs.
 */
import type { GoogleOAuthConfig } from "../config/google-config.js";

export const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_REVOKE_URL = "https://oauth2.googleapis.com/revoke";

/** The permission CareSync requests: manage events on calendars the user owns. */
export const REQUIRED_CALENDAR_SCOPE = "https://www.googleapis.com/auth/calendar.events.owned";
/** Broader scopes that already include the required permission. */
export const SUFFICIENT_CALENDAR_SCOPES = [
  REQUIRED_CALENDAR_SCOPE,
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/calendar",
];

export const GOOGLE_REQUEST_TIMEOUT_MS = 10_000;

export type FetchLike = typeof fetch;

export interface GoogleRequestOptions {
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}

export type GoogleOAuthErrorCode =
  | "invalid_grant" // refresh/authorization code revoked, expired or already used
  | "request_failed" // Google rejected the request (any other HTTP error)
  | "invalid_response" // 2xx but the body is not a valid token response
  | "network_error"
  | "timeout";

export class GoogleOAuthError extends Error {
  constructor(
    public readonly code: GoogleOAuthErrorCode,
    public readonly status?: number,
    /** Google's short error identifier (e.g. "invalid_client"), only if it is a plain lowercase token. */
    public readonly googleError?: string
  ) {
    super(`Google OAuth request failed (${code})`);
    this.name = "GoogleOAuthError";
  }
}

export interface GoogleTokenResponse {
  accessToken: string;
  /** Present only when Google issued (or rotated) a refresh token. */
  refreshToken?: string;
  expiresInSeconds: number;
  /** Granted scopes (may be empty if Google did not report them). */
  scopes: string[];
}

/** URL the user is sent to for consent. Contains no secret. */
export function buildAuthorizationUrl(
  config: Pick<GoogleOAuthConfig, "clientId" | "redirectUri">,
  params: { state: string; codeChallenge: string }
): string {
  const url = new URL(GOOGLE_AUTH_URL);
  url.searchParams.set("client_id", config.clientId);
  url.searchParams.set("redirect_uri", config.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", REQUIRED_CALENDAR_SCOPE);
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  url.searchParams.set("include_granted_scopes", "true");
  url.searchParams.set("state", params.state);
  url.searchParams.set("code_challenge", params.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const SAFE_ERROR_TOKEN = /^[a-z_]{1,40}$/;

async function postForm(
  url: string,
  fields: Record<string, string>,
  options: GoogleRequestOptions
): Promise<{ status: number; ok: boolean; json: unknown }> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? GOOGLE_REQUEST_TIMEOUT_MS);
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams(fields).toString(),
      signal: controller.signal,
    });
    let json: unknown = null;
    try { json = await response.json(); } catch { json = null; }
    return { status: response.status, ok: response.status >= 200 && response.status < 300, json };
  } catch {
    // Never surface the underlying error: it can contain request details
    throw new GoogleOAuthError(controller.signal.aborted ? "timeout" : "network_error");
  } finally {
    clearTimeout(timer);
  }
}

function failureFrom(status: number, json: unknown): GoogleOAuthError {
  const err = isObject(json) && typeof json.error === "string" && SAFE_ERROR_TOKEN.test(json.error) ? json.error : undefined;
  return new GoogleOAuthError(err === "invalid_grant" ? "invalid_grant" : "request_failed", status, err);
}

function parseTokenResponse(json: unknown): GoogleTokenResponse {
  if (!isObject(json)) throw new GoogleOAuthError("invalid_response");
  const { access_token, refresh_token, expires_in, token_type, scope } = json;
  if (typeof access_token !== "string" || access_token.length === 0) throw new GoogleOAuthError("invalid_response");
  if (typeof token_type !== "string" || token_type.toLowerCase() !== "bearer") throw new GoogleOAuthError("invalid_response");
  if (typeof expires_in !== "number" || !Number.isFinite(expires_in) || expires_in <= 0) throw new GoogleOAuthError("invalid_response");
  if (refresh_token !== undefined && (typeof refresh_token !== "string" || refresh_token.length === 0)) throw new GoogleOAuthError("invalid_response");
  if (scope !== undefined && typeof scope !== "string") throw new GoogleOAuthError("invalid_response");
  return {
    accessToken: access_token,
    refreshToken: refresh_token as string | undefined,
    expiresInSeconds: expires_in,
    scopes: typeof scope === "string" ? scope.split(" ").filter(Boolean) : [],
  };
}

/** Exchange the authorization code (with the PKCE verifier) for tokens. */
export async function exchangeAuthorizationCode(
  config: GoogleOAuthConfig,
  params: { code: string; codeVerifier: string },
  options: GoogleRequestOptions = {}
): Promise<GoogleTokenResponse> {
  const result = await postForm(
    GOOGLE_TOKEN_URL,
    {
      grant_type: "authorization_code",
      code: params.code,
      code_verifier: params.codeVerifier,
      redirect_uri: config.redirectUri,
      client_id: config.clientId,
      client_secret: config.clientSecret,
    },
    options
  );
  if (!result.ok) throw failureFrom(result.status, result.json);
  return parseTokenResponse(result.json);
}

/** Obtain a new access token from a refresh token. */
export async function refreshAccessToken(
  config: GoogleOAuthConfig,
  refreshToken: string,
  options: GoogleRequestOptions = {}
): Promise<GoogleTokenResponse> {
  const result = await postForm(
    GOOGLE_TOKEN_URL,
    {
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: config.clientId,
      client_secret: config.clientSecret,
    },
    options
  );
  if (!result.ok) throw failureFrom(result.status, result.json);
  return parseTokenResponse(result.json);
}

/**
 * Revoke a token at Google. "already_invalid" (Google answers invalid_token)
 * counts as success: the token is no longer usable either way.
 */
export async function revokeGoogleToken(
  token: string,
  options: GoogleRequestOptions = {}
): Promise<"revoked" | "already_invalid"> {
  const result = await postForm(GOOGLE_REVOKE_URL, { token }, options);
  if (result.ok) return "revoked";
  if (result.status === 400 && isObject(result.json) && result.json.error === "invalid_token") return "already_invalid";
  throw failureFrom(result.status, result.json);
}
