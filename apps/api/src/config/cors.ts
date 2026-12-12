import type { FastifyCorsOptions } from "@fastify/cors";

/**
 * HTTP methods the browser may use cross-origin. @fastify/cors (v10+) only allows
 * GET, HEAD and POST by default, which made the browser reject the preflight for
 * every PUT, PATCH and DELETE call from the separately hosted web app.
 */
export const CORS_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"];

/** CORS options for the API: the configured web origin (FRONTEND_URL), with credentials. */
export function corsOptions(frontendUrl: string | undefined): FastifyCorsOptions {
  return {
    origin: frontendUrl || true,
    credentials: true,
    methods: CORS_METHODS,
  };
}
