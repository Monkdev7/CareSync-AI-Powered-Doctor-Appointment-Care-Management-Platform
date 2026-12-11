import { z } from "zod";
import { googleShape, validateGoogleConfig } from "./google-config.js";

/**
 * SMTP-related variables, shared by the full environment schema and by the
 * email sender's own (narrower) validation. Provider-independent.
 */
const smtpShape = {
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().optional(),
  SMTP_SECURE: z
    .string()
    .transform((v) => v === "true")
    .optional(),
  SMTP_USER: z.string().optional(),
  SMTP_PASSWORD: z.string().optional(),
  EMAIL_FROM: z.string().default("noreply@healthcare-app.com"),
};

/**
 * When SMTP_HOST is configured, SMTP_USER and SMTP_PASSWORD must be provided
 * together, or both omitted (unauthenticated SMTP). Messages name the variables
 * only; secret values are never included.
 */
function validateSmtpAuth(
  v: { SMTP_HOST?: string; SMTP_USER?: string; SMTP_PASSWORD?: string },
  ctx: z.RefinementCtx
): void {
  if (!v.SMTP_HOST?.trim()) return;
  const hasUser = !!v.SMTP_USER;
  const hasPassword = !!v.SMTP_PASSWORD;
  if (hasUser && !hasPassword) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["SMTP_PASSWORD"], message: "SMTP_PASSWORD is required when SMTP_USER is set" });
  } else if (!hasUser && hasPassword) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["SMTP_USER"], message: "SMTP_USER is required when SMTP_PASSWORD is set" });
  }
}

const smtpSchema = z.object(smtpShape).superRefine(validateSmtpAuth);

/** Validated SMTP settings used to build the real email transport. */
export interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  user?: string;
  password?: string;
  from: string;
}

export type SmtpConfigResult =
  | { ok: true; config: SmtpConfig | null } // null: SMTP_HOST not configured
  | { ok: false; errors: string[] };

/**
 * Validate only the SMTP variables from the given environment. Never exits the
 * process and never includes values in its error messages.
 */
export function parseSmtpConfig(raw: Record<string, string | undefined> = process.env): SmtpConfigResult {
  const result = smtpSchema.safeParse(raw);
  if (!result.success) {
    return { ok: false, errors: result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) };
  }
  const v = result.data;
  const host = v.SMTP_HOST?.trim();
  if (!host) return { ok: true, config: null };
  return {
    ok: true,
    config: {
      host,
      port: v.SMTP_PORT || 587,
      secure: v.SMTP_SECURE ?? false,
      ...(v.SMTP_USER && v.SMTP_PASSWORD ? { user: v.SMTP_USER, password: v.SMTP_PASSWORD } : {}),
      from: v.EMAIL_FROM,
    },
  };
}

/**
 * Environment variable schema.
 * Only DATABASE_URL and PORT are required for Milestone 1.
 * Other variables are optional until their respective milestones.
 */
const envSchema = z.object({
  // Application
  NODE_ENV: z
    .enum(["development", "production", "test"])
    .default("development"),
  PORT: z.coerce.number().default(3000),
  FRONTEND_URL: z.string().optional(),

  // Database (required)
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),

  // Auth
  JWT_SECRET: z.string().min(16, "JWT_SECRET must be at least 16 characters"),
  JWT_EXPIRES_IN: z.string().default("24h"),
  BCRYPT_ROUNDS: z.coerce.number().default(12),

  // Email: EMAIL_PROVIDER selects "mock", "smtp", "resend" or "gmail" (unset keeps the
  // legacy rule: SMTP when SMTP_HOST is set). See notifications/email.sender.ts.
  EMAIL_PROVIDER: z
    .string()
    .trim()
    .toLowerCase()
    .pipe(z.enum(["mock", "smtp", "resend", "gmail"], { errorMap: () => ({ message: "EMAIL_PROVIDER must be one of: mock, smtp, resend, gmail" }) }))
    .optional(),
  RESEND_API_KEY: z.string().optional(),
  // Gmail API sender: one dedicated account, scope gmail.send only. Not the
  // per-user Google Calendar OAuth (GOOGLE_* variables), which stays separate.
  GMAIL_CLIENT_ID: z.string().optional(),
  GMAIL_CLIENT_SECRET: z.string().optional(),
  GMAIL_REFRESH_TOKEN: z.string().optional(),
  ...smtpShape,

  // LLM: "mock" (development default), "openai" or "gemini". Other values are
  // rejected; see llm/llm.service.ts resolveLLMConfig for the full rules (production
  // must set LLM_PROVIDER explicitly; "openai" needs LLM_API_KEY; "gemini" needs
  // GEMINI_API_KEY, GEMINI_SYNTHETIC_DATA_ONLY=true and GEMINI_ALLOWED_PATIENT_IDS).
  LLM_PROVIDER: z.enum(["openai", "mock", "gemini"], { errorMap: () => ({ message: 'LLM_PROVIDER must be "openai", "gemini" or "mock"' }) }).default("mock"),
  LLM_MODEL: z.string().default("gpt-4o-mini"),
  LLM_API_KEY: z.string().optional(),
  LLM_TIMEOUT_MS: z.coerce.number().default(30000),
  LLM_MAX_RETRIES: z.coerce.number().int().min(0).max(5).default(2),
  // Gemini (synthetic test data only; UUID and model checks in resolveLLMConfig)
  GEMINI_API_KEY: z.string().optional(),
  GEMINI_MODEL: z.string().default("gemini-3.1-flash-lite"),
  GEMINI_SYNTHETIC_DATA_ONLY: z.string().default("false"),
  GEMINI_ALLOWED_PATIENT_IDS: z.string().optional(),

  // Google Calendar: optional, but all four are required once any is set (see google-config.ts)
  ...googleShape,

  // Booking
  SLOT_HOLD_DURATION_MINUTES: z.coerce.number().default(5),
  DEFAULT_CONSULTATION_DURATION_MIN: z.coerce.number().default(30),

  // Background jobs: "in-process" (default, API timers in production) or
  // "external" (no API timers; a scheduler runs `jobs:run-once`)
  BACKGROUND_JOBS_MODE: z
    .string()
    .trim()
    .toLowerCase()
    .pipe(z.enum(["in-process", "external"], { errorMap: () => ({ message: 'BACKGROUND_JOBS_MODE must be "in-process" or "external"' }) }))
    .optional(),

  // Notifications
  // Clinic time zone label shown in emails (IANA name). Invalid values fall back
  // to Asia/Kolkata at use time instead of failing startup.
  CLINIC_TIME_ZONE: z.string().optional(),
  NOTIFICATION_MAX_RETRIES: z.coerce.number().default(3),
  APPOINTMENT_REMINDER_HOURS_BEFORE: z.coerce.number().default(24),
}).superRefine(validateSmtpAuth).superRefine(validateGoogleConfig).superRefine((env, ctx) => {
  // Messages name the variables only; secret values are never included.
  if (env.EMAIL_PROVIDER === "resend" && !env.RESEND_API_KEY?.trim()) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["RESEND_API_KEY"], message: 'RESEND_API_KEY is required when EMAIL_PROVIDER is "resend"' });
  }
  if (env.EMAIL_PROVIDER === "gmail") {
    for (const name of ["GMAIL_CLIENT_ID", "GMAIL_CLIENT_SECRET", "GMAIL_REFRESH_TOKEN"] as const) {
      if (!env[name]?.trim()) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [name], message: `${name} is required when EMAIL_PROVIDER is "gmail"` });
    }
    const addr = /<([^>]+)>\s*$/.exec(env.EMAIL_FROM)?.[1] ?? env.EMAIL_FROM;
    if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(addr.trim())) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["EMAIL_FROM"], message: 'EMAIL_FROM must be a valid email address when EMAIL_PROVIDER is "gmail"' });
    }
  }
  if (env.EMAIL_PROVIDER === "smtp" && !env.SMTP_HOST?.trim()) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["SMTP_HOST"], message: 'SMTP_HOST is required when EMAIL_PROVIDER is "smtp"' });
  }
  if (env.EMAIL_PROVIDER === "mock" && env.NODE_ENV === "production") {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["EMAIL_PROVIDER"], message: 'EMAIL_PROVIDER=mock is not allowed in production' });
  }
  if (env.LLM_PROVIDER === "openai" && !env.LLM_API_KEY?.trim()) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["LLM_API_KEY"], message: 'LLM_API_KEY is required when LLM_PROVIDER is "openai"' });
  }
  if (env.LLM_PROVIDER === "gemini") {
    if (!env.GEMINI_API_KEY?.trim()) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["GEMINI_API_KEY"], message: 'GEMINI_API_KEY is required when LLM_PROVIDER is "gemini"' });
    }
    if (env.GEMINI_SYNTHETIC_DATA_ONLY.trim().toLowerCase() !== "true") {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["GEMINI_SYNTHETIC_DATA_ONLY"], message: 'GEMINI_SYNTHETIC_DATA_ONLY must be "true" when LLM_PROVIDER is "gemini" (synthetic test data only)' });
    }
    if (!env.GEMINI_ALLOWED_PATIENT_IDS?.trim()) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["GEMINI_ALLOWED_PATIENT_IDS"], message: 'GEMINI_ALLOWED_PATIENT_IDS is required when LLM_PROVIDER is "gemini"' });
    }
  }
});

export type Env = z.infer<typeof envSchema>;

/** Validate a raw environment without exiting the process (used by tests). */
export function parseEnv(raw: Record<string, string | undefined>) {
  return envSchema.safeParse(raw);
}

export function loadEnv(): Env {
  const result = envSchema.safeParse(process.env);

  if (!result.success) {
    const formatted = result.error.format();
    console.error("❌ Environment validation failed:");
    console.error(JSON.stringify(formatted, null, 2));
    process.exit(1);
  }

  return result.data;
}
