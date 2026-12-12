import Fastify from "fastify";
import cors from "@fastify/cors";
import { loadEnv } from "./config/env.js";
import { corsOptions } from "./config/cors.js";
import { serializeRequest } from "./config/logging.js";
import { authRoutes } from "./auth/auth.routes.js";
import { userRoutes } from "./users/user.routes.js";
import { specialisationRoutes } from "./specialisations/specialisation.routes.js";
import { doctorRoutes } from "./doctors/doctor.routes.js";
import { appointmentRoutes } from "./appointments/appointment.routes.js";
import { visitRoutes } from "./visits/visit.routes.js";
import { leaveRoutes } from "./leaves/leave.routes.js";
import { notificationRoutes } from "./notifications/notification.routes.js";
import { calendarRoutes } from "./calendar/calendar.routes.js";
import { medicationRoutes } from "./medications/medication.routes.js";
import { startJobs } from "./jobs/index.js";
import { resolveLLMConfig } from "./llm/llm.service.js";
import { shouldStartInProcessJobs } from "./jobs/schedule-mode.js";

const env = loadEnv();

// Fail fast on an invalid LLM configuration instead of discovering it on the
// first booking (and never silently running the mock in its place).
try {
  resolveLLMConfig();
} catch (err) {
  console.error(`❌ ${(err as Error).message}`);
  process.exit(1);
}

const app = Fastify({
  logger: {
    level: env.NODE_ENV === "production" ? "info" : "debug",
    // Request URLs are logged without their query string (OAuth code and state).
    serializers: { req: serializeRequest },
  },
});

// CORS (see config/cors.ts: explicit methods, so PUT/PATCH/DELETE pass the browser preflight)
app.register(cors, corsOptions(env.FRONTEND_URL));

// Health check
app.get("/health", async () => {
  return { status: "ok", timestamp: new Date().toISOString() };
});

// Register route modules
app.register(authRoutes);
app.register(userRoutes);
app.register(specialisationRoutes);
app.register(doctorRoutes);
app.register(appointmentRoutes);
app.register(visitRoutes);
app.register(leaveRoutes);
app.register(notificationRoutes);
app.register(calendarRoutes);
app.register(medicationRoutes);

async function start() {
  try {
    await app.listen({ port: env.PORT, host: "0.0.0.0" });
    console.log(`🏥 Healthcare API running on port ${env.PORT}`);

    // Start background jobs in production, unless an external scheduler runs
    // them (BACKGROUND_JOBS_MODE=external; see jobs/run-once.ts)
    if (shouldStartInProcessJobs(env)) {
      startJobs(30_000);
    } else if (env.NODE_ENV === "production") {
      console.log("[jobs] BACKGROUND_JOBS_MODE=external: in-process job timers not started");
    }
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }
}

start();

export { app };
