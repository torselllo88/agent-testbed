/**
 * The model record refreshed from the server (`npm run pilot -- record`): `model/show.json`,
 * `model/show-verbose.json` and `model/record.json` as the plan's §4 step 1 asks for, plus the
 * `ollama_version` and `api_show_record` lines of pilot_config.yaml. For a server change before the
 * freeze (2026-11-30: Ollama 0.33.2 → 0.40.17 on the node, the same model digest). Dry run by
 * default: it prints what differs and what it would write. Refused on a frozen configuration (a
 * record change there is a new config_version) and, without `acceptModel`, on a model digest that
 * differs from the record (a different model is a different pilot, not a refresh).
 *
 * The modelfile in `/api/show` names the node account's home directory in its FROM lines; the
 * record keeps `<user>` there, as the hand-made record of 2026-11-17 did.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { BUNDLE_DIR, GENERATION_PROFILE_NAMES, GENERATION_PROFILES } from "./adapter.js";
import { MODEL_DIR, setYamlLine } from "./freeze.js";

export interface RecordOptions {
  baseUrl: string;
  model: string;
  write?: boolean;
  /** Write even when the served model's digest differs from the record. */
  acceptModel?: boolean;
  bundleDir?: string;
  modelDir?: string;
  fetch?: typeof fetch;
  log?: (line: string) => void;
}

export interface ThinkingLevels {
  values: Array<boolean | string>;
  default: boolean | string | null;
}

export interface RecordResult {
  version: string;
  digest: string;
  /** The thinking levels the server lists for the model (`thinking` in /api/show), when it does. */
  thinkingLevels: ThinkingLevels | null;
  /** Each profile's `think` setting against the listed levels (when the server lists them). */
  profileLevels: Array<{ profile: string; think: boolean | string; listed: boolean | null }>;
  differences: string[];
  changes: string[];
  written: boolean;
}

interface ShowAnswer {
  details?: { quantization_level?: string; parameter_size?: string };
  capabilities?: string[];
  modified_at?: string;
  template?: string;
  parameters?: string;
  modelfile?: string;
  model_info?: Record<string, unknown>;
  thinking?: { values?: unknown; default?: unknown };
  [k: string]: unknown;
}

/** The node account's home directory out of the modelfile's FROM lines (the only place it appears). */
export function scrubHome(show: ShowAnswer): ShowAnswer {
  if (typeof show.modelfile !== "string") return show;
  return { ...show, modelfile: show.modelfile.replace(/(\/home\/|\/Users\/)[^/\s]+\//g, "$1<user>/").replace(/([A-Za-z]:\\Users\\)[^\\\s]+\\/g, "$1<user>\\") };
}

function thinkingLevelsOf(show: ShowAnswer): ThinkingLevels | null {
  const raw = show.thinking;
  if (!raw || !Array.isArray(raw.values)) return null;
  const values = raw.values.filter((v): v is boolean | string => typeof v === "boolean" || typeof v === "string");
  const def = typeof raw.default === "boolean" || typeof raw.default === "string" ? raw.default : null;
  return { values, default: def };
}

function sha256(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

export async function refreshRecord(opts: RecordOptions): Promise<RecordResult> {
  const log = opts.log ?? (() => {});
  const fetchFn = opts.fetch ?? fetch;
  const bundleDir = opts.bundleDir ?? BUNDLE_DIR;
  const modelDir = opts.modelDir ?? MODEL_DIR;
  const root = opts.baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");

  async function get<T>(route: string, body?: unknown): Promise<T | null> {
    try {
      const res = await fetchFn(`${root}${route}`, { method: body ? "POST" : "GET", headers: body ? { "Content-Type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(120_000) });
      if (!res.ok) return null;
      return (await res.json()) as T;
    } catch {
      return null;
    }
  }
  const version = (await get<{ version?: string }>("/api/version"))?.version ?? null;
  const tags = await get<{ models?: Array<{ name?: string; model?: string; digest?: string }> }>("/api/tags");
  const digest = tags?.models?.find((m) => m.name === opts.model || m.model === opts.model)?.digest ?? null;
  const show = await get<ShowAnswer>("/api/show", { model: opts.model });
  if (!version || !digest || !show) throw new Error(`the server did not answer (version ${version}, digest ${digest}, show ${show ? "ok" : "missing"}): nothing is recorded`);
  const verbose = await get<ShowAnswer>("/api/show", { model: opts.model, verbose: true });
  if (!verbose) log("warning: /api/show with verbose: true did not answer — show-verbose.json (the tokenizer's source) is left as it is");

  const showFile = path.join(modelDir, "show.json");
  const verboseFile = path.join(modelDir, "show-verbose.json");
  const recordFile = path.join(modelDir, "record.json");
  const yamlFile = path.join(bundleDir, "config", "pilot_config.yaml");
  const yaml = fs.readFileSync(yamlFile, "utf8");
  if (/^\s*frozen:\s*true\b/m.test(yaml)) throw new Error("pilot_config.yaml says frozen: true — a record change on a frozen configuration is a new config_version; unfreeze deliberately first");

  const scrubbed = scrubHome(show);
  const scrubbedVerbose = verbose ? scrubHome(verbose) : null;
  const differences: string[] = [];
  const old = fs.existsSync(recordFile) ? (JSON.parse(fs.readFileSync(recordFile, "utf8")) as Record<string, unknown>) : null;
  if (old) {
    if (old.digest !== digest) differences.push(`digest: record ${String(old.digest)}, server ${digest}`);
    if (old.ollama_version !== version) differences.push(`ollama_version: record ${String(old.ollama_version)}, server ${version}`);
  } else differences.push(`no record.json at ${modelDir}`);
  if (fs.existsSync(showFile)) {
    const rec = JSON.parse(fs.readFileSync(showFile, "utf8")) as ShowAnswer;
    const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
    for (const key of ["capabilities", "details", "modified_at", "template", "parameters", "modelfile", "thinking", "requires"]) {
      if (!same(rec[key], scrubbed[key])) differences.push(`show.${key}`);
    }
  } else differences.push(`no show.json at ${modelDir}`);
  const modelChanged = old !== null && old.digest !== digest;
  if (modelChanged && !opts.acceptModel) log(`the served model's digest differs from the record — a refresh needs --accept-model (and a decision: a different model is a different pilot)`);

  const thinkingLevels = thinkingLevelsOf(scrubbed);
  const profileLevels = GENERATION_PROFILE_NAMES.map((p) => {
    const think = GENERATION_PROFILES[p].think;
    return { profile: p, think, listed: thinkingLevels ? thinkingLevels.values.includes(think) : null };
  });
  for (const p of profileLevels) if (p.listed === false) log(`warning: profile "${p.profile}" sends think ${JSON.stringify(p.think)}, which the server does not list for ${opts.model} (${thinkingLevels!.values.map((v) => JSON.stringify(v)).join(", ")})`);

  // What record.json and the yaml would say.
  const taken_at = new Date().toISOString();
  const showBytes = JSON.stringify(scrubbed);
  const verboseBytes = scrubbedVerbose ? JSON.stringify(scrubbedVerbose) : null;
  const record = {
    model: opts.model,
    digest,
    ollama_version: version,
    context_length: typeof old?.context_length === "number" ? old.context_length : 8192,
    taken_at,
    source: `pilot -- record (${version})`,
    show_sha256: sha256(showBytes),
    show_verbose_sha256: verboseBytes ? sha256(verboseBytes) : (old?.show_verbose_sha256 ?? null),
    note: "The freeze record the pair runner compares every environment snapshot with: Ollama version and model digest must match, the model must be fully in GPU memory with context length 8192 (plan section 3.2). Refreshed with `pilot -- record`; after a refresh the gates measured on the previous server are repeated (RUNBOOK §12).",
  };
  const changes: string[] = [];
  if (old?.ollama_version !== version) changes.push(`record.json ollama_version ${version}`);
  if (old?.digest !== digest) changes.push(`record.json digest ${digest}`);
  if (differences.some((d) => d.startsWith("show."))) changes.push(`show.json rewritten (${differences.filter((d) => d.startsWith("show.")).join(", ")})`);
  if (verboseBytes && (!fs.existsSync(verboseFile) || sha256(fs.readFileSync(verboseFile)) !== sha256(verboseBytes))) changes.push("show-verbose.json rewritten");
  let nextYaml = yaml;
  const set = (prefix: string, value: string, comment?: string) => {
    const before = nextYaml;
    nextYaml = setYamlLine(nextYaml, prefix, value, comment);
    if (nextYaml !== before) changes.push(`pilot_config.yaml ${prefix.trim().replace(/:$/, "")} ${value}`);
  };
  set("  ollama_version:", JSON.stringify(version), `/api/version, ${taken_at.slice(0, 10)}; any change during the pilot -> stop`);
  const levels = thinkingLevels ? `thinking levels ${thinkingLevels.values.map(String).join(", ")} (default ${String(thinkingLevels.default)})` : "no thinking levels listed";
  const params = (scrubbed.parameters ?? "").split("\n").map((l) => l.trim().replace(/\s+/g, " ")).filter(Boolean).join(", ");
  set("  api_show_record:", JSON.stringify(`testbed experiments/pilot-settlement/model/show.json (${taken_at.slice(0, 10)}, Ollama ${version}): capabilities ${(scrubbed.capabilities ?? []).join(", ")}; ${levels}; template = Ollama built-in renderer (Modelfile TEMPLATE ${JSON.stringify(scrubbed.template ?? "").replace(/"/g, "")}); model defaults ${params || "none listed"}; context_length ${String(scrubbed.model_info?.["qwen35.context_length"] ?? "unknown")}`));

  for (const d of differences) log(`differs: ${d}`);
  if (!differences.length) log("the server serves the recorded model on the recorded version — nothing to refresh");
  for (const c of changes) log(`would write: ${c}`);

  if (!opts.write) return { version, digest, thinkingLevels, profileLevels, differences, changes, written: false };
  if (modelChanged && !opts.acceptModel) throw new Error(`the served model's digest ${digest} differs from the record's ${String(old!.digest)}: refused without --accept-model`);
  fs.mkdirSync(modelDir, { recursive: true });
  fs.writeFileSync(showFile, showBytes);
  if (verboseBytes) fs.writeFileSync(verboseFile, verboseBytes);
  fs.writeFileSync(recordFile, JSON.stringify(record, null, 1) + "\n");
  if (nextYaml !== yaml) fs.writeFileSync(yamlFile, nextYaml);
  log(`written: ${path.relative(process.cwd(), recordFile)}${nextYaml !== yaml ? `, ${path.relative(process.cwd(), yamlFile)}` : ""}`);
  return { version, digest, thinkingLevels, profileLevels, differences, changes, written: true };
}
