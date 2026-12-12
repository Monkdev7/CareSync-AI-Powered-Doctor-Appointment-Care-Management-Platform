import type { FastifyInstance, FastifyReply } from "fastify";
import { authenticate, requireRole } from "../auth/auth.middleware.js";
import { prisma } from "../db.js";
import { parseGoogleOAuthConfig, type GoogleOAuthConfig } from "../config/google-config.js";
import { consumeOAuthState } from "./oauth-state.js";
import { GoogleOAuthError, type FetchLike } from "./google-oauth.client.js";
import {
  startConnection,
  connectWithAuthorizationCode,
  getConnectionStatus,
  disconnectCalendar,
  CalendarConnectionError,
  type ConnectionDeps,
} from "./calendar-connection.service.js";

/** Test hooks. Production registers the plugin without options. */
export interface CalendarRoutesOptions {
  /** undefined: read from the environment; null: force "not configured". */
  googleConfig?: GoogleOAuthConfig | null;
  fetchImpl?: FetchLike;
  now?: () => Date;
  frontendUrl?: string;
}

type CallbackResult = "connected" | "denied" | "error";

/** Where the browser lands after the callback. Built only from trusted configuration and the stored role. */
function redirectPath(role: string | null): string {
  if (role === "PATIENT") return "/patient";
  if (role === "DOCTOR") return "/doctor";
  return "/";
}

function frontendBase(override?: string): string {
  const raw = (override ?? process.env.FRONTEND_URL ?? "").trim().replace(/\/+$/, "");
  if (raw) {
    try {
      const url = new URL(raw);
      if (url.protocol === "https:" || url.protocol === "http:") return raw;
    } catch { /* fall through */ }
    throw new Error("FRONTEND_URL is invalid");
  }
  if (process.env.NODE_ENV === "production") throw new Error("FRONTEND_URL is not configured");
  return "http://localhost:5173"; // local development default
}

const SAFE_GOOGLE_ERROR = /^[a-z_]{1,40}$/;

/**
 * Log line for a failed code exchange. Contains only the CareSync reason, Google's
 * HTTP status and Google's short error identifier (e.g. "invalid_client"): never
 * the code, state, verifier, tokens, client credentials or Google's description.
 */
export function describeCallbackFailure(error: unknown): string {
  const reason = error instanceof GoogleOAuthError || error instanceof CalendarConnectionError ? error.code : "unexpected";
  const parts = [reason];
  if (error instanceof GoogleOAuthError) {
    if (Number.isInteger(error.status) && error.status! >= 100 && error.status! <= 599) parts.push(`status=${error.status}`);
    if (typeof error.googleError === "string" && SAFE_GOOGLE_ERROR.test(error.googleError)) parts.push(`google_error=${error.googleError}`);
  }
  return `Calendar OAuth callback failed (${parts.join("; ")})`;
}

export async function calendarRoutes(app: FastifyInstance, opts: CalendarRoutesOptions = {}): Promise<void> {
  const resolveConfig = (): GoogleOAuthConfig | null => {
    if (opts.googleConfig !== undefined) return opts.googleConfig;
    const parsed = parseGoogleOAuthConfig();
    return parsed.ok ? parsed.config : null;
  };
  const depsFor = (config: GoogleOAuthConfig): ConnectionDeps => ({
    config,
    fetchImpl: opts.fetchImpl,
    now: opts.now ? opts.now() : undefined,
  });
  const notConfigured = (reply: FastifyReply) =>
    reply.status(503).send({ error: { code: "CALENDAR_NOT_CONFIGURED", message: "Google Calendar integration is not configured" } });

  // GET /api/calendar/connect — returns Google's consent URL for the signed-in user
  app.get(
    "/api/calendar/connect",
    { preHandler: [authenticate, requireRole("PATIENT", "DOCTOR")] },
    async (request, reply) => {
      const config = resolveConfig();
      if (!config) return notConfigured(reply);
      try {
        const url = await startConnection(request.user!.id, depsFor(config));
        return reply.status(200).send({ data: { url } });
      } catch {
        request.log.error("Failed to start Google Calendar connection");
        return reply.status(500).send({ error: { code: "INTERNAL_ERROR", message: "Failed to start Google Calendar connection" } });
      }
    }
  );

  // GET /api/calendar/oauth/callback — Google redirects the browser here.
  // The ONLY unauthenticated calendar route: the one-time state identifies the user.
  app.get("/api/calendar/oauth/callback", async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    const state = typeof query.state === "string" ? query.state : "";
    const code = typeof query.code === "string" ? query.code : "";
    const googleError = typeof query.error === "string" && query.error.length > 0;

    let base: string;
    try {
      base = frontendBase(opts.frontendUrl);
    } catch {
      request.log.error("Calendar OAuth callback cannot redirect: frontend URL is not configured");
      return reply.status(500).send({ error: { code: "INTERNAL_ERROR", message: "Callback is not configured" } });
    }

    // Keep the one-time code and state out of caches and Referer headers
    reply.header("Cache-Control", "no-store").header("Referrer-Policy", "no-referrer");
    const go = (role: string | null, result: CallbackResult) => reply.redirect(`${base}${redirectPath(role)}?calendar=${result}`, 302);

    const config = resolveConfig();
    if (!config) return go(null, "error");

    // 1. Validate and consume the state first. Unknown, expired, tampered and replayed states stop here.
    let consumed: { userId: string; codeVerifier: string };
    try {
      consumed = await consumeOAuthState(state, { now: opts.now ? opts.now() : undefined, key: config.encryptionKey });
    } catch {
      request.log.warn("Calendar OAuth callback rejected: invalid state");
      return go(null, "error");
    }

    const user = await prisma.user.findUnique({ where: { id: consumed.userId }, select: { role: true, isActive: true } });
    // Only patients and doctors can own a calendar connection (same rule as /connect)
    const role = user?.isActive && (user.role === "PATIENT" || user.role === "DOCTOR") ? user.role : null;

    // 2. The user declined (access_denied) or Google reported an error: nothing is exchanged
    if (googleError) return go(role, String(query.error) === "access_denied" ? "denied" : "error");
    if (!role || !code) return go(role, "error");

    // 3. Exchange the code only now. A failure consumes the state: the user must start again.
    try {
      await connectWithAuthorizationCode(consumed.userId, code, consumed.codeVerifier, depsFor(config));
      return go(role, "connected");
    } catch (error) {
      request.log.warn(describeCallbackFailure(error));
      return go(role, "error");
    }
  });

  // GET /api/calendar/connection — token-free status
  app.get(
    "/api/calendar/connection",
    { preHandler: [authenticate, requireRole("PATIENT", "DOCTOR")] },
    async (request, reply) => {
      const status = await getConnectionStatus(request.user!.id);
      return reply.status(200).send({ data: status });
    }
  );

  // DELETE /api/calendar/connection — revoke at Google (best effort) and remove local credentials
  app.delete(
    "/api/calendar/connection",
    { preHandler: [authenticate, requireRole("PATIENT", "DOCTOR")] },
    async (request, reply) => {
      const config = resolveConfig();
      try {
        if (!config) {
          // Not configured: nothing can be revoked, but local credentials can still be removed
          await prisma.calendarConnection.deleteMany({ where: { userId: request.user!.id } });
          return reply.status(200).send({ data: { disconnected: true } });
        }
        await disconnectCalendar(request.user!.id, depsFor(config));
        return reply.status(200).send({ data: { disconnected: true } });
      } catch {
        request.log.error("Failed to disconnect Google Calendar");
        return reply.status(500).send({ error: { code: "INTERNAL_ERROR", message: "Failed to disconnect Google Calendar" } });
      }
    }
  );
}
