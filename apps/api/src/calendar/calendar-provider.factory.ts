/**
 * Per-user calendar provider resolution for the synchronization workers.
 *
 * Every CalendarEvent belongs to a user (CalendarEvent.userId): the patient's
 * event goes to the patient's Google account and the doctor's event to the
 * doctor's. A worker pass asks the resolver for each event's user, so one pass
 * can serve many different Google accounts.
 *
 * Which provider is used:
 * - A provider injected with setCalendarProvider (tests): used for everyone.
 * - Google configured: each connected user's own Google account. Users without
 *   a usable connection are SKIPPED: their events stay pending and no attempt
 *   is consumed. The mock is never used for them.
 * - Google not configured, development/test: the mock provider.
 * - Google not configured, production: nothing is synchronized (events stay
 *   pending) and a sanitized warning is logged. Fake providers never mark
 *   production events as synced.
 */
import { prisma } from "../db.js";
import { parseGoogleOAuthConfig, type GoogleOAuthConfig } from "../config/google-config.js";
import { TokenEncryptionError } from "./token-encryption.js";
import { getCalendarProvider, getInjectedCalendarProvider, type CalendarProvider } from "./calendar.provider.js";
import { GoogleCalendarProvider } from "./google.provider.js";
import { getValidAccessToken, refreshConnectionTokens, CalendarConnectionError, type ConnectionDeps } from "./calendar-connection.service.js";
import type { FetchLike } from "./google-oauth.client.js";

export type SkipReason = "not_connected" | "reauthorization_required" | "not_configured" | "credentials_unreadable";

export type ProviderResolution =
  | { kind: "ready"; provider: CalendarProvider }
  | { kind: "skip"; reason: SkipReason } // leave the event pending, consume no attempt
  | { kind: "error"; error: unknown }; // temporary problem preparing the provider: counts as a failed attempt

export interface ProviderResolver {
  /** User ids this resolver can serve right now, or null when it can serve everyone. */
  serviceableUserIds(): Promise<string[] | null>;
  resolve(userId: string): Promise<ProviderResolution>;
}

/** One provider for every user (injected test provider or the mock). */
export function createStaticProviderResolver(provider: CalendarProvider): ProviderResolver {
  return {
    serviceableUserIds: async () => null,
    resolve: async () => ({ kind: "ready", provider }),
  };
}

export interface GoogleResolverOptions {
  config: GoogleOAuthConfig;
  fetchImpl?: FetchLike;
  /** Current instant; a function so long-running workers always see fresh time. */
  now?: () => Date;
  timeZone?: string;
}

/** Resolve each user's own Google account (token refreshed when it expires within 60 seconds). */
export function createGoogleProviderResolver(options: GoogleResolverOptions): ProviderResolver {
  const depsNow = (): ConnectionDeps => ({ config: options.config, fetchImpl: options.fetchImpl, now: options.now?.() });

  return {
    async serviceableUserIds() {
      const rows = await prisma.calendarConnection.findMany({ where: { isConnected: true }, select: { userId: true } });
      return rows.map((r) => r.userId);
    },

    async resolve(userId) {
      let accessToken: string;
      try {
        accessToken = await getValidAccessToken(userId, depsNow());
      } catch (error) {
        if (error instanceof CalendarConnectionError) {
          // invalid_grant already marked the connection disconnected inside the service
          return { kind: "skip", reason: error.code === "reauthorization_required" ? "reauthorization_required" : "not_connected" };
        }
        if (error instanceof TokenEncryptionError) return { kind: "skip", reason: "credentials_unreadable" };
        return { kind: "error", error }; // e.g. a network failure while refreshing: the user stays connected
      }

      return {
        kind: "ready",
        provider: new GoogleCalendarProvider(accessToken, "primary", {
          fetchImpl: options.fetchImpl,
          timeZone: options.timeZone,
          refreshAccessToken: () => refreshConnectionTokens(userId, depsNow(), { force: true }),
        }),
      };
    },
  };
}

let lastUnconfiguredWarning = 0;
const WARNING_INTERVAL_MS = 10 * 60_000;

/** Production without a usable Google configuration: serve nobody and say so (rarely). */
function createUnconfiguredProductionResolver(): ProviderResolver {
  return {
    async serviceableUserIds() {
      const now = Date.now();
      if (now - lastUnconfiguredWarning >= WARNING_INTERVAL_MS) {
        lastUnconfiguredWarning = now;
        console.warn("[calendar-sync] Google Calendar is not configured in production; calendar events stay pending");
      }
      return [];
    },
    resolve: async () => ({ kind: "skip", reason: "not_configured" }),
  };
}

/** The resolver the scheduled job uses (see the rules at the top of this file). */
export function createDefaultProviderResolver(env: Record<string, string | undefined> = process.env): ProviderResolver {
  const injected = getInjectedCalendarProvider();
  if (injected) return createStaticProviderResolver(injected);

  const google = parseGoogleOAuthConfig(env);
  if (google.ok && google.config) return createGoogleProviderResolver({ config: google.config, now: () => new Date() });

  if ((env.NODE_ENV ?? "development") === "production") return createUnconfiguredProductionResolver();
  return createStaticProviderResolver(getCalendarProvider());
}
