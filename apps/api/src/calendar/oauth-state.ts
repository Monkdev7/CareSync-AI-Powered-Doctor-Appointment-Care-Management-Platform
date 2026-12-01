/**
 * OAuth state and PKCE helpers for the Google Calendar connect flow.
 *
 * Design:
 * - The state sent to Google is 32 random bytes (base64url). Only its SHA-256
 *   hash is stored, so a database read never reveals a usable state.
 * - A PKCE verifier (S256) is generated per state and stored ENCRYPTED, with the
 *   state hash bound as authenticated context so a ciphertext cannot be moved
 *   between rows.
 * - Each state belongs to one authenticated CareSync user and is valid for 10
 *   minutes. It is single-use: consumption is one conditional UPDATE
 *   (consumedAt IS NULL AND expiresAt > now), so exactly one caller can win.
 * - The callback needs only the state string. The user id and verifier come from
 *   the database, never from frontend input.
 * - Failures are indistinguishable to callers (one error code); the reason is
 *   kept on the error object for server-side diagnostics only.
 *
 * No Google call happens here, and nothing sensitive is logged.
 */
import { createHash, randomBytes } from "node:crypto";
import { prisma } from "../db.js";
import { encryptToken, decryptToken, getTokenEncryptionKey } from "./token-encryption.js";

/** State validity: 10 minutes. */
export const OAUTH_STATE_TTL_MS = 10 * 60_000;

const STATE_PATTERN = /^[A-Za-z0-9_-]{43}$/; // 32 bytes, base64url, no padding

export type OAuthStateFailureReason = "malformed" | "unknown" | "expired" | "consumed";

export class OAuthStateError extends Error {
  readonly code = "INVALID_OAUTH_STATE";
  constructor(public readonly reason: OAuthStateFailureReason) {
    super("Invalid or expired OAuth state");
    this.name = "OAuthStateError";
  }
}

const base64url = (buf: Buffer) => buf.toString("base64url");

/** SHA-256 (hex) of the state value: the only form that is stored. */
export function hashOAuthState(state: string): string {
  return createHash("sha256").update(state, "utf8").digest("hex");
}

/** PKCE S256 challenge for a verifier: BASE64URL(SHA256(verifier)). */
export function pkceChallengeFor(verifier: string): string {
  return base64url(createHash("sha256").update(verifier, "ascii").digest());
}

/** A fresh PKCE verifier (43 chars, 256 bits of entropy) and its S256 challenge. */
export function generatePkce(): { verifier: string; challenge: string } {
  const verifier = base64url(randomBytes(32));
  return { verifier, challenge: pkceChallengeFor(verifier) };
}

interface StateOptions {
  /** Current instant (inject a fixed clock in tests). */
  now?: Date;
  /** 32-byte encryption key (defaults to CALENDAR_TOKEN_ENCRYPTION_KEY). */
  key?: Buffer;
}

const verifierContext = (stateHash: string) => `calendar-oauth-pkce:${stateHash}`;

export interface CreatedOAuthState {
  /** Send to Google as the `state` parameter. Never store it. */
  state: string;
  /** Send to Google as `code_challenge`. */
  codeChallenge: string;
  codeChallengeMethod: "S256";
  expiresAt: Date;
}

/**
 * Create a one-time state (and PKCE challenge) for an authenticated user.
 * Stores the state hash, the encrypted verifier and the expiry.
 */
export async function createOAuthState(userId: string, options: StateOptions = {}): Promise<CreatedOAuthState> {
  const now = options.now ?? new Date();
  const key = options.key ?? getTokenEncryptionKey();

  const state = base64url(randomBytes(32));
  const stateHash = hashOAuthState(state);
  const { verifier, challenge } = generatePkce();
  const expiresAt = new Date(now.getTime() + OAUTH_STATE_TTL_MS);

  await prisma.calendarOAuthState.create({
    data: {
      stateHash,
      userId,
      encryptedCodeVerifier: encryptToken(verifier, key, verifierContext(stateHash)),
      expiresAt,
    },
  });

  return { state, codeChallenge: challenge, codeChallengeMethod: "S256", expiresAt };
}

export type OAuthStateValidation =
  | { valid: true; userId: string }
  | { valid: false; reason: OAuthStateFailureReason };

/**
 * Read-only check of a state value (format, existence, expiry, not consumed).
 * Does not consume it; use consumeOAuthState to accept a callback.
 */
export async function validateOAuthState(state: string, options: StateOptions = {}): Promise<OAuthStateValidation> {
  if (typeof state !== "string" || !STATE_PATTERN.test(state)) return { valid: false, reason: "malformed" };
  const now = options.now ?? new Date();
  const row = await prisma.calendarOAuthState.findUnique({
    where: { stateHash: hashOAuthState(state) },
    select: { userId: true, expiresAt: true, consumedAt: true },
  });
  if (!row) return { valid: false, reason: "unknown" };
  if (row.consumedAt) return { valid: false, reason: "consumed" };
  if (row.expiresAt.getTime() <= now.getTime()) return { valid: false, reason: "expired" };
  return { valid: true, userId: row.userId };
}

/**
 * Accept a callback state EXACTLY ONCE. On success returns the initiating user
 * and the decrypted PKCE verifier. Throws OAuthStateError for malformed,
 * unknown, expired, replayed or tampered states.
 *
 * The single-use guarantee is a conditional UPDATE: of any number of concurrent
 * callers with the same state, only one sees count = 1.
 */
export async function consumeOAuthState(
  state: string,
  options: StateOptions = {}
): Promise<{ userId: string; codeVerifier: string }> {
  if (typeof state !== "string" || !STATE_PATTERN.test(state)) throw new OAuthStateError("malformed");
  const now = options.now ?? new Date();
  const key = options.key ?? getTokenEncryptionKey();
  const stateHash = hashOAuthState(state);

  const consumed = await prisma.calendarOAuthState.updateMany({
    where: { stateHash, consumedAt: null, expiresAt: { gt: now } },
    data: { consumedAt: now },
  });

  if (consumed.count !== 1) {
    const check = await validateOAuthState(state, { now });
    throw new OAuthStateError(check.valid ? "consumed" : check.reason);
  }

  const row = await prisma.calendarOAuthState.findUniqueOrThrow({
    where: { stateHash },
    select: { userId: true, encryptedCodeVerifier: true },
  });
  const codeVerifier = decryptToken(row.encryptedCodeVerifier, key, verifierContext(stateHash));
  return { userId: row.userId, codeVerifier };
}

/** Delete states that expired more than an hour ago (housekeeping). */
export async function purgeExpiredOAuthStates(now: Date = new Date()): Promise<number> {
  const result = await prisma.calendarOAuthState.deleteMany({ where: { expiresAt: { lt: new Date(now.getTime() - 60 * 60_000) } } });
  return result.count;
}
