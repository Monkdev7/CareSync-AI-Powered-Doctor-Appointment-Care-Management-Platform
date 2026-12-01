import type { FastifyInstance } from "fastify";
import { authenticate, requireRole } from "../auth/auth.middleware.js";
import { listPatientMedications } from "./medication.service.js";

export async function medicationRoutes(app: FastifyInstance): Promise<void> {
  // GET /api/medications — the authenticated patient's own medications.
  // No patient id is accepted from the request: the id always comes from the session.
  app.get(
    "/api/medications",
    { preHandler: [authenticate, requireRole("PATIENT")] },
    async (request, reply) => {
      try {
        const data = await listPatientMedications(request.user!.id);
        return reply.status(200).send({ data });
      } catch (error) {
        request.log.error(error, "Failed to list medications");
        return reply.status(500).send({ error: { code: "INTERNAL_ERROR", message: "Failed to load medications" } });
      }
    }
  );
}
