/**
 * Google Calendar OAuth configuration and its validation.
 *
 * Google integration is optional. It is "configured" as soon as any of the four
 * variables is set; from then on all four are required and checked. Error
 * messages name variables only and never include their values.
 */
import { z } from "zod";

export const googleShape = {
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  GOOGLE_REDIRECT_URI: z.string().optional(),
  CALENDAR_TOKEN_ENCRYPTION_KEY: z.string().optional(),
};

const GOOGLE_KEYS = ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_REDIRECT_URI", "CALENDAR_TOKEN_ENCRYPTION_KEY"] as const;
type GoogleRaw = Partial<Record<(typeof GOOGLE_KEYS)[number], string | undefined>>;

/** Required length of the token encryption key (AES-256). */
export const ENCRYPTION_KEY_BYTES = 32;

/**
 * Decode CALENDAR_TOKEN_ENCRYPTION_KEY: strict base64 that decodes to exactly
 * 32 bytes. Returns null for anything else (never throws, never echoes the value).
 */
export function decodeEncryptionKey(value: string | undefined): Buffer | null {
  const v = value?.trim();
  if (!v) return null;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(v) || v.length % 4 !== 0) return null;
  const buf = Buffer.from(v, "base64");
  return buf.length === ENCRYPTION_KEY_BYTES ? buf : null;
}

/** https URL (or http on localhost for development), no credentials, no fragment. */
export function isValidRedirectUri(uri: string | undefined): boolean {
  if (!uri) return false;
  let url: URL;
  try { url = new URL(uri.trim()); } catch { return false; }
  if (url.hash || url.username || url.password) return false;
  if (url.protocol === "https:") return true;
  if (url.protocol === "http:") return ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  return false;
}

const isSet = (v: string | undefined) => !!v && v.trim() !== "";

export function validateGoogleConfig(v: GoogleRaw, ctx: z.RefinementCtx): void {
  const present = GOOGLE_KEYS.filter((k) => isSet(v[k]));
  if (present.length === 0) return; // Google Calendar not configured: fine

  for (const key of GOOGLE_KEYS) {
    if (!isSet(v[key])) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [key], message: `${key} is required when Google Calendar is configured` });
    }
  }
  if (isSet(v.GOOGLE_REDIRECT_URI) && !isValidRedirectUri(v.GOOGLE_REDIRECT_URI)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["GOOGLE_REDIRECT_URI"], message: "GOOGLE_REDIRECT_URI must be an https URL (http only for localhost) with no credentials or fragment" });
  }
  if (isSet(v.CALENDAR_TOKEN_ENCRYPTION_KEY) && !decodeEncryptionKey(v.CALENDAR_TOKEN_ENCRYPTION_KEY)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["CALENDAR_TOKEN_ENCRYPTION_KEY"], message: "CALENDAR_TOKEN_ENCRYPTION_KEY must be base64 that decodes to exactly 32 bytes" });
  }
}

const googleSchema = z.object(googleShape).superRefine(validateGoogleConfig);

export interface GoogleOAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  /** Decoded 32-byte AES-256 key. */
  encryptionKey: Buffer;
}

export type GoogleOAuthConfigResult =
  | { ok: true; config: GoogleOAuthConfig | null } // null: Google Calendar not configured
  | { ok: false; errors: string[] };

/**
 * Validate only the Google variables of the given environment. Never exits the
 * process and never includes values in its errors.
 */
export function parseGoogleOAuthConfig(raw: Record<string, string | undefined> = process.env): GoogleOAuthConfigResult {
  const result = googleSchema.safeParse(raw);
  if (!result.success) {
    return { ok: false, errors: result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) };
  }
  const v = result.data;
  if (!GOOGLE_KEYS.some((k) => isSet(v[k]))) return { ok: true, config: null };
  return {
    ok: true,
    config: {
      clientId: v.GOOGLE_CLIENT_ID!.trim(),
      clientSecret: v.GOOGLE_CLIENT_SECRET!.trim(),
      redirectUri: v.GOOGLE_REDIRECT_URI!.trim(),
      encryptionKey: decodeEncryptionKey(v.CALENDAR_TOKEN_ENCRYPTION_KEY)!,
    },
  };
}
