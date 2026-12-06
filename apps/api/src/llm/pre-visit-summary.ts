import { z } from "zod";
import { prisma } from "../db.js";
import { getLLMProvider } from "./llm.service.js";
import { PRE_VISIT_SYSTEM, buildPreVisitPrompt } from "./prompts.js";

const normalise = (q: string) => q.trim().toLowerCase().replace(/\s+/g, " ");

/**
 * Expected structured output from the LLM for pre-visit summaries.
 */
export const PreVisitSummarySchema = z.object({
  urgencyLevel: z.enum(["LOW", "MEDIUM", "HIGH"]),
  chiefComplaint: z.string().trim().min(5).max(500),
  suggestedQuestions: z
    .array(z.string().trim().min(5).max(300))
    .length(3)
    .refine((qs) => new Set(qs.map(normalise)).size === 3, { message: "suggestedQuestions must be 3 different questions" }),
});

type Fields = {
  urgencyLevel?: "LOW" | "MEDIUM" | "HIGH" | null;
  chiefComplaint?: string | null;
  suggestedQuestions: string[];
  rawLlmResponse?: string | null;
  llmProvider?: string | null;
  isFailure: boolean;
  errorMessage?: string | null;
};

export interface PreVisitSummaryOptions {
  /**
   * Regenerate when the existing record is a FAILURE. A successful summary is
   * never replaced. Booking does not pass this (it generates once); an explicit
   * retry (job, admin tool) does.
   */
  retryFailed?: boolean;
}

/**
 * Persist the outcome. One row per appointment (appointmentId is unique):
 * - no row yet: create it (a concurrent creator wins; its row is kept);
 * - a FAILED row and retryFailed: replace it with a single conditional update
 *   (WHERE isFailure = true), so a successful summary is never overwritten.
 */
async function save(appointmentId: string, fields: Fields, replaceFailure: boolean): Promise<void> {
  const data = {
    urgencyLevel: fields.urgencyLevel ?? null,
    chiefComplaint: fields.chiefComplaint ?? null,
    suggestedQuestions: fields.suggestedQuestions,
    rawLlmResponse: fields.rawLlmResponse ?? null,
    llmProvider: fields.llmProvider ?? null,
    isFailure: fields.isFailure,
    errorMessage: fields.errorMessage ?? null,
  };
  if (replaceFailure) {
    await prisma.preVisitSummary.updateMany({ where: { appointmentId, isFailure: true }, data: { ...data, generatedAt: new Date() } });
    return;
  }
  try {
    await prisma.preVisitSummary.create({ data: { appointmentId, ...data } });
  } catch (e: any) {
    if (e?.code === "P2002") return; // another generation stored its result first
    throw e;
  }
}

/**
 * Generate a pre-visit summary for an appointment.
 * Called asynchronously AFTER appointment confirmation.
 *
 * Architecture rules:
 * - LLM failure NEVER blocks booking (the caller does not await it, and this
 *   function never throws for provider, configuration or output failures)
 * - isFailure=true row is created on failure
 * - Output is validated with Zod before storage
 * - Raw response stored for debugging
 * - Idempotent: an existing summary is kept; a failed one is regenerated only
 *   when `retryFailed` is set
 */
export async function generatePreVisitSummary(appointmentId: string, options: PreVisitSummaryOptions = {}): Promise<void> {
  const existing = await prisma.preVisitSummary.findUnique({
    where: { appointmentId },
    select: { isFailure: true },
  });
  if (existing && !(existing.isFailure && options.retryFailed)) return;
  const replaceFailure = !!existing; // only reached for an existing FAILED row

  // Get symptom data
  const symptomSubmission = await prisma.symptomSubmission.findUnique({
    where: { appointmentId },
  });

  if (!symptomSubmission) {
    await save(appointmentId, { isFailure: true, errorMessage: "No symptom submission found", suggestedQuestions: [] }, replaceFailure);
    return;
  }

  const prompt = buildPreVisitPrompt(symptomSubmission);
  let providerName: string | null = null;
  try {
    const provider = getLLMProvider();
    providerName = provider.name;
    const response = await provider.generate(prompt, { system: PRE_VISIT_SYSTEM, task: "pre_visit", temperature: 0.2, maxTokens: 500 });
    let json: unknown;
    try {
      json = JSON.parse(response.content);
    } catch {
      await save(appointmentId, { isFailure: true, errorMessage: "Output validation failed: response is not valid JSON", rawLlmResponse: response.content, llmProvider: response.provider, suggestedQuestions: [] }, replaceFailure);
      return;
    }
    const parsed = PreVisitSummarySchema.safeParse(json);
    if (!parsed.success) {
      // Schema validation failed — store failure with raw response
      await save(appointmentId, { isFailure: true, errorMessage: `Output validation failed: ${parsed.error.message}`, rawLlmResponse: response.content, llmProvider: response.provider, suggestedQuestions: [] }, replaceFailure);
      return;
    }
    // Success — store validated summary
    await save(
      appointmentId,
      {
        urgencyLevel: parsed.data.urgencyLevel,
        chiefComplaint: parsed.data.chiefComplaint,
        suggestedQuestions: parsed.data.suggestedQuestions,
        rawLlmResponse: response.content,
        llmProvider: response.provider,
        isFailure: false,
      },
      replaceFailure
    );
  } catch (error: any) {
    // Provider or configuration error — store failure record (safe message only)
    await save(appointmentId, { isFailure: true, errorMessage: error?.message || "LLM provider error", llmProvider: providerName, suggestedQuestions: [] }, replaceFailure);
  }
}
