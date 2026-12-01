/**
 * Google Calendar connection logic (no React, no browser globals), so it can be
 * tested directly. The UI lives in CalendarConnectionView / CalendarConnection.
 *
 * Only token-free backend responses are used: the status endpoint never returns
 * credentials and the connect endpoint returns only Google's consent URL.
 */

export interface ApiResult {
  data: any;
  error: { code?: string; message?: string } | null;
}

/** The subset of the shared API client (src/api.ts) used here. */
export interface CalendarApi {
  get(url: string, token?: string | null): Promise<ApiResult>;
  delete(url: string, token?: string | null): Promise<ApiResult>;
}

export interface ConnectionStatus {
  /** Google Calendar is linked and usable. */
  connected: boolean;
  /** A link exists but Google access was revoked or expired: the user must connect again. */
  needsReconnect: boolean;
}

export type Notice = { type: "success" | "error"; text: string };

export const STATUS_URL = "/api/calendar/connection";
export const CONNECT_URL = "/api/calendar/connect";

const GENERIC_ERROR = "Something went wrong. Please try again.";

function errorText(result: ApiResult, fallback: string): string {
  const message = result.error?.message;
  return typeof message === "string" && message.trim() ? message : fallback;
}

/** Interpret the GET /api/calendar/connection payload; null when it is not the expected shape. */
export function parseStatus(data: unknown): ConnectionStatus | null {
  if (!data || typeof data !== "object") return null;
  const d = data as { connected?: unknown; isConnected?: unknown };
  const isConnected = d.isConnected === true;
  return { connected: isConnected, needsReconnect: d.connected === true && !isConnected };
}

/** Only Google's HTTPS consent page is an acceptable redirect target. */
export function isSafeGoogleUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname === "accounts.google.com";
  } catch {
    return false;
  }
}

export type StatusResult = { ok: true; status: ConnectionStatus } | { ok: false; message: string };

export async function fetchStatus(api: CalendarApi, token: string | null): Promise<StatusResult> {
  try {
    const res = await api.get(STATUS_URL, token);
    if (res.error) return { ok: false, message: errorText(res, "Could not load Google Calendar status.") };
    const status = parseStatus(res.data);
    if (!status) return { ok: false, message: "Could not load Google Calendar status." };
    return { ok: true, status };
  } catch {
    return { ok: false, message: "Could not reach the server. Please try again." };
  }
}

export type ConnectResult = { ok: true } | { ok: false; message: string };

/** Ask the backend for Google's consent URL and hand it to `redirect`. */
export async function connectFlow(
  api: CalendarApi,
  token: string | null,
  redirect: (url: string) => void
): Promise<ConnectResult> {
  try {
    const res = await api.get(CONNECT_URL, token);
    if (res.error) return { ok: false, message: errorText(res, "Could not start the Google connection.") };
    const url = res.data?.url;
    if (!isSafeGoogleUrl(url)) return { ok: false, message: "Google returned an unexpected response. Please try again." };
    redirect(url);
    return { ok: true };
  } catch {
    return { ok: false, message: "Could not reach the server. Please try again." };
  }
}

export type DisconnectResult =
  | { ok: true; status: ConnectionStatus | null }
  | { ok: false; cancelled?: boolean; message: string };

export const DISCONNECT_CONFIRMATION =
  "Disconnect Google Calendar? Your appointments will no longer be added to or updated in your calendar.";

/** Confirm, delete the connection, then refresh the status. */
export async function disconnectFlow(
  api: CalendarApi,
  token: string | null,
  confirm: (message: string) => boolean
): Promise<DisconnectResult> {
  if (!confirm(DISCONNECT_CONFIRMATION)) return { ok: false, cancelled: true, message: "" };
  try {
    const res = await api.delete(STATUS_URL, token);
    if (res.error) return { ok: false, message: errorText(res, "Could not disconnect Google Calendar.") };
  } catch {
    return { ok: false, message: "Could not reach the server. Please try again." };
  }
  const refreshed = await fetchStatus(api, token);
  return { ok: true, status: refreshed.ok ? refreshed.status : null };
}

/** Message for the `?calendar=` result the OAuth callback redirects back with. */
export function noticeFromSearch(search: string): Notice | null {
  const value = new URLSearchParams(search).get("calendar");
  if (value === "connected") return { type: "success", text: "Google Calendar connected." };
  if (value === "denied") return { type: "error", text: "Google Calendar access was not granted." };
  if (value === "error") return { type: "error", text: "Google Calendar could not be connected. Please try again." };
  return null;
}

export { GENERIC_ERROR };
