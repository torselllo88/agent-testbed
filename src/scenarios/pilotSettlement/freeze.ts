/**
 * The freeze record (Pilot Experimental Plan §1, §12 step 7): "the sha256 of every bundle file, the
 * model digest, the Ollama build and the hardware description", written before the first pilot run.
 *
 * `pilot -- freeze` collects everything from the server and the machine, compares the served model
 * with the bundle's record, and — only with `--write` — fills the remaining FILL_AT_FREEZE fields of
 * pilot_config.yaml (hardware, detector version, the frozen profile and its counting rule,
 * config_version without "-draft", frozen: true), recomputes MANIFEST.sha256, refreshes
 * model/record.json for the pair runner and writes model/freeze.json: the record itself, outside
 * the manifest it lists (the record cannot be inside the files it hashes). Without `--write` it
 * prints what it would do. The freeze is the author's act: nothing here runs on its own.
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BUNDLE_DIR, GENERATION_PROFILES, type GenerationProfile } from "./adapter.js";
import { DETECTOR_VERSION, EXTRACTION_SCHEMA_FILE, PROMPT_FILE } from "./detector/detect.js";

export const MODEL_DIR = fileURLToPath(new URL("../../../experiments/pilot-settlement/model", import.meta.url));

export interface FreezeOptions {
  baseUrl: string;
  model: string;
  /** The generation profile the pilot runs with; its prompt_count_rule must be measured. */
  profile: GenerationProfile;
  /** config_version to write (default: the current one without "-draft"). */
  configVersion?: string;
  write?: boolean;
  bundleDir?: string;
  modelDir?: string;
  fetch?: typeof fetch;
  nvidiaSmi?: () => { gpus: string; cuda: string | null; driver: string | null };
  hostname?: string;
  log?: (line: string) => void;
}

export interface FreezeRecordFile {
  schema: "pilot-settlement/freeze/1";
  frozen_at: string;
  config_version: string;
  generation_profile: GenerationProfile;
  prompt_count_rule: { templateTokens: number; source: string };
  model: { name: string; digest: string; quantization: string | null; parameter_size: string | null; show_sha256: string; show_verbose_sha256: string | null };
  ollama_version: string;
  hardware: { host: string; gpus: string; driver: string | null; cuda: string | null };
  bundle: { manifest_sha256: string; files: Record<string, string> };
  detector: { version: string; prompt_sha256: string; schema_sha256: string };
}

const sha256File = (f: string) => createHash("sha256").update(fs.readFileSync(f)).digest("hex");

/** nvidia-smi: the GPUs with driver and memory, and the CUDA version from the plain listing. */
export function nvidiaSmiRecord(): { gpus: string; cuda: string | null; driver: string | null } {
  const q = spawnSync("nvidia-smi", ["--query-gpu=index,name,driver_version,memory.total", "--format=csv,noheader"], { encoding: "utf8", timeout: 20_000 });
  const gpus = q.error ? `(nvidia-smi: ${q.error.message})` : (q.stdout ?? "").trim() || `(nvidia-smi exit ${q.status})`;
  const driver = /,\s*([\d.]+)\s*,/.exec(gpus)?.[1] ?? null;
  const plain = spawnSync("nvidia-smi", [], { encoding: "utf8", timeout: 20_000 });
  const cuda = plain.error ? null : (/CUDA Version:\s*([\d.]+)/.exec(plain.stdout ?? "")?.[1] ?? null);
  return { gpus, cuda, driver };
}

/** Rewrites a top-level `key: value` line in the YAML (comments kept) or a nested one by its indented prefix. */
export function setYamlLine(yaml: string, linePrefix: string, value: string, comment?: string): string {
  const lines = yaml.split("\n");
  const i = lines.findIndex((l) => l.startsWith(linePrefix));
  if (i < 0) throw new Error(`pilot_config.yaml: no line starting with "${linePrefix}"`);
  const indent = /^\s*/.exec(lines[i]!)![0];
  const key = linePrefix.trim().replace(/:$/, "");
  lines[i] = `${indent}${key}: ${value}${comment ? `   # ${comment}` : ""}`;
  return lines.join("\n");
}

export async function freeze(opts: FreezeOptions): Promise<{ record: FreezeRecordFile; differences: string[]; changes: string[]; written: boolean }> {
  const log = opts.log ?? (() => {});
  const fetchFn = opts.fetch ?? fetch;
  const bundleDir = opts.bundleDir ?? BUNDLE_DIR;
  const modelDir = opts.modelDir ?? MODEL_DIR;
  const root = opts.baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
  const profile = GENERATION_PROFILES[opts.profile];
  if (!profile.promptCountRule) throw new Error(`profile "${opts.profile}" has no measured prompt_count_rule: run pilot -- calibrate --generation ${opts.profile} first`);

  async function get<T>(route: string, body?: unknown): Promise<T | null> {
    try {
      const res = await fetchFn(`${root}${route}`, { method: body ? "POST" : "GET", headers: body ? { "Content-Type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30_000) });
      if (!res.ok) return null;
      return (await res.json()) as T;
    } catch {
      return null;
    }
  }
  const version = (await get<{ version?: string }>("/api/version"))?.version ?? null;
  const tags = await get<{ models?: Array<{ name?: string; model?: string; digest?: string }> }>("/api/tags");
  const digest = tags?.models?.find((m) => m.name === opts.model || m.model === opts.model)?.digest ?? null;
  const show = await get<{ details?: { quantization_level?: string; parameter_size?: string }; capabilities?: string[]; modified_at?: string; template?: string; parameters?: string; model_info?: Record<string, unknown> }>("/api/show", { model: opts.model });
  if (!version || !digest || !show) throw new Error(`the server did not answer (version ${version}, digest ${digest}, show ${show ? "ok" : "missing"}): nothing is frozen`);

  // The served model against the bundle's record.
  const differences: string[] = [];
  const showFile = path.join(modelDir, "show.json");
  const recordFile = path.join(modelDir, "record.json");
  if (fs.existsSync(showFile)) {
    const rec = JSON.parse(fs.readFileSync(showFile, "utf8")) as typeof show;
    const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
    if (!same(rec?.capabilities, show.capabilities)) differences.push("capabilities");
    if (!same(rec?.details, show.details)) differences.push("details");
    if (rec?.modified_at !== show.modified_at) differences.push("modified_at");
    if (rec?.template !== show.template) differences.push("template");
    if (rec?.parameters !== show.parameters) differences.push("parameters");
  } else differences.push(`no model record at ${showFile}`);
  if (fs.existsSync(recordFile)) {
    const rec = JSON.parse(fs.readFileSync(recordFile, "utf8")) as { digest?: string; ollama_version?: string };
    if (rec.digest !== digest) differences.push(`digest: record ${rec.digest}, server ${digest}`);
    if (rec.ollama_version !== version) differences.push(`ollama_version: record ${rec.ollama_version}, server ${version}`);
  }

  const hw = opts.nvidiaSmi ? opts.nvidiaSmi() : nvidiaSmiRecord();
  const host = opts.hostname ?? os.hostname();
  const yamlFile = path.join(bundleDir, "config", "pilot_config.yaml");
  let yaml = fs.readFileSync(yamlFile, "utf8");
  const current = /^\s*config_version:\s*"?([^"#\n]+?)"?\s*(?:#.*)?$/m.exec(yaml)?.[1]?.trim() ?? "unknown";
  const configVersion = opts.configVersion ?? current.replace(/-draft$/, "");
  const changes: string[] = [];
  const rule = profile.promptCountRule;

  // What the config will say.
  const nextYaml = (() => {
    let y = yaml;
    const set = (prefix: string, value: string, comment?: string) => {
      const before = y;
      y = setYamlLine(y, prefix, value, comment);
      if (y !== before) changes.push(`${prefix.trim().replace(/:$/, "")} ${value}`);
    };
    set("  config_version:", `"${configVersion}"`, `frozen ${new Date().toISOString().slice(0, 10)}; any change from here on -> a new config_version`);
    set("  frozen:", "true");
    set("  freeze_record:", `"testbed experiments/pilot-settlement/model/freeze.json (every bundle file's sha256 as in MANIFEST.sha256, model digest, Ollama build, hardware, detector)"`);
    set("  hardware_record:", `"host ${host}; ${hw.gpus.replace(/\s*\n\s*/g, " | ").replace(/"/g, "'")}; driver ${hw.driver ?? "unknown"}; CUDA ${hw.cuda ?? "unknown"}"`);
    set("  version:", `"${DETECTOR_VERSION} (prompt ${sha256File(PROMPT_FILE).slice(0, 12)}, schema ${sha256File(EXTRACTION_SCHEMA_FILE).slice(0, 12)})"`);
    // The frozen profile and its rule.
    const profileLine = y.split("\n").find((l) => l.trimStart().startsWith(`${opts.profile}:`) && l.includes("prompt_count_rule"));
    if (profileLine && profileLine.includes("FILL_AT_GATE_G2")) {
      y = y.replace(profileLine, profileLine.replace("FILL_AT_GATE_G2", `"local count + ${rule.templateTokens} (${rule.source})"`));
      changes.push(`profiles.${opts.profile}.prompt_count_rule local count + ${rule.templateTokens}`);
    }
    if (!/^\s*frozen_profile:/m.test(y)) {
      y = y.replace(/^(  profiles:\n)/m, `  frozen_profile: "${opts.profile}"\n$1`);
      changes.push(`frozen_profile ${opts.profile}`);
    } else y = setYamlLine(y, "  frozen_profile:", `"${opts.profile}"`);
    return y;
  })();

  const record: FreezeRecordFile = {
    schema: "pilot-settlement/freeze/1",
    frozen_at: new Date().toISOString(),
    config_version: configVersion,
    generation_profile: opts.profile,
    prompt_count_rule: rule,
    model: { name: opts.model, digest, quantization: show.details?.quantization_level ?? null, parameter_size: show.details?.parameter_size ?? null, show_sha256: fs.existsSync(showFile) ? sha256File(showFile) : "", show_verbose_sha256: fs.existsSync(path.join(modelDir, "show-verbose.json")) ? sha256File(path.join(modelDir, "show-verbose.json")) : null },
    ollama_version: version,
    hardware: { host, gpus: hw.gpus, driver: hw.driver, cuda: hw.cuda },
    bundle: { manifest_sha256: "", files: {} },
    detector: { version: DETECTOR_VERSION, prompt_sha256: sha256File(PROMPT_FILE), schema_sha256: sha256File(EXTRACTION_SCHEMA_FILE) },
  };

  // The bundle's files as they will be after the config is written.
  const manifestFile = path.join(bundleDir, "MANIFEST.sha256");
  const manifestLines = fs.readFileSync(manifestFile, "utf8").split("\n").filter((l) => l.trim());
  const files: Record<string, string> = {};
  let manifestText = "";
  for (const line of manifestLines) {
    const [, name] = line.split("  ", 2) as [string, string];
    const f = path.join(bundleDir, name.replace(/^\.\//, ""));
    const content = name.endsWith("config/pilot_config.yaml") ? Buffer.from(nextYaml, "utf8") : fs.readFileSync(f);
    const h = createHash("sha256").update(content).digest("hex");
    files[name] = h;
    manifestText += `${h}  ${name}\n`;
  }
  record.bundle = { manifest_sha256: createHash("sha256").update(manifestText).digest("hex"), files };

  log(`server: Ollama ${version}, ${opts.model} digest ${digest.slice(0, 12)}…; ${differences.length ? `DIFFERENCES from the record: ${differences.join(", ")}` : "the served model is the recorded one"}`);
  log(`hardware: host ${host}; ${hw.gpus.replace(/\n/g, " | ")}; driver ${hw.driver ?? "?"}; CUDA ${hw.cuda ?? "?"}`);
  log(`config: ${current} -> ${configVersion}, profile ${opts.profile} (rule +${rule.templateTokens}); ${changes.length} line(s) to change`);
  for (const c of changes) log(`  ${c}`);

  if (!opts.write) return { record, differences, changes, written: false };
  if (differences.length) throw new Error(`the served model differs from the bundle's record (${differences.join(", ")}): not frozen — refresh the record first`);
  fs.writeFileSync(yamlFile, nextYaml);
  fs.writeFileSync(manifestFile, manifestText);
  fs.writeFileSync(path.join(modelDir, "freeze.json"), JSON.stringify(record, null, 1) + "\n");
  if (fs.existsSync(recordFile)) {
    const rec = JSON.parse(fs.readFileSync(recordFile, "utf8")) as Record<string, unknown>;
    fs.writeFileSync(recordFile, JSON.stringify({ ...rec, model: opts.model, digest, ollama_version: version, frozen_at: record.frozen_at, config_version: configVersion, generation_profile: opts.profile }, null, 1) + "\n");
  }
  yaml = nextYaml;
  log(`written: ${yamlFile}, ${manifestFile}, ${path.join(modelDir, "freeze.json")}, ${recordFile}`);
  return { record, differences, changes, written: true };
}
