/**
 * Gemini provider: request format, response parsing and validation, retry and
 * error policy, redaction, configuration, and the synthetic-data-only guard
 * (including through the pre-visit and post-visit summary services).
 *
 * Run: pnpm --filter @healthcare/api test:gemini-provider
 *
 * No network and no database: every Gemini/OpenAI call goes to a fake fetch, and
 * an in-memory fake Prisma client is installed on globalThis.prisma before src/db.ts loads.
 */
export {}; // module scope (this file has only dynamic imports)

process.env.NODE_ENV = "test";
process.env.DATABASE_URL = "postgresql://unused:unused@127.0.0.1:1/unused";
process.env.JWT_SECRET = "test-only-secret-min-16-chars";
process.env.LLM_PROVIDER = "mock";

let passed = 0;
let failed = 0;
const failures: string[] = [];
function assert(condition: boolean, message: string) {
  if (condition) { console.log(`  ✅ ${message}`); passed++; } else { console.error(`  ❌ ${message}`); failed++; failures.push(message); }
}

// ─── Fake persistence (only the calls the summary services make) ────────────
type Row = Record<string, any>;
const pre = new Map<string, Row>();
const post = new Map<string, Row>();
const symptoms = new Map<string, Row>();
const notes = new Map<string, Row>();
(globalThis as any).prisma = {
  preVisitSummary: {
    findUnique: async ({ where }: any) => pre.get(where.appointmentId) ?? null,
    create: async ({ data }: any) => { const r = { generatedAt: new Date(), ...data }; pre.set(data.appointmentId, r); return r; },
    updateMany: async () => ({ count: 0 }),
  },
  symptomSubmission: { findUnique: async ({ where }: any) => symptoms.get(where.appointmentId) ?? null },
  postVisitSummary: {
    findUnique: async ({ where }: any) => post.get(where.visitNoteId) ?? null,
    upsert: async ({ where, create, update }: any) => { const r = post.get(where.visitNoteId); if (r) { Object.assign(r, update); return r; } const c = { generatedAt: new Date(), ...create }; post.set(where.visitNoteId, c); return c; },
    updateMany: async () => ({ count: 0 }),
  },
  visitNote: { findUnique: async ({ where }: any) => notes.get(where.id) ?? null },
};

// ─── Fake fetch ──────────────────────────────────────────────────────────────
type Call = { url: string; init: any };
type Reply = (init: any) => any;
function fakeFetch(replies: Reply[]) {
  const calls: Call[] = [];
  let i = 0;
  const fn = async (url: string, init: any) => {
    calls.push({ url, init });
    return replies[Math.min(i++, replies.length - 1)](init);
  };
  return { fn, calls };
}
const http = (status: number, body: unknown, headers: Record<string, string> = {}): Reply => () => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: (n: string) => headers[n.toLowerCase()] ?? null },
  json: async () => body,
});
const candidate = (text: string, finishReason = "STOP") => ({ candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason }] });
const hang: Reply = (init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))));

const API_KEY = "test-gemini-key-DO-NOT-LEAK-123";
const SYNTHETIC = "11111111-2222-4333-8444-555555555555";
const OTHER = "99999999-8888-4777-8666-555555555555";
const SYMPTOM_TEXT = "SECRET-SYMPTOM chest tightness since Tuesday";
const PRE_OK = JSON.stringify({
  urgencyLevel: "HIGH",
  chiefComplaint: "Chest tightness since Tuesday.",
  suggestedQuestions: ["Does the pain spread to your arm?", "Are you short of breath?", "Have you had this before?"],
});
const POST_OK = JSON.stringify({
  patientExplanation: "Your doctor found a mild infection and recommends rest.",
  medicationSchedule: "Take amoxicillin 500mg twice daily for 7 days.",
  followUpSteps: "Return if the fever lasts more than three days.",
});

async function main() {
  const { GeminiProvider, geminiGenerateUrl, GEMINI_API_BASE, DEFAULT_GEMINI_MODEL, GEMINI_RESPONSE_SCHEMAS } = await import("../src/llm/providers/gemini.provider.js");
  const { OpenAIProvider, OPENAI_CHAT_URL } = await import("../src/llm/providers/openai.provider.js");
  const { MockLLMProvider } = await import("../src/llm/providers/mock.provider.js");
  const { LLMProviderError, LLMConfigError } = await import("../src/llm/llm.provider.js");
  const { resolveLLMConfig, createLLMProvider, resetLLMProvider } = await import("../src/llm/llm.service.js");
  const { PRE_VISIT_SYSTEM, POST_VISIT_SYSTEM, buildPreVisitPrompt } = await import("../src/llm/prompts.js");
  const { PreVisitSummarySchema, PostVisitSummarySchema } = await import("../src/llm/summary-schemas.js");
  const { generatePreVisitSummary } = await import("../src/llm/pre-visit-summary.js");
  const { generatePostVisitSummary } = await import("../src/llm/post-visit-summary.js");
  const { parseEnv } = await import("../src/config/env.js");

  const noSleep = { sleeps: [] as number[], fn: async (ms: number) => { noSleep.sleeps.push(ms); } };
  const make = (replies: Reply[], over: Record<string, unknown> = {}) => {
    const f = fakeFetch(replies);
    noSleep.sleeps = [];
    const p = new GeminiProvider({
      apiKey: API_KEY, model: DEFAULT_GEMINI_MODEL, timeoutMs: 1000, maxRetries: 2,
      syntheticDataOnly: true, allowedPatientIds: [SYNTHETIC], fetch: f.fn as any, sleep: noSleep.fn, ...over,
    });
    return { p, calls: f.calls };
  };
  const preOpts = { system: PRE_VISIT_SYSTEM, task: "pre_visit" as const, temperature: 0.2, maxTokens: 500, patientId: SYNTHETIC };
  const postOpts = { system: POST_VISIT_SYSTEM, task: "post_visit" as const, temperature: 0.3, maxTokens: 800, patientId: SYNTHETIC };
  const prompt = buildPreVisitPrompt({ symptoms: SYMPTOM_TEXT });
  const errorOf = async (fn: () => Promise<unknown>) => { try { await fn(); return null; } catch (e) { return e as any; } };
  const messages: string[] = [];
  const track = (e: any) => { if (e?.message) messages.push(String(e.message)); return e; };

  console.log("\n🧪 Request format, endpoint, model, auth header");
  {
    const { p, calls } = make([http(200, candidate(PRE_OK))]);
    const res = await p.generate(prompt, preOpts);
    const c = calls[0];
    const body = JSON.parse(c.init.body);
    assert(DEFAULT_GEMINI_MODEL === "gemini-3.1-flash-lite", "default model is gemini-3.1-flash-lite");
    assert(c.url === `${GEMINI_API_BASE}/gemini-3.1-flash-lite:generateContent`, "POSTs to v1beta models/{model}:generateContent");
    assert(c.url === geminiGenerateUrl(DEFAULT_GEMINI_MODEL) && c.url.startsWith("https://generativelanguage.googleapis.com/v1beta/models/"), "endpoint host and path are correct");
    assert(c.init.method === "POST" && c.init.headers["x-goog-api-key"] === API_KEY, "authenticates with the x-goog-api-key header");
    assert(!c.url.includes(API_KEY) && !("Authorization" in c.init.headers), "API key is not in the URL and no Bearer header is sent");
    assert(body.systemInstruction?.parts?.[0]?.text === PRE_VISIT_SYSTEM, "system prompt maps to systemInstruction");
    assert(body.contents?.length === 1 && body.contents[0].role === "user" && body.contents[0].parts[0].text === prompt, "user prompt maps to a single user content");
    assert(body.contents[0].parts[0].text.includes("<untrusted_data>"), "existing untrusted-data prompt is reused unchanged");
    assert(body.generationConfig?.responseMimeType === "application/json", "responseMimeType is application/json");
    assert(JSON.stringify(body.generationConfig?.responseJsonSchema) === JSON.stringify(GEMINI_RESPONSE_SCHEMAS.pre_visit), "pre-visit responseJsonSchema is sent");
    assert(body.generationConfig.temperature === 0.2 && body.generationConfig.maxOutputTokens >= 500, "temperature passed; output token budget kept");
    assert(res.content === PRE_OK && res.provider === "gemini" && res.model === DEFAULT_GEMINI_MODEL, "successful response is parsed and returned");
  }
  {
    const { p, calls } = make([http(200, candidate(POST_OK))]);
    const res = await p.generate("post prompt", postOpts);
    const body = JSON.parse(calls[0].init.body);
    assert(JSON.stringify(body.generationConfig.responseJsonSchema) === JSON.stringify(GEMINI_RESPONSE_SCHEMAS.post_visit), "post-visit responseJsonSchema is sent");
    assert(res.content === POST_OK, "post-visit response accepted");
  }
  {
    const { p, calls } = make([http(200, candidate(PRE_OK))], { model: "gemini-custom-1" });
    await p.generate(prompt, preOpts);
    assert(calls[0].url.endsWith("/models/gemini-custom-1:generateContent"), "configured model is used in the URL");
  }

  console.log("\n🧪 JSON schemas match the Zod schemas");
  {
    const preS: any = GEMINI_RESPONSE_SCHEMAS.pre_visit;
    const postS: any = GEMINI_RESPONSE_SCHEMAS.post_visit;
    assert(JSON.stringify(Object.keys(preS.properties).sort()) === JSON.stringify(Object.keys(PreVisitSummarySchema.shape).sort()), "pre-visit JSON schema has the Zod fields");
    assert(JSON.stringify(Object.keys(postS.properties).sort()) === JSON.stringify(Object.keys(PostVisitSummarySchema.shape).sort()), "post-visit JSON schema has the Zod fields");
    assert(preS.properties.suggestedQuestions.minItems === 3 && preS.properties.suggestedQuestions.maxItems === 3, "exactly 3 questions in the JSON schema");
    assert(PreVisitSummarySchema.safeParse(JSON.parse(PRE_OK)).success && PostVisitSummarySchema.safeParse(JSON.parse(POST_OK)).success, "sample outputs satisfy the Zod schemas");
  }

  console.log("\n🧪 Invalid, empty, truncated and blocked output");
  const bad = async (label: string, reply: Reply, opts: typeof preOpts | typeof postOpts = preOpts) => {
    const { p, calls } = make([reply]);
    const e = track(await errorOf(() => p.generate(prompt, opts)));
    assert(e instanceof LLMProviderError && e.kind === "bad_response" && calls.length === 1, `${label} -> bad_response, not retried`);
    return e;
  };
  await bad("malformed JSON", http(200, candidate("{not json")));
  await bad("empty text", http(200, candidate("   ")));
  await bad("no candidates", http(200, { candidates: [] }));
  await bad("no parts", http(200, { candidates: [{ finishReason: "STOP", content: { parts: [] } }] }));
  const trunc = await bad("truncated (MAX_TOKENS)", http(200, candidate(PRE_OK.slice(0, 40), "MAX_TOKENS")));
  assert(/truncated/.test(trunc.message), "truncation is reported");
  const safety = await bad("safety-blocked candidate", http(200, candidate("", "SAFETY")));
  assert(/blocked \(SAFETY\)/.test(safety.message), "safety block is reported");
  const promptBlock = await bad("prompt blocked", http(200, { promptFeedback: { blockReason: "SAFETY" } }));
  assert(/blocked the request/.test(promptBlock.message), "prompt-level block is reported");
  await bad("non-JSON HTTP body", () => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => { throw new SyntaxError("x"); } }));
  const schemaPre = await bad("pre-visit schema violation (2 questions)", http(200, candidate(JSON.stringify({ urgencyLevel: "HIGH", chiefComplaint: "Chest tightness.", suggestedQuestions: ["Question one here?", "Question two here?"] }))));
  assert(/schema validation \(suggestedQuestions\)/.test(schemaPre.message), "schema error names the field only");
  await bad("pre-visit invalid urgency", http(200, candidate(JSON.stringify({ urgencyLevel: "CRITICAL", chiefComplaint: "Chest tightness.", suggestedQuestions: ["Question one here?", "Question two here?", "Question three here?"] }))));
  await bad("post-visit schema violation", http(200, candidate(JSON.stringify({ patientExplanation: "short", medicationSchedule: "x", followUpSteps: "y" }))), postOpts);
  await bad("pre-visit output for a post-visit task", http(200, candidate(PRE_OK)), postOpts);
  {
    const { p } = make([http(200, { candidates: [{ finishReason: "STOP", content: { parts: [{ text: "thinking...", thought: true }, { text: PRE_OK }] } }] })]);
    const res = await p.generate(prompt, preOpts);
    assert(res.content === PRE_OK, "thought parts are ignored");
  }

  console.log("\n🧪 HTTP errors and retry policy");
  const httpCase = async (status: number, kind: string, retried: boolean) => {
    const { p, calls } = make([http(status, { error: { code: status, status: "SOME_STATUS", message: `echo ${API_KEY} ${SYMPTOM_TEXT}` } })]);
    const e = track(await errorOf(() => p.generate(prompt, preOpts)));
    assert(e instanceof LLMProviderError && e.kind === kind && e.status === status, `HTTP ${status} -> ${kind}`);
    assert(calls.length === (retried ? 3 : 1), `HTTP ${status} ${retried ? "retried up to LLM_MAX_RETRIES" : "not retried"} (${calls.length} calls)`);
    assert(!e.message.includes(API_KEY) && !e.message.includes("SECRET-SYMPTOM") && e.message.includes("SOME_STATUS"), `HTTP ${status} message is sanitized (Google message dropped)`);
  };
  await httpCase(400, "client", false);
  await httpCase(401, "auth", false);
  await httpCase(403, "auth", false);
  await httpCase(429, "rate_limit", true);
  await httpCase(500, "server", true);
  await httpCase(503, "server", true);
  {
    const { p, calls } = make([http(503, {}), http(200, candidate(PRE_OK))]);
    const res = await p.generate(prompt, preOpts);
    assert(res.content === PRE_OK && calls.length === 2 && noSleep.sleeps[0] === 500, "transient 5xx then success (500 ms backoff)");
  }
  {
    const { p } = make([http(429, {}, { "retry-after": "3" }), http(200, candidate(PRE_OK))]);
    await p.generate(prompt, preOpts);
    assert(noSleep.sleeps[0] === 3000, "Retry-After header honoured");
  }
  {
    const { p } = make([http(429, { error: { status: "RESOURCE_EXHAUSTED", details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "2.5s" }] } }), http(200, candidate(PRE_OK))]);
    await p.generate(prompt, preOpts);
    assert(noSleep.sleeps[0] === 2500, "Google RetryInfo retryDelay honoured");
  }
  {
    const { p } = make([http(429, {}, { "retry-after": "120" }), http(200, candidate(PRE_OK))]);
    await p.generate(prompt, preOpts);
    assert(noSleep.sleeps[0] === 10_000, "backoff capped at 10 s");
  }
  {
    const { p, calls } = make([hang], { timeoutMs: 20, maxRetries: 1 });
    const e = track(await errorOf(() => p.generate(prompt, preOpts)));
    assert(e instanceof LLMProviderError && e.kind === "timeout" && calls.length === 2 && e.attempts === 2, "timeout per attempt, retried once (maxRetries=1)");
  }
  {
    const { p, calls } = make([() => { throw new TypeError(`fetch failed ${API_KEY}`); }], { maxRetries: 0 });
    const e = track(await errorOf(() => p.generate(prompt, preOpts)));
    assert(e instanceof LLMProviderError && e.kind === "network" && calls.length === 1 && !e.message.includes(API_KEY), "network error sanitized; maxRetries=0 means one attempt");
  }

  console.log("\n🧪 Synthetic-data-only guard (provider level)");
  const blocked = async (label: string, over: Record<string, unknown>, patientId: string | null | undefined) => {
    const { p, calls } = make([http(200, candidate(PRE_OK))], over);
    const e = track(await errorOf(() => p.generate(prompt, { ...preOpts, patientId })));
    assert(e instanceof LLMProviderError && e.kind === "privacy_blocked" && !e.retryable && calls.length === 0, `${label}: blocked before fetch`);
    assert(e && !e.message.includes(patientId ?? "@@none@@"), `${label}: message does not contain the patient id`);
  };
  await blocked("non-allowlisted patient", {}, OTHER);
  await blocked("missing patient id", {}, undefined);
  await blocked("null patient id", {}, null);
  await blocked("synthetic opt-in disabled", { syntheticDataOnly: false }, SYNTHETIC);
  await blocked("empty allowlist", { allowedPatientIds: [] }, SYNTHETIC);
  {
    const { p, calls } = make([http(200, candidate(PRE_OK))]);
    const res = await p.generate(prompt, { ...preOpts, patientId: SYNTHETIC.toUpperCase() });
    assert(res.provider === "gemini" && calls.length === 1, "allowlisted synthetic patient accepted (case-insensitive)");
  }
  {
    const { p, calls } = make([http(200, candidate(PRE_OK))]);
    const e = await errorOf(() => p.generate(prompt, { system: PRE_VISIT_SYSTEM, patientId: SYNTHETIC }));
    assert(e instanceof LLMProviderError && e.kind === "client" && calls.length === 0, "missing task rejected locally");
  }

  console.log("\n🧪 Configuration");
  const base = { NODE_ENV: "production", LLM_PROVIDER: "gemini", GEMINI_API_KEY: API_KEY, GEMINI_SYNTHETIC_DATA_ONLY: "true", GEMINI_ALLOWED_PATIENT_IDS: `${SYNTHETIC}, ${OTHER.toUpperCase()},${SYNTHETIC}` };
  {
    const c = resolveLLMConfig(base);
    assert(c.provider === "gemini" && c.model === "gemini-3.1-flash-lite" && c.apiKey === API_KEY, "valid gemini config (default model)");
    assert(c.syntheticDataOnly === true && JSON.stringify(c.allowedPatientIds) === JSON.stringify([SYNTHETIC, OTHER]), "allowlist parsed, lower-cased and de-duplicated");
    assert(c.timeoutMs === 30_000 && c.maxRetries === 2, "reuses LLM_TIMEOUT_MS / LLM_MAX_RETRIES defaults");
    const c2 = resolveLLMConfig({ ...base, GEMINI_MODEL: "gemini-2.5-flash", LLM_MODEL: "gpt-4o", LLM_TIMEOUT_MS: "5000", LLM_MAX_RETRIES: "0" });
    assert(c2.model === "gemini-2.5-flash" && c2.timeoutMs === 5000 && c2.maxRetries === 0, "GEMINI_MODEL used (LLM_MODEL ignored); timeout/retries shared");
    assert(createLLMProvider(c) instanceof GeminiProvider, "createLLMProvider builds GeminiProvider");
  }
  const cfgErr = (label: string, raw: Record<string, string | undefined>, re: RegExp) => {
    let e: any = null;
    try { resolveLLMConfig(raw); } catch (x) { e = x; }
    track(e);
    assert(e instanceof LLMConfigError && re.test(e.message), `${label} rejected`);
    assert(!!e && !e.message.includes(API_KEY) && !e.message.includes(OTHER) && !e.message.includes(SYNTHETIC), `${label}: message has no key or ids`);
  };
  cfgErr("missing GEMINI_API_KEY", { ...base, GEMINI_API_KEY: " " }, /GEMINI_API_KEY is not set/);
  cfgErr("missing opt-in", { ...base, GEMINI_SYNTHETIC_DATA_ONLY: undefined }, /GEMINI_SYNTHETIC_DATA_ONLY/);
  cfgErr("opt-in false", { ...base, GEMINI_SYNTHETIC_DATA_ONLY: "false" }, /GEMINI_SYNTHETIC_DATA_ONLY/);
  cfgErr("opt-in yes (not exactly true)", { ...base, GEMINI_SYNTHETIC_DATA_ONLY: "yes" }, /GEMINI_SYNTHETIC_DATA_ONLY/);
  cfgErr("empty allowlist", { ...base, GEMINI_ALLOWED_PATIENT_IDS: " , " }, /GEMINI_ALLOWED_PATIENT_IDS is empty/);
  cfgErr("unset allowlist", { ...base, GEMINI_ALLOWED_PATIENT_IDS: undefined }, /GEMINI_ALLOWED_PATIENT_IDS is empty/);
  cfgErr("invalid UUID in allowlist", { ...base, GEMINI_ALLOWED_PATIENT_IDS: `${SYNTHETIC},not-a-uuid` }, /entry 2 is not a valid UUID/);
  cfgErr("invalid model name", { ...base, GEMINI_MODEL: "../evil?x=1" }, /GEMINI_MODEL/);
  {
    const ok = parseEnv({ ...base, DATABASE_URL: "postgresql://x", JWT_SECRET: "test-only-secret-min-16-chars", FRONTEND_URL: "https://app.example.com", EMAIL_PROVIDER: "resend", RESEND_API_KEY: "k", EMAIL_FROM: "a@example.com" });
    assert(ok.success && ok.data.LLM_PROVIDER === "gemini" && ok.data.GEMINI_MODEL === "gemini-3.1-flash-lite", "env.ts accepts LLM_PROVIDER=gemini (default model)");
    const noOpt = parseEnv({ DATABASE_URL: "postgresql://x", JWT_SECRET: "test-only-secret-min-16-chars", LLM_PROVIDER: "gemini", GEMINI_API_KEY: "k", GEMINI_ALLOWED_PATIENT_IDS: SYNTHETIC });
    assert(!noOpt.success && noOpt.error.issues.some((i) => i.path[0] === "GEMINI_SYNTHETIC_DATA_ONLY"), "env.ts: GEMINI_SYNTHETIC_DATA_ONLY defaults to false and blocks gemini");
    const noList = parseEnv({ DATABASE_URL: "postgresql://x", JWT_SECRET: "test-only-secret-min-16-chars", LLM_PROVIDER: "gemini", GEMINI_SYNTHETIC_DATA_ONLY: "true" });
    assert(!noList.success && ["GEMINI_API_KEY", "GEMINI_ALLOWED_PATIENT_IDS"].every((k) => noList.error.issues.some((i) => i.path[0] === k)), "env.ts: key and allowlist required");
    const mockEnv = parseEnv({ DATABASE_URL: "postgresql://x", JWT_SECRET: "test-only-secret-min-16-chars" });
    assert(mockEnv.success && mockEnv.data.LLM_PROVIDER === "mock" && mockEnv.data.GEMINI_SYNTHETIC_DATA_ONLY === "false", "env.ts: defaults unchanged for mock");
  }

  console.log("\n🧪 Existing Mock and OpenAI providers unchanged");
  {
    const m = resolveLLMConfig({ NODE_ENV: "development" });
    assert(m.provider === "mock" && m.model === "gpt-4o-mini" && !("syntheticDataOnly" in m), "mock remains the development default (config shape unchanged)");
    assert(createLLMProvider(m) instanceof MockLLMProvider, "mock provider still built");
    const o = resolveLLMConfig({ LLM_PROVIDER: "openai", LLM_API_KEY: "sk-test" });
    assert(o.provider === "openai" && o.model === "gpt-4o-mini" && o.apiKey === "sk-test" && !("allowedPatientIds" in o), "openai config unchanged");
    let e: any = null; try { resolveLLMConfig({ LLM_PROVIDER: "openai" }); } catch (x) { e = x; }
    assert(e instanceof LLMConfigError && /LLM_API_KEY/.test(e.message), "openai still requires LLM_API_KEY");
    e = null; try { resolveLLMConfig({ NODE_ENV: "production" }); } catch (x) { e = x; }
    assert(e instanceof LLMConfigError && /must be set in production/.test(e.message), "production still requires an explicit provider");
    e = null; try { resolveLLMConfig({ LLM_PROVIDER: "anthropic" }); } catch (x) { e = x; }
    assert(e instanceof LLMConfigError && /mock, openai, gemini/.test(e.message), "unsupported providers still rejected");
    const f = fakeFetch([http(200, { choices: [{ message: { content: PRE_OK }, finish_reason: "stop" }] })]);
    const op = createLLMProvider(o, { fetch: f.fn as any });
    assert(op instanceof OpenAIProvider, "openai provider still built");
    const r = await op.generate(prompt, { ...preOpts, patientId: OTHER });
    assert(f.calls[0].url === OPENAI_CHAT_URL && f.calls[0].init.headers.Authorization === "Bearer sk-test" && r.provider === "openai", "openai request unchanged and not subject to the Gemini allowlist");
    const mr = await new MockLLMProvider().generate(prompt, { task: "pre_visit", patientId: OTHER });
    assert(PreVisitSummarySchema.safeParse(JSON.parse(mr.content)).success, "mock output unchanged");
  }

  console.log("\n🧪 Summary services with LLM_PROVIDER=gemini (fake global fetch)");
  const realFetch = globalThis.fetch;
  const logs: string[] = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  const spy = (k: "log" | "warn" | "error") => (...a: unknown[]) => { logs.push(a.map(String).join(" ")); (orig[k] as any)(...a); };
  try {
    const g = fakeFetch([http(200, candidate(PRE_OK))]);
    (globalThis as any).fetch = g.fn;
    Object.assign(process.env, { LLM_PROVIDER: "gemini", GEMINI_API_KEY: API_KEY, GEMINI_SYNTHETIC_DATA_ONLY: "true", GEMINI_ALLOWED_PATIENT_IDS: SYNTHETIC });
    resetLLMProvider();
    console.warn = spy("warn"); console.error = spy("error");

    symptoms.set("appt-real", { appointmentId: "appt-real", patientId: OTHER, symptoms: SYMPTOM_TEXT, duration: null, severity: null, additionalNotes: null });
    await generatePreVisitSummary("appt-real");
    const realRow = pre.get("appt-real");
    assert(g.calls.length === 0, "pre-visit: non-allowlisted patient never reaches fetch");
    assert(realRow?.isFailure === true && realRow?.llmProvider === "gemini" && /allowlist/.test(realRow?.errorMessage ?? ""), "pre-visit: stored as a failure, no fallback to mock/openai");

    symptoms.set("appt-synth", { appointmentId: "appt-synth", patientId: SYNTHETIC, symptoms: SYMPTOM_TEXT, duration: null, severity: null, additionalNotes: null });
    await generatePreVisitSummary("appt-synth");
    const synthRow = pre.get("appt-synth");
    assert(g.calls.length === 1 && synthRow?.isFailure === false && synthRow?.llmProvider === "gemini" && synthRow?.urgencyLevel === "HIGH", "pre-visit: allowlisted synthetic patient summarised by Gemini");

    const gp = fakeFetch([http(200, candidate(POST_OK))]);
    (globalThis as any).fetch = gp.fn;
    resetLLMProvider(); // the provider captures fetch when it is built
    notes.set("note-real", { id: "note-real", doctorNotes: "SECRET-NOTE", diagnosis: null, prescriptions: [], appointment: { patientId: OTHER } });
    await generatePostVisitSummary("note-real");
    assert(gp.calls.length === 0 && post.get("note-real")?.isFailure === true && /allowlist/.test(post.get("note-real")?.errorMessage ?? ""), "post-visit: non-allowlisted patient blocked before fetch");
    notes.set("note-noappt", { id: "note-noappt", doctorNotes: "SECRET-NOTE", diagnosis: null, prescriptions: [] });
    await generatePostVisitSummary("note-noappt");
    assert(gp.calls.length === 0 && post.get("note-noappt")?.isFailure === true, "post-visit: unknown patient blocked before fetch");
    notes.set("note-synth", { id: "note-synth", doctorNotes: "Mild infection.", diagnosis: "Infection", prescriptions: [], appointment: { patientId: SYNTHETIC } });
    await generatePostVisitSummary("note-synth");
    const synthPost = post.get("note-synth");
    assert(gp.calls.length === 1 && synthPost?.isFailure === false && synthPost?.llmProvider === "gemini", "post-visit: allowlisted synthetic patient summarised by Gemini");

    const stored = JSON.stringify([...pre.values(), ...post.values()].map((r) => r.errorMessage));
    assert(!stored.includes(API_KEY) && !stored.includes(OTHER) && !stored.includes("SECRET-"), "stored error messages contain no key, patient id or clinical text");
  } finally {
    (globalThis as any).fetch = realFetch;
    console.warn = orig.warn; console.error = orig.error;
    Object.assign(process.env, { LLM_PROVIDER: "mock" });
    resetLLMProvider();
  }

  console.log("\n🧪 Redaction");
  const allText = messages.join("\n") + "\n" + logs.join("\n");
  assert(messages.length > 20, `collected ${messages.length} error messages`);
  assert(!allText.includes(API_KEY), "no error message or log contains the API key");
  assert(!allText.includes("SECRET-SYMPTOM") && !allText.includes("SECRET-NOTE") && !allText.includes("chest tightness"), "no error message or log contains clinical content");

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) { console.error("Failures:\n- " + failures.join("\n- ")); process.exit(1); }
}

main().catch((e) => { console.error(e); process.exit(1); });
