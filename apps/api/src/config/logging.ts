import type { FastifyRequest } from "fastify";

/** Path of a request URL without query string or fragment. */
export function urlPath(url: string | undefined): string {
  return typeof url === "string" ? url.split(/[?#]/, 1)[0] : "";
}

/**
 * Request serializer for the Fastify logger. Query strings are never logged: the
 * Google Calendar OAuth callback carries the authorization code and the OAuth
 * state in its query, and other routes need only their path in logs.
 */
export function serializeRequest(req: FastifyRequest) {
  return {
    method: req.method,
    url: urlPath(req.url),
    host: req.headers?.host,
    remoteAddress: req.ip,
  };
}
