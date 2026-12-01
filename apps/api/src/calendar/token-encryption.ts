/**
 * Token encryption for stored Google credentials (AES-256-GCM, Node built-in crypto).
 *
 * Stored format:  v1:<iv>:<tag>:<ciphertext>   (each part base64)
 *   - iv:  12 random bytes, new for every encryption
 *   - tag: 16-byte GCM authentication tag
 * Authenticated encryption means any change to the iv, tag or ciphertext, a
 * different key, or a different context string fails decryption.
 *
 * Nothing here logs, and error messages never contain plaintext, keys or
 * ciphertext.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { ENCRYPTION_KEY_BYTES, parseGoogleOAuthConfig } from "../config/google-config.js";

const VERSION = "v1";
const IV_BYTES = 12;
const TAG_BYTES = 16;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

export class TokenEncryptionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TokenEncryptionError";
  }
}

/**
 * The encryption key from the validated environment (CALENDAR_TOKEN_ENCRYPTION_KEY).
 * Throws when Google Calendar is not (validly) configured.
 */
export function getTokenEncryptionKey(env: Record<string, string | undefined> = process.env): Buffer {
  const parsed = parseGoogleOAuthConfig(env);
  if (!parsed.ok || !parsed.config) {
    throw new TokenEncryptionError("Calendar token encryption is not configured");
  }
  return parsed.config.encryptionKey;
}

function requireKey(key: Buffer): Buffer {
  if (!Buffer.isBuffer(key) || key.length !== ENCRYPTION_KEY_BYTES) {
    throw new TokenEncryptionError("Encryption key must be exactly 32 bytes");
  }
  return key;
}

function decodePart(part: string, expectedBytes?: number): Buffer {
  if (!BASE64.test(part) || part.length % 4 !== 0) throw new TokenEncryptionError("Malformed encrypted value");
  const buf = Buffer.from(part, "base64");
  if (expectedBytes !== undefined && buf.length !== expectedBytes) throw new TokenEncryptionError("Malformed encrypted value");
  return buf;
}

/**
 * Encrypt a token. `context` (optional) is bound as additional authenticated
 * data: the value only decrypts with the same context.
 */
export function encryptToken(plaintext: string, key: Buffer = getTokenEncryptionKey(), context?: string): string {
  const k = requireKey(key);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", k, iv, { authTagLength: TAG_BYTES });
  if (context !== undefined) cipher.setAAD(Buffer.from(context, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString("base64"), tag.toString("base64"), ciphertext.toString("base64")].join(":");
}

/**
 * Decrypt a value produced by encryptToken. Rejects malformed values,
 * unsupported versions, a wrong key or context, and any tampering.
 */
export function decryptToken(value: string, key: Buffer = getTokenEncryptionKey(), context?: string): string {
  const k = requireKey(key);
  if (typeof value !== "string") throw new TokenEncryptionError("Malformed encrypted value");
  const parts = value.split(":");
  if (parts.length !== 4) throw new TokenEncryptionError("Malformed encrypted value");
  if (parts[0] !== VERSION) throw new TokenEncryptionError("Unsupported encrypted value version");

  const iv = decodePart(parts[1], IV_BYTES);
  const tag = decodePart(parts[2], TAG_BYTES);
  const ciphertext = decodePart(parts[3]);

  try {
    const decipher = createDecipheriv("aes-256-gcm", k, iv, { authTagLength: TAG_BYTES });
    if (context !== undefined) decipher.setAAD(Buffer.from(context, "utf8"));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    // Wrong key/context or tampering: one generic message, nothing about why
    throw new TokenEncryptionError("Encrypted value could not be authenticated");
  }
}
