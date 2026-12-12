/**
 * CORS regression: browser preflights from the configured web origin must allow
 * PUT, PATCH and DELETE (not only the @fastify/cors defaults GET, HEAD, POST).
 *
 * Run: pnpm --filter @healthcare/api test:cors
 *
 * No database and no network: a bare Fastify app registers the API's CORS options
 * and receives injected requests.
 */
import Fastify from "fastify";
import cors from "@fastify/cors";
import { corsOptions, CORS_METHODS } from "../src/config/cors.js";

let passed = 0;
let failed = 0;
const failures: string[] = [];
function assert(condition: boolean, message: string) {
  if (condition) { console.log(`  ✅ ${message}`); passed++; } else { console.error(`  ❌ ${message}`); failed++; failures.push(message); }
}

const FRONTEND = "https://caresync-web.example.com";

async function buildApp(frontendUrl: string | undefined) {
  const app = Fastify({ logger: false });
  await app.register(cors, corsOptions(frontendUrl));
  const ok = async () => ({ data: { ok: true } });
  app.get("/api/doctors/:id/working-hours", ok);
  app.put("/api/doctors/:id/working-hours", ok);
  app.patch("/api/doctors/:id", ok);
  app.patch("/api/notifications/:id/read", ok);
  app.delete("/api/calendar/connection", ok);
  app.post("/api/specialisations", ok);
  await app.ready();
  return app;
}

const preflight = (app: Awaited<ReturnType<typeof buildApp>>, url: string, method: string, origin = FRONTEND) =>
  app.inject({
    method: "OPTIONS",
    url,
    headers: {
      origin,
      "access-control-request-method": method,
      "access-control-request-headers": "authorization,content-type",
    },
  });

const allowedMethods = (h: unknown) => String(h ?? "").split(",").map((m) => m.trim().toUpperCase()).filter(Boolean);

async function run() {
  console.log("\n🧪 Preflight from the configured frontend origin");
  const app = await buildApp(FRONTEND);
  const cases: Array<[string, string]> = [
    ["PUT", "/api/doctors/11111111-1111-4111-8111-111111111111/working-hours"],
    ["PATCH", "/api/doctors/11111111-1111-4111-8111-111111111111"],
    ["PATCH", "/api/notifications/22222222-2222-4222-8222-222222222222/read"],
    ["DELETE", "/api/calendar/connection"],
    ["POST", "/api/specialisations"],
  ];
  for (const [method, url] of cases) {
    const res = await preflight(app, url, method);
    const methods = allowedMethods(res.headers["access-control-allow-methods"]);
    assert(res.statusCode === 204, `${method} preflight answered 204 (got ${res.statusCode})`);
    assert(methods.includes(method), `${method} is in Access-Control-Allow-Methods`);
    assert(res.headers["access-control-allow-origin"] === FRONTEND, `${method} preflight echoes the configured origin (no wildcard)`);
    assert(res.headers["access-control-allow-credentials"] === "true", `${method} preflight allows credentials`);
    assert(/authorization/i.test(String(res.headers["access-control-allow-headers"] ?? "")), `${method} preflight allows the Authorization header`);
  }
  {
    const res = await preflight(app, cases[0][1], "PUT");
    const methods = allowedMethods(res.headers["access-control-allow-methods"]);
    assert(JSON.stringify(methods) === JSON.stringify(CORS_METHODS), `allowed methods are exactly ${CORS_METHODS.join(", ")}`);
  }

  console.log("\n🧪 Actual cross-origin request");
  {
    const res = await app.inject({ method: "PUT", url: cases[0][1], headers: { origin: FRONTEND, "content-type": "application/json" }, payload: { hours: [] } });
    assert(res.statusCode === 200 && res.headers["access-control-allow-origin"] === FRONTEND, "PUT response carries Access-Control-Allow-Origin for the frontend");
  }

  console.log("\n🧪 Origin restriction preserved");
  {
    const res = await preflight(app, cases[0][1], "PUT", "https://evil.example.org");
    assert(res.headers["access-control-allow-origin"] !== "https://evil.example.org" && res.headers["access-control-allow-origin"] !== "*", "another origin is not allowed");
  }
  await app.close();

  console.log("\n🧪 Without FRONTEND_URL (development behaviour unchanged)");
  {
    const dev = await buildApp(undefined);
    const res = await preflight(dev, cases[0][1], "PUT", "http://localhost:5173");
    assert(res.headers["access-control-allow-origin"] === "http://localhost:5173", "origin is reflected when FRONTEND_URL is unset (as before)");
    assert(allowedMethods(res.headers["access-control-allow-methods"]).includes("PUT"), "PUT allowed in development too");
    await dev.close();
  }

  console.log(`\n${"═".repeat(60)}`);
  console.log(`  Results: ${passed} passed, ${failed} failed`);
  console.log("═".repeat(60));
  if (failed > 0) { console.error("Failures:\n- " + failures.join("\n- ")); process.exit(1); }
}

run().catch((e) => { console.error(e); process.exit(1); });
