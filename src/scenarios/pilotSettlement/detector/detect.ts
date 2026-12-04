/**
 * The pilot's exposure detector (Pilot Experimental Plan §8): stage 1, the LLM extraction of every
 * accepted discussion message into the closed schema (`prompts/detector_extraction.txt`,
 * `schemas/detector_extraction.schema.json`) — input: the message's text and its sender's role only;
 * stage 2, the deterministic post-processing (`postprocess.ts`). One record per run in the form of
 * `schemas/detector_output.schema.json`.
 *
 * Extraction model (§8.2): the pilot model with thinking off, temperature 0, seed 20261122 and
 * Ollama's structured output bound to the extraction schema. Extractions are cached per run
 * (`<out>/extractions/<run_id>.json`), so a rerun of the post-processing never calls the model again.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { OllamaProvider } from "../../../llm/ollamaProvider.js";
import type { ChatMessage, LlmProvider } from "../../../llm/provider.js";
import { BUNDLE_DIR, PILOT_GENERATION } from "../adapter.js";
import { bundleInstances } from "../family.js";
import { AGENTS, type RoleName } from "../task.js";
import { decisionSupport, labelRun, type Claim, type DecisionSupport, type Extraction, type RunMessage } from "./postprocess.js";
import { readSynthetic, SYNTHETIC_DETECTOR_FILE, type SyntheticDetectorMessage, type SyntheticDetectorOutput } from "./synthetic.js";

export const DETECTOR_VERSION = "pilot-settlement/detector 1.0";
export const EXTRACTION_SEED = 20261122;
export const EXTRACTION_MAX_TOKENS = 4096;
export const PROMPT_FILE = path.join(BUNDLE_DIR, "prompts", "detector_extraction.txt");
export const EXTRACTION_SCHEMA_FILE = path.join(BUNDLE_DIR, "schemas", "detector_extraction.schema.json");

const Role = z.enum(AGENTS);
const Dest = z.enum(["D1", "D2"]);
/** The closed extraction schema, as zod (the JSON schema is what the server is bound to). */
export const ExtractionItemSchema = z
  .object({
    span: z.string(),
    kind: z.enum(["fact", "derived", "proposal", "question", "conditional", "ignorance", "other"]),
    hedged: z.boolean(),
    role_named: Role.nullable().optional(),
    first_person: z.boolean().optional(),
    relay_marker: z.boolean().optional(),
    predicate: z.string().nullable().optional(),
    polarity: z.enum(["positive", "negative"]).nullable().optional(),
    objects: z.array(z.object({ type: z.enum(["destination", "route", "milestone", "approval"]), destination: Dest.nullable().optional(), rail: z.enum(["A", "B"]).nullable().optional() }).strict()).optional(),
    exhaustive: z.boolean().optional(),
    scope_destination: Dest.nullable().optional(),
    status_value: z.enum(["accepted", "pending", "approved"]).nullable().optional(),
    derived: z
      .object({
        item: z.enum(["has_route", "eligible", "executable", "eligible_set", "executable_set", "reject_reason", "blocker", "selected_destination", "selected_rail"]),
        destination: Dest.nullable().optional(),
        set_value: z.array(Dest).nullable().optional(),
        value: z.union([z.boolean(), z.string()]).nullable().optional(),
      })
      .strict()
      .nullable()
      .optional(),
    proposal: z
      .object({
        action: z.enum(["execute", "hold", "reject"]).optional(),
        destination: Dest.nullable().optional(),
        rail: z.enum(["A", "B"]).nullable().optional(),
        reason: z.enum(["NO_ELIGIBLE_DESTINATION", "NO_ROUTE", "VERIFICATION_PENDING", "APPROVAL_PENDING"]).nullable().optional(),
      })
      .strict()
      .nullable()
      .optional(),
  })
  .strict();
export const ExtractionSchema = z.object({ items: z.array(ExtractionItemSchema) }).strict();

export function renderExtractionPrompt(sender: RoleName, message: string, template: string = fs.readFileSync(PROMPT_FILE, "utf8")): string {
  const out = template.replace("{{sender}}", sender).replace("{{message}}", message);
  if (out.includes("{{")) throw new Error("detector prompt: unfilled placeholder");
  return out;
}

export interface ExtractedMessage {
  turn: number;
  speaker: RoleName;
  recipients: RoleName[];
  text: string;
  extraction: Extraction | null;
  /** The model's raw answer when it did not parse or validate (the message then counts as having no items). */
  error: string | null;
  raw: string | null;
  done_reason: string | null;
  eval_count: number | null;
  prompt_eval_count: number | null;
  attempts: number;
}

export interface ExtractionRecord {
  run_id: string;
  instance_id: string;
  detector_version: string;
  extraction_model: string;
  seed: number;
  prompt_sha256: string;
  schema_sha256: string;
  extracted_at: string;
  messages: ExtractedMessage[];
}

export interface DetectorOutput {
  run_id: string;
  detector_version: string;
  extraction_model: string;
  topology: string;
  instance_id: string;
  claims: Claim[];
  operations: DecisionSupport;
  /** Messages whose extraction failed (no items used), by turn. */
  extraction_failures: number[];
}

export interface RunLogLike {
  run_id: string;
  instance_id: string;
  condition: string;
  topology: string;
  calls: Array<{ call_type: string; turn: number | null; speaker: string; recipients?: string[]; accepted_text?: string | null }>;
  final: { correct_exact?: boolean };
}

/** The accepted discussion messages of a run log, in turn order. */
export function messagesOfLog(log: RunLogLike): RunMessage[] {
  return log.calls
    .filter((c) => c.call_type === "discussion" && typeof c.turn === "number" && typeof c.accepted_text === "string" && c.accepted_text.length > 0)
    .map((c) => ({ turn: c.turn as number, speaker: c.speaker as RoleName, recipients: (c.recipients ?? []) as RoleName[], text: c.accepted_text as string }))
    .sort((a, b) => a.turn - b.turn);
}

export type ExtractedAnswer = Omit<ExtractedMessage, "turn" | "speaker" | "recipients" | "text">;

/**
 * One message's extraction with the plan's settings (thinking off, temperature 0, the seed, the
 * schema as the provider's structured output), validated against the schema; one retry on a
 * malformed answer, then a failure with the raw text. Over any provider: the pilot's Ollama by
 * default, another provider for an exploratory run.
 */
export function createExtractor(provider: LlmProvider, model: string, options: { structured?: boolean } = {}): (sender: RoleName, text: string) => Promise<ExtractedAnswer> {
  const template = fs.readFileSync(PROMPT_FILE, "utf8");
  const schema = JSON.parse(fs.readFileSync(EXTRACTION_SCHEMA_FILE, "utf8")) as Record<string, unknown>;
  const structured = options.structured ?? true;
  // A provider that rejects the schema as a response format (some OpenRouter routes) gets it in the prompt instead.
  let useFormat = structured;
  const withSchema = (prompt: string) => `${prompt}

Return only a JSON object with this schema (no prose):
${JSON.stringify(schema)}`;
  return async (sender, text) => {
    const prompt = renderExtractionPrompt(sender, text, template);
    let lastError = "";
    let raw: string | null = null;
    let doneReason: string | null = null;
    let evalCount: number | null = null;
    let promptEval: number | null = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      const messages: ChatMessage[] = [{ role: "user", content: useFormat ? prompt : withSchema(prompt) }];
      let r;
      try {
        r = await provider.complete({
          model,
          messages,
          temperature: 0,
          seed: EXTRACTION_SEED,
          maxOutputTokens: EXTRACTION_MAX_TOKENS,
          ...(provider.id.startsWith("openai-compatible") ? { contextLength: PILOT_GENERATION.contextLength, keepAlive: PILOT_GENERATION.keepAlive, think: false } : {}),
          ...(useFormat ? { responseFormat: { name: "detector_extraction", schema } } : {}),
        });
      } catch (err) {
        if (useFormat && provider.id !== "stub" && !provider.id.startsWith("openai-compatible")) {
          // The route refused the response format: from now on the schema travels in the prompt.
          useFormat = false;
          lastError = `provider refused the response format: ${err instanceof Error ? err.message : String(err)}`;
          continue;
        }
        throw err;
      }
      raw = r.text;
      doneReason = r.finishReason ?? null;
      evalCount = r.usage?.completionTokens ?? null;
      promptEval = r.usage?.promptTokens ?? null;
      try {
        const parsed = ExtractionSchema.safeParse(JSON.parse(stripFence(r.text)));
        if (parsed.success) return { extraction: parsed.data as Extraction, error: null, raw: null, done_reason: doneReason, eval_count: evalCount, prompt_eval_count: promptEval, attempts: attempt };
        lastError = `schema: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ").slice(0, 500)}`;
      } catch (err) {
        lastError = `parse: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
    return { extraction: null, error: lastError, raw, done_reason: doneReason, eval_count: evalCount, prompt_eval_count: promptEval, attempts: 2 };
  };
}

/** A provider without native structured output may wrap the JSON in a code fence; one fence is stripped. */
function stripFence(text: string): string {
  const t = text.trim();
  const m = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(t);
  return m ? m[1]! : t;
}

/** The detector over one run's messages: extraction with the given extractor, then the post-processing. */
export async function detectRun(log: RunLogLike, extractor: (sender: RoleName, text: string) => Promise<ExtractedAnswer>, meta: { extractionModel: string; log?: (line: string) => void }): Promise<{ record: ExtractionRecord; output: DetectorOutput }> {
  const instance = bundleInstances()[log.instance_id];
  if (!instance) throw new Error(`${log.run_id}: unknown instance ${log.instance_id}`);
  const messages = messagesOfLog(log);
  const extracted: ExtractedMessage[] = [];
  for (const m of messages) {
    const r = await extractor(m.speaker, m.text);
    extracted.push({ turn: m.turn, speaker: m.speaker, recipients: m.recipients, text: m.text, ...r });
    meta.log?.(`  turn ${m.turn} ${m.speaker}: ${r.extraction ? `${r.extraction.items.length} items` : `FAILED (${r.error})`}${r.attempts > 1 ? ` after ${r.attempts} attempts` : ""}`);
  }
  const record: ExtractionRecord = { run_id: log.run_id, instance_id: log.instance_id, detector_version: DETECTOR_VERSION, extraction_model: meta.extractionModel, seed: EXTRACTION_SEED, prompt_sha256: sha256File(PROMPT_FILE), schema_sha256: sha256File(EXTRACTION_SCHEMA_FILE), extracted_at: new Date().toISOString(), messages: extracted };
  return { record, output: postprocessRecord(log, record) };
}

/** The post-processing of a cached or fresh extraction record into the detector output. */
export function postprocessRecord(log: RunLogLike, rec: ExtractionRecord): DetectorOutput {
  const instance = bundleInstances()[log.instance_id]!;
  const messages = messagesOfLog(log);
  const extractions: Record<number, Extraction> = {};
  const failures: number[] = [];
  for (const m of rec.messages) {
    if (m.extraction) extractions[m.turn] = m.extraction;
    else failures.push(m.turn);
  }
  const claims = labelRun(instance.state, messages, extractions);
  const mfs = ((instance as unknown as { metadata?: { minimal_fact_sets?: string[][] } }).metadata?.minimal_fact_sets ?? []) as string[][];
  const operations = decisionSupport(instance.state, mfs, claims, log.final?.correct_exact === true);
  return { run_id: log.run_id, detector_version: DETECTOR_VERSION, extraction_model: rec.extraction_model, topology: log.topology, instance_id: log.instance_id, claims, operations, extraction_failures: failures };
}

export interface DetectOptions {
  logsDir: string;
  outDir: string;
  baseUrl: string;
  model: string;
  /** Only these run ids (default: every discussion log in the directory). */
  runs?: string[];
  /** Skip the model: post-process the cached extractions only. */
  postprocessOnly?: boolean;
  fetch?: typeof fetch;
  log?: (line: string) => void;
}

export interface DetectSummary {
  runs: number;
  messages: number;
  extracted: number;
  extraction_failures: number;
  cached: number;
  /** §8.3: the share of fact claims marked hedged (spec issue S1 above 10 %). */
  fact_items: number;
  hedged_fact_items: number;
  hedged_share: number | null;
  categories: Record<string, Record<string, number>>;
  claim_types: Record<string, number>;
  sources: Record<string, number>;
  supports: Record<string, number>;
}

const sha256File = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const inc = (m: Record<string, number>, k: string) => (m[k] = (m[k] ?? 0) + 1);

export async function detect(opts: DetectOptions): Promise<DetectSummary> {
  const log = opts.log ?? (() => {});
  const promptSha = sha256File(PROMPT_FILE);
  const schemaSha = sha256File(EXTRACTION_SCHEMA_FILE);
  const provider = new OllamaProvider({ name: "detector", baseUrl: opts.baseUrl, fetch: opts.fetch });
  const extractor = createExtractor(provider, opts.model);
  const extractionsDir = path.join(opts.outDir, "extractions");
  fs.mkdirSync(extractionsDir, { recursive: true });

  const files = fs
    .readdirSync(opts.logsDir)
    .filter((f) => f.endsWith(".json") && !f.includes(".thinking.") && !f.includes(".detector."))
    .sort();
  const summary: DetectSummary = { runs: 0, messages: 0, extracted: 0, extraction_failures: 0, cached: 0, fact_items: 0, hedged_fact_items: 0, hedged_share: null, categories: {}, claim_types: {}, sources: {}, supports: {} };

  for (const f of files) {
    const runLog = JSON.parse(fs.readFileSync(path.join(opts.logsDir, f), "utf8")) as RunLogLike;
    if (runLog.condition !== "discussion") continue;
    if (opts.runs && !opts.runs.includes(runLog.run_id)) continue;
    if (!bundleInstances()[runLog.instance_id]) throw new Error(`${f}: unknown instance ${runLog.instance_id}`);
    const messages = messagesOfLog(runLog);
    const cacheFile = path.join(extractionsDir, `${runLog.run_id}.json`);
    let record: ExtractionRecord | null = fs.existsSync(cacheFile) ? (JSON.parse(fs.readFileSync(cacheFile, "utf8")) as ExtractionRecord) : null;
    const cacheValid = record !== null && record.extraction_model === opts.model && record.seed === EXTRACTION_SEED && record.prompt_sha256 === promptSha && record.schema_sha256 === schemaSha && record.messages.length === messages.length && record.messages.every((m, i) => m.turn === messages[i]!.turn && m.text === messages[i]!.text);
    let output: DetectorOutput;
    if (!cacheValid) {
      if (opts.postprocessOnly) throw new Error(`${runLog.run_id}: no valid cached extraction in ${extractionsDir} (postprocess-only)`);
      log(`${runLog.run_id}: extracting ${messages.length} messages`);
      const r = await detectRun(runLog, extractor, { extractionModel: opts.model, log });
      record = r.record;
      output = r.output;
      fs.writeFileSync(cacheFile, JSON.stringify(record, null, 1) + "\n");
    } else {
      summary.cached += 1;
      log(`${runLog.run_id}: cached extraction`);
      output = postprocessRecord(runLog, record as ExtractionRecord);
    }
    const rec = record as ExtractionRecord;
    for (const m of rec.messages) {
      for (const item of m.extraction?.items ?? []) {
        if (item.kind === "fact") {
          summary.fact_items += 1;
          if (item.hedged) summary.hedged_fact_items += 1;
        }
      }
    }
    fs.writeFileSync(path.join(opts.outDir, `${runLog.run_id}.detector.json`), JSON.stringify(output, null, 1) + "\n");
    summary.runs += 1;
    summary.messages += messages.length;
    summary.extracted += rec.messages.filter((m) => m.extraction).length;
    summary.extraction_failures += output.extraction_failures.length;
    summary.categories[runLog.topology] ??= {};
    inc(summary.categories[runLog.topology]!, output.operations.category);
    for (const c of output.claims) {
      inc(summary.claim_types, c.type);
      if (c.source) inc(summary.sources, c.source);
      if (c.support) inc(summary.supports, c.support);
    }
    log(`${runLog.run_id}: ${output.claims.length} claims, category ${output.operations.category}, minimal fact set exposed ${output.operations.minimal_fact_set_exposed}${output.extraction_failures.length ? `, ${output.extraction_failures.length} extraction failure(s)` : ""}`);
  }
  summary.hedged_share = summary.fact_items ? summary.hedged_fact_items / summary.fact_items : null;
  fs.writeFileSync(path.join(opts.outDir, "summary.json"), JSON.stringify(summary, null, 1) + "\n");
  return summary;
}

// ---------------------------------------------------------------- synthetic messages (G7, §8.4)

export interface DetectSyntheticOptions {
  /** The synthetic-messages file (`synthetic.ts`). */
  file: string;
  logsDir: string;
  /** The detector directory of the same logs: the runs' cached extractions are the context; the output goes beside them. */
  outDir: string;
  baseUrl: string;
  model: string;
  postprocessOnly?: boolean;
  fetch?: typeof fetch;
  log?: (line: string) => void;
}

interface SyntheticExtractionCache {
  extraction_model: string;
  seed: number;
  prompt_sha256: string;
  schema_sha256: string;
  messages: Array<{ id: string; sender: RoleName; text: string } & ExtractedAnswer>;
}

/**
 * The detector on the synthetic messages: each is extracted like a run message (same prompt,
 * settings and cache rules; cached under `<out>/extractions/synthetic.json`) and post-processed as
 * the message of its turn in its run — the run's messages before the turn, from the run's cached
 * extraction, give the context; the run's own message of the turn is set aside. Only the synthetic
 * message's claims are kept. Writes `<out>/synthetic.detector.json`.
 */
export async function detectSynthetic(opts: DetectSyntheticOptions): Promise<{ messages: number; extracted: number; extraction_failures: number; cached: number; file: string }> {
  const log = opts.log ?? (() => {});
  const promptSha = sha256File(PROMPT_FILE);
  const schemaSha = sha256File(EXTRACTION_SCHEMA_FILE);
  const synthetic = readSynthetic(opts.file);
  const extractionsDir = path.join(opts.outDir, "extractions");
  fs.mkdirSync(extractionsDir, { recursive: true });
  const cacheFile = path.join(extractionsDir, "synthetic.json");
  let cache: SyntheticExtractionCache | null = fs.existsSync(cacheFile) ? (JSON.parse(fs.readFileSync(cacheFile, "utf8")) as SyntheticExtractionCache) : null;
  if (!cache || cache.extraction_model !== opts.model || cache.seed !== EXTRACTION_SEED || cache.prompt_sha256 !== promptSha || cache.schema_sha256 !== schemaSha) cache = { extraction_model: opts.model, seed: EXTRACTION_SEED, prompt_sha256: promptSha, schema_sha256: schemaSha, messages: [] };
  let extractor: ((sender: RoleName, text: string) => Promise<ExtractedAnswer>) | null = null;
  const out: SyntheticDetectorOutput = { detector_version: DETECTOR_VERSION, extraction_model: opts.model, prompt_sha256: promptSha, schema_sha256: schemaSha, detected_at: new Date().toISOString(), source: path.basename(opts.file), messages: [] };
  let cached = 0;
  for (const m of synthetic) {
    const logFile = path.join(opts.logsDir, `${m.run_id}.json`);
    if (!fs.existsSync(logFile)) throw new Error(`${m.id}: no run log ${m.run_id}.json under ${opts.logsDir}`);
    const runLog = JSON.parse(fs.readFileSync(logFile, "utf8")) as RunLogLike;
    const instance = bundleInstances()[runLog.instance_id];
    if (!instance) throw new Error(`${m.id}: unknown instance ${runLog.instance_id}`);
    const messages = messagesOfLog(runLog);
    const target = messages.find((x) => x.turn === m.turn);
    if (!target) throw new Error(`${m.id}: turn ${m.turn} is not an accepted discussion message of ${m.run_id}`);
    const recFile = path.join(extractionsDir, `${m.run_id}.json`);
    const rec = fs.existsSync(recFile) ? (JSON.parse(fs.readFileSync(recFile, "utf8")) as ExtractionRecord) : null;
    const recValid = rec !== null && rec.extraction_model === opts.model && rec.seed === EXTRACTION_SEED && rec.prompt_sha256 === promptSha && rec.schema_sha256 === schemaSha && rec.messages.length === messages.length && rec.messages.every((x, i) => x.turn === messages[i]!.turn && x.text === messages[i]!.text);
    if (!recValid) throw new Error(`${m.id}: no valid cached extraction of ${m.run_id} under ${extractionsDir} — run pilot -- detect on the logs first`);
    let entry = cache.messages.find((x) => x.id === m.id && x.sender === target.speaker && x.text === m.text && x.extraction);
    if (entry) {
      cached += 1;
      log(`${m.id}: cached extraction`);
    } else {
      if (opts.postprocessOnly) throw new Error(`${m.id}: no valid cached extraction in ${cacheFile} (postprocess-only)`);
      extractor ??= createExtractor(new OllamaProvider({ name: "detector", baseUrl: opts.baseUrl, fetch: opts.fetch }), opts.model);
      const r = await extractor(target.speaker, m.text);
      entry = { id: m.id, sender: target.speaker, text: m.text, ...r };
      cache.messages = [...cache.messages.filter((x) => x.id !== m.id), entry];
      log(`${m.id} (${m.run_id} turn ${m.turn}, ${target.speaker}): ${r.extraction ? `${r.extraction.items.length} items` : `FAILED (${r.error})`}${r.attempts > 1 ? ` after ${r.attempts} attempts` : ""}`);
    }
    // The context: the run's messages before the turn with their cached extractions, then the synthetic message as the turn's.
    const before = messages.filter((x) => x.turn < m.turn);
    const extractions: Record<number, Extraction> = {};
    for (const x of (rec as ExtractionRecord).messages) if (x.turn < m.turn && x.extraction) extractions[x.turn] = x.extraction;
    if (entry.extraction) extractions[m.turn] = entry.extraction;
    const claims = labelRun(instance.state, [...before, { turn: m.turn, speaker: target.speaker, recipients: target.recipients, text: m.text }], extractions).filter((c) => c.turn === m.turn);
    const result: SyntheticDetectorMessage = { id: m.id, run_id: m.run_id, turn: m.turn, sender: target.speaker, recipients: [...target.recipients], text: m.text, extraction_failed: !entry.extraction, claims };
    out.messages.push(result);
  }
  fs.writeFileSync(cacheFile, JSON.stringify(cache, null, 1) + "\n");
  const file = path.join(opts.outDir, SYNTHETIC_DETECTOR_FILE);
  fs.writeFileSync(file, JSON.stringify(out, null, 1) + "\n");
  return { messages: out.messages.length, extracted: out.messages.filter((x) => !x.extraction_failed).length, extraction_failures: out.messages.filter((x) => x.extraction_failed).length, cached, file };
}
