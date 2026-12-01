/**
 * First-administrator bootstrap: validation and safety rules, with no database
 * client and no process side effects, so it can be tested with fakes.
 *
 * The command (bootstrap-admin.ts) is run by hand, once, against a fresh
 * database. It creates exactly one ADMIN account and refuses to touch anything
 * that already exists. Passwords and hashes are never logged.
 */
import { registerSchema } from "../auth/auth.schemas.js";

export const BOOTSTRAP_ENV = {
  email: "BOOTSTRAP_ADMIN_EMAIL",
  password: "BOOTSTRAP_ADMIN_PASSWORD",
  firstName: "BOOTSTRAP_ADMIN_FIRST_NAME",
  lastName: "BOOTSTRAP_ADMIN_LAST_NAME",
} as const;

export interface BootstrapInput {
  email: string;
  password: string;
  firstName: string;
  lastName: string;
}

export type ParseResult = { ok: true; input: BootstrapInput } | { ok: false; errors: string[] };

/** The same field rules the public registration uses. */
const fieldsSchema = registerSchema.pick({ email: true, password: true, firstName: true, lastName: true });

const FIELD_TO_ENV: Record<keyof BootstrapInput, string> = {
  email: BOOTSTRAP_ENV.email,
  password: BOOTSTRAP_ENV.password,
  firstName: BOOTSTRAP_ENV.firstName,
  lastName: BOOTSTRAP_ENV.lastName,
};

const isBlank = (v: string | undefined) => v === undefined || v.trim() === "";

/**
 * Read and validate the bootstrap variables. Error messages name variables and
 * rules only, never values. The password is used exactly as given (no trimming);
 * the email is trimmed and lower-cased like registration does.
 */
export function parseBootstrapInput(env: Record<string, string | undefined>): ParseResult {
  const errors: string[] = [];
  for (const field of Object.keys(FIELD_TO_ENV) as Array<keyof BootstrapInput>) {
    if (isBlank(env[FIELD_TO_ENV[field]])) errors.push(`${FIELD_TO_ENV[field]} is required`);
  }
  if (errors.length > 0) return { ok: false, errors };

  const candidate = {
    email: env[BOOTSTRAP_ENV.email]!.trim().toLowerCase(),
    password: env[BOOTSTRAP_ENV.password]!,
    firstName: env[BOOTSTRAP_ENV.firstName]!.trim(),
    lastName: env[BOOTSTRAP_ENV.lastName]!.trim(),
  };
  const parsed = fieldsSchema.safeParse(candidate);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.map((i) => `${FIELD_TO_ENV[i.path[0] as keyof BootstrapInput] ?? "input"}: ${i.message}`),
    };
  }
  return { ok: true, input: parsed.data };
}

/** Operations available inside the single bootstrap transaction. */
export interface BootstrapTx {
  countAdmins(): Promise<number>;
  findUserByEmail(email: string): Promise<{ id: string } | null>;
  createAdmin(data: { email: string; passwordHash: string; firstName: string; lastName: string }): Promise<{ id: string }>;
}

export interface BootstrapStore {
  /** Runs `fn` atomically and serialized, so two concurrent runs cannot both create an admin. */
  transaction<T>(fn: (tx: BootstrapTx) => Promise<T>): Promise<T>;
  disconnect(): Promise<void>;
}

export interface BootstrapDeps {
  hash: (plaintext: string) => Promise<string>;
  store: BootstrapStore;
  log: (message: string) => void;
  error: (message: string) => void;
}

export type BootstrapErrorCode = "ADMIN_EXISTS" | "EMAIL_IN_USE";

export class BootstrapError extends Error {
  constructor(public readonly code: BootstrapErrorCode, message: string) {
    super(message);
    this.name = "BootstrapError";
  }
}

/**
 * Create the first administrator. Refuses when any ADMIN already exists, and
 * when the email belongs to any existing user (an existing account is never
 * overwritten, reset or promoted).
 */
export async function createFirstAdmin(deps: Pick<BootstrapDeps, "hash" | "store">, input: BootstrapInput): Promise<{ id: string }> {
  const passwordHash = await deps.hash(input.password);
  return deps.store.transaction(async (tx) => {
    if ((await tx.countAdmins()) > 0) {
      throw new BootstrapError("ADMIN_EXISTS", "An administrator account already exists. Nothing was changed.");
    }
    if (await tx.findUserByEmail(input.email)) {
      throw new BootstrapError("EMAIL_IN_USE", "A user with that email already exists. Nothing was changed; existing users are never modified or promoted.");
    }
    return tx.createAdmin({ email: input.email, passwordHash, firstName: input.firstName, lastName: input.lastName });
  });
}

/** Prisma error codes look like "P2002"; anything else is not worth printing. */
function safeErrorCode(error: unknown): string | null {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^P\d{4}$/.test(code) ? code : null;
}

/**
 * Run the whole command and return the process exit code (0 only when an
 * administrator was created). The store is always disconnected. Unexpected
 * errors are reported generically because database error text can contain
 * connection details or submitted values.
 */
export async function runBootstrap(env: Record<string, string | undefined>, deps: BootstrapDeps): Promise<number> {
  try {
    const parsed = parseBootstrapInput(env);
    if (!parsed.ok) {
      deps.error("Cannot create the administrator:");
      parsed.errors.forEach((e) => deps.error(`  - ${e}`));
      return 1;
    }
    try {
      const admin = await createFirstAdmin(deps, parsed.input);
      deps.log(`Administrator account created (id ${admin.id}).`);
      deps.log(`Now remove ${BOOTSTRAP_ENV.password} (and the other BOOTSTRAP_ADMIN_* variables) from the environment.`);
      return 0;
    } catch (error) {
      if (error instanceof BootstrapError) {
        deps.error(`Refused: ${error.message}`);
      } else {
        const code = safeErrorCode(error);
        deps.error(`Bootstrap failed; no administrator was created${code ? ` (database error ${code})` : ""}. Check the database connection and that migrations are applied.`);
      }
      return 1;
    }
  } finally {
    try {
      await deps.store.disconnect();
    } catch {
      // A failed disconnect must not mask the result or leak details.
    }
  }
}
