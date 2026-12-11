import { z } from "zod";

/**
 * Output schemas for the two summary workflows. Shared by the summary services
 * (which validate before storing) and by providers that validate their own output
 * (Gemini). Kept in a dependency-free module so providers can import it without
 * an import cycle through llm.service.ts.
 */
const normalise = (q: string) => q.trim().toLowerCase().replace(/\s+/g, " ");

/** Expected structured output from the LLM for pre-visit summaries. */
export const PreVisitSummarySchema = z.object({
  urgencyLevel: z.enum(["LOW", "MEDIUM", "HIGH"]),
  chiefComplaint: z.string().trim().min(5).max(500),
  suggestedQuestions: z
    .array(z.string().trim().min(5).max(300))
    .length(3)
    .refine((qs) => new Set(qs.map(normalise)).size === 3, { message: "suggestedQuestions must be 3 different questions" }),
});

export const PostVisitSummarySchema = z.object({
  patientExplanation: z.string().trim().min(10).max(1000),
  medicationSchedule: z.string().trim().min(5).max(500),
  followUpSteps: z.string().trim().min(5).max(500),
});
