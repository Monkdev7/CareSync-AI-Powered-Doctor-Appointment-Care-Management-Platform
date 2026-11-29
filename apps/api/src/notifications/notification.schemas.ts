import { z } from "zod";

export const listNotificationsQuerySchema = z.object({
  limit: z.coerce.number().int("limit must be an integer").min(1, "limit must be at least 1").max(100, "limit must be at most 100").default(50),
  offset: z.coerce.number().int("offset must be an integer").min(0, "offset must be at least 0").default(0),
  unread: z
    .enum(["true", "false"], { errorMap: () => ({ message: "unread must be true or false" }) })
    .default("false")
    .transform((v) => v === "true"),
});

export type ListNotificationsQuery = z.infer<typeof listNotificationsQuerySchema>;
