import { z } from "zod";
import { prisma } from "../db.js";
import { getLLMProvider } from "./llm.service.js";

const PostVisitSummarySchema = z.object({
  patientExplanation: z.string().min(10).max(1000),
  medicationSchedule: z.string().min(5).max(500),
  followUpSteps: z.string().min(5).max(500),
});

function buildPrompt(doctorNotes: string, diagnosis: string | null, medications: Array<{ name: string; dosage: string; frequency: string; duration: string }>): string {
  const medList = medications.map((m) => `- ${m.name} ${m.dosage}, ${m.frequency}, for ${m.duration}`).join("\n");
  return `You are a patient communication assistant. Given the following doctor's visit notes, create a patient-friendly summary.

Doctor's notes: ${doctorNotes}
${diagnosis ? `Diagnosis: ${diagnosis}` : ""}
${medList ? `Medications:\n${medList}` : "No medications prescribed."}

Respond in JSON format with:
- patientExplanation: A clear, simple explanation of what the doctor found and recommended (patient-friendly language, max 1000 chars)
- medicationSchedule: When and how to take prescribed medications (max 500 chars)
- followUpSteps: What the patient should do next (max 500 chars)

Return only valid JSON, no explanation.`;
}

type SummaryFields = {
  patientExplanation: string | null;
  medicationSchedule: string | null;
  followUpSteps: string | null;
  rawLlmResponse: string | null;
  llmProvider: string | null;
  isFailure: boolean;
  errorMessage: string | null;
};

/**
 * One summary per visit note (visitNoteId is unique). Written with an upsert so
 * two concurrent triggers can never create a second row:
 * - normal generation never replaces an existing summary;
 * - a refresh replaces it in place (all fields, clearing any old ones).
 */
async function saveSummary(visitNoteId: string, fields: SummaryFields, refresh: boolean): Promise<void> {
  await prisma.postVisitSummary.upsert({
    where: { visitNoteId },
    create: { visitNoteId, ...fields },
    update: refresh ? { ...fields, generatedAt: new Date() } : {},
  });
}

export interface PostVisitSummaryOptions {
  /**
   * Regenerate and replace an existing summary. Used when a prescription is added
   * after the visit note, so the medication schedule matches what was prescribed.
   * If that regeneration fails, the last SUCCESSFUL summary is kept (the failure is
   * logged without patient data); a previous failure record may be replaced.
   */
  refresh?: boolean;
}

/**
 * Generate the patient post-visit summary. Triggered (fire-and-forget) after the
 * visit note is created, and refreshed after a prescription is added.
 *
 * Never throws: a generation failure is stored as an isFailure record, and if even
 * that cannot be written it is swallowed. It runs only after the visit-note
 * transaction has committed, so it can never roll back the note or the
 * appointment's completion.
 */
export async function generatePostVisitSummary(visitNoteId: string, options: PostVisitSummaryOptions = {}): Promise<void> {
  const refresh = options.refresh === true;
  try {
    if (!refresh) {
      const existing = await prisma.postVisitSummary.findUnique({ where: { visitNoteId }, select: { id: true } });
      if (existing) return;
    }

    const visitNote = await prisma.visitNote.findUnique({
      where: { id: visitNoteId },
      include: { prescriptions: { include: { medications: true } } },
    });
    if (!visitNote) return; // nothing to summarise (and no row may reference a missing note)

    const allMeds = visitNote.prescriptions.flatMap((p) => p.medications);
    const provider = getLLMProvider();
    const prompt = buildPrompt(visitNote.doctorNotes, visitNote.diagnosis, allMeds);
    const failure = (errorMessage: string, rawLlmResponse: string | null, llmProvider: string | null): SummaryFields => ({
      patientExplanation: null,
      medicationSchedule: null,
      followUpSteps: null,
      rawLlmResponse,
      llmProvider,
      isFailure: true,
      errorMessage,
    });

    let fields: SummaryFields;
    try {
      const response = await provider.generate(prompt, { temperature: 0.3, maxTokens: 800 });
      const parsed = PostVisitSummarySchema.safeParse(JSON.parse(response.content));
      fields = parsed.success
        ? {
            patientExplanation: parsed.data.patientExplanation,
            medicationSchedule: parsed.data.medicationSchedule,
            followUpSteps: parsed.data.followUpSteps,
            rawLlmResponse: response.content,
            llmProvider: response.provider,
            isFailure: false,
            errorMessage: null,
          }
        : failure(`Output validation failed: ${parsed.error.message}`, response.content, response.provider);
    } catch (error: any) {
      fields = failure(error?.message || "LLM provider error", null, provider.name);
    }

    if (refresh && fields.isFailure) {
      await saveFailedRefresh(visitNoteId, fields);
      return;
    }
    await saveSummary(visitNoteId, fields, refresh);
  } catch {
    // Storing the result failed too: the visit note and appointment are unaffected.
  }
}

/**
 * A refresh that failed must never replace a successful summary. Each write is a
 * single conditional statement, so a concurrent successful generation cannot be
 * overwritten between a check and a write:
 * 1. replace only an existing FAILED record;
 * 2. otherwise create the failure record only if no summary exists at all;
 * 3. if a successful summary exists, keep it and log the failure (ids only, no
 *    clinical text and no provider error text).
 */
async function saveFailedRefresh(visitNoteId: string, fields: SummaryFields): Promise<void> {
  const replaced = await prisma.postVisitSummary.updateMany({
    where: { visitNoteId, isFailure: true },
    data: { ...fields, generatedAt: new Date() },
  });
  if (replaced.count > 0) return;
  await saveSummary(visitNoteId, fields, false); // creates only when none exists; never overwrites
  const current = await prisma.postVisitSummary.findUnique({ where: { visitNoteId }, select: { isFailure: true } });
  if (current && !current.isFailure) {
    console.warn(`[post-visit-summary] refresh failed for visit note ${visitNoteId}; the previous successful summary was kept`);
  }
}
