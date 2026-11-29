import type { FastifyInstance } from "fastify";
import { authenticate } from "../auth/auth.middleware.js";
import { AppError } from "../appointments/appointment.service.js";
import { listNotificationsQuerySchema } from "./notification.schemas.js";
import { listNotifications, countUnreadNotifications, markNotificationRead } from "./notification.service.js";

export async function notificationRoutes(app: FastifyInstance): Promise<void> {
  // GET /api/notifications — the authenticated user's own notifications
  app.get(
    "/api/notifications",
    { preHandler: [authenticate] },
    async (request, reply) => {
      const parsed = listNotificationsQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        return reply.status(400).send({
          error: {
            code: "VALIDATION_ERROR",
            message: "Invalid query parameters",
            details: parsed.error.issues.map((i) => ({
              field: i.path.join("."),
              message: i.message,
            })),
          },
        });
      }
      const notifications = await listNotifications(request.user!.id, parsed.data);
      return reply.status(200).send({ data: notifications });
    }
  );

  // GET /api/notifications/unread-count — own unread count
  app.get(
    "/api/notifications/unread-count",
    { preHandler: [authenticate] },
    async (request, reply) => {
      const count = await countUnreadNotifications(request.user!.id);
      return reply.status(200).send({ data: { count } });
    }
  );

  // PATCH /api/notifications/:id/read — mark own notification as read (idempotent)
  app.patch(
    "/api/notifications/:id/read",
    { preHandler: [authenticate] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      try {
        const notification = await markNotificationRead(request.user!.id, id);
        return reply.status(200).send({ data: notification });
      } catch (error: any) {
        if (error instanceof AppError) {
          return reply.status(error.statusCode).send({
            error: { code: error.code, message: error.message },
          });
        }
        request.log.error(error, "Failed to mark notification as read");
        return reply.status(500).send({
          error: { code: "INTERNAL_ERROR", message: "Failed to mark notification as read" },
        });
      }
    }
  );
}
