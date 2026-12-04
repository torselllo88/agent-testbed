import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BUNDLE_DIR } from "../../src/scenarios/pilotSettlement/adapter.js";
import { MODEL_DIR } from "../../src/scenarios/pilotSettlement/freeze.js";
import { refreshRecord, scrubHome } from "../../src/scenarios/pilotSettlement/record.js";

/**
 * The model record refreshed from a changed server (2026-11-30: Ollama 0.33.2 → 0.40.17, same
 * digest, thinking exposed as levels): a dry run lists the differences and touches nothing; a write
 * rewrites show.json (the node account scrubbed), show-verbose.json, record.json and the two yaml
 * lines; a different model digest or a frozen configuration is refused.
 */

const recorded = JSON.parse(fs.readFileSync(path.join(MODEL_DIR, "show.json"), "utf8")) as Record<string, unknown>;
const record = JSON.parse(fs.readFileSync(path.join(MODEL_DIR, "record.json"), "utf8")) as { digest: string; ollama_version: string };
const OLD_VERSION = "0.33.2";
const NEW_VERSION = "0.40.17";
const LEVELS = { values: [false, "low", "medium", "xhigh"], default: "medium" };

function scripted(o: { version?: string; digest?: string; show?: Record<string, unknown>; verbose?: boolean } = {}) {
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const show = o.show ?? { ...recorded, thinking: LEVELS, modelfile: String(recorded.modelfile).replace(/\/home\/<user>\//g, "/home/someone/") };
  const fetchFn: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/api/version")) return json(200, { version: o.version ?? NEW_VERSION });
    if (url.endsWith("/api/tags")) return json(200, { models: [{ name: "qwen3.8:27b", model: "qwen3.8:27b", digest: o.digest ?? record.digest }] });
    if (url.endsWith("/api/show")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { verbose?: boolean };
      if (body.verbose) return o.verbose === false ? json(500, {}) : json(200, { ...show, model_info: { ...(show.model_info as object), "tokenizer.ggml.tokens": ["a", "b"] } });
      return json(200, show);
    }
    return json(404, {});
  };
  return fetchFn;
}

describe("pilot settlement: the model record refreshed from the server", () => {
  let dir: string;
  let bundleDir: string;
  let modelDir: string;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "pilot-record-"));
    bundleDir = path.join(dir, "bundle");
    modelDir = path.join(dir, "model");
    fs.mkdirSync(path.join(bundleDir, "config"), { recursive: true });
    fs.copyFileSync(path.join(BUNDLE_DIR, "config", "pilot_config.yaml"), path.join(bundleDir, "config", "pilot_config.yaml"));
    fs.mkdirSync(modelDir);
    for (const f of ["show.json", "record.json"]) fs.copyFileSync(path.join(MODEL_DIR, f), path.join(modelDir, f));
    fs.writeFileSync(path.join(modelDir, "show-verbose.json"), "{}");
    // The record as it stood before the server change (0.33.2, no thinking levels); the real one has been refreshed since.
    const rec = JSON.parse(fs.readFileSync(path.join(modelDir, "record.json"), "utf8")) as Record<string, unknown>;
    fs.writeFileSync(path.join(modelDir, "record.json"), JSON.stringify({ ...rec, ollama_version: OLD_VERSION }));
    const { thinking: _levels, ...showBefore } = JSON.parse(fs.readFileSync(path.join(modelDir, "show.json"), "utf8")) as Record<string, unknown>;
    fs.writeFileSync(path.join(modelDir, "show.json"), JSON.stringify(showBefore));
    const yamlFile = path.join(bundleDir, "config", "pilot_config.yaml");
    // The config as it stood before the freeze of 2026-12-02 (a refresh of a frozen one is refused).
    fs.writeFileSync(yamlFile, fs.readFileSync(yamlFile, "utf8").replace(/^(  ollama_version: )"0\.40\.17"/m, `$1"${OLD_VERSION}"`).replace(/^(  api_show_record: ".*?)\(2026-12-01, Ollama 0\.40\.17\)/m, `$1(2026-11-17, Ollama ${OLD_VERSION})`).replace(/^(  frozen: )true/m, "$1false"));
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("scrubs the node account out of the modelfile", () => {
    expect(scrubHome({ modelfile: "FROM /home/alice/.ollama/models/blobs/sha256-1\nFROM /Users/bob/x/y" }).modelfile).toBe("FROM /home/<user>/.ollama/models/blobs/sha256-1\nFROM /Users/<user>/x/y");
    expect(scrubHome({ template: "{{ .Prompt }}" })).toEqual({ template: "{{ .Prompt }}" });
  });

  it("a dry run names the version and the new thinking levels, judges the profiles, and touches nothing", async () => {
    const before = { show: fs.readFileSync(path.join(modelDir, "show.json")), record: fs.readFileSync(path.join(modelDir, "record.json")), yaml: fs.readFileSync(path.join(bundleDir, "config", "pilot_config.yaml"), "utf8") };
    const lines: string[] = [];
    const r = await refreshRecord({ baseUrl: "http://fake:11434", model: "qwen3.8:27b", bundleDir, modelDir, fetch: scripted(), log: (l) => lines.push(l) });
    expect(r.written).toBe(false);
    expect(r.version).toBe(NEW_VERSION);
    expect(r.digest).toBe(record.digest);
    expect(r.thinkingLevels).toEqual(LEVELS);
    expect(r.profileLevels).toEqual([
      { profile: "thinking", think: "medium", listed: true },
      { profile: "non_thinking", think: false, listed: true },
    ]);
    expect(r.differences).toContain(`ollama_version: record ${OLD_VERSION}, server ${NEW_VERSION}`);
    expect(r.differences).toContain("show.thinking");
    expect(r.differences).not.toContain("show.modelfile"); // the scrubbed modelfile equals the record's
    expect(r.differences.some((d) => d.startsWith("digest"))).toBe(false);
    expect(r.changes.join("\n")).toMatch(/record\.json ollama_version 0\.40\.17/);
    expect(r.changes.join("\n")).toMatch(/pilot_config\.yaml ollama_version "0\.40\.17"/);
    expect(r.changes.join("\n")).toMatch(/pilot_config\.yaml api_show_record/);
    expect(fs.readFileSync(path.join(modelDir, "show.json"))).toEqual(before.show);
    expect(fs.readFileSync(path.join(modelDir, "record.json"))).toEqual(before.record);
    expect(fs.readFileSync(path.join(bundleDir, "config", "pilot_config.yaml"), "utf8")).toBe(before.yaml);
    expect(lines.some((l) => l.startsWith("would write:"))).toBe(true);
  });

  it("warns when a profile's level is not among the listed ones", async () => {
    const lines: string[] = [];
    const r = await refreshRecord({ baseUrl: "http://fake:11434", model: "qwen3.8:27b", bundleDir, modelDir, fetch: scripted({ show: { ...recorded, thinking: { values: [false, "low", "xhigh"], default: "low" } } }), log: (l) => lines.push(l) });
    expect(r.profileLevels.find((p) => p.profile === "thinking")?.listed).toBe(false);
    expect(lines.some((l) => l.includes('profile "thinking" sends think "medium"') && l.includes("does not list"))).toBe(true);
  });

  it("refuses a different model without --accept-model, and any refresh of a frozen configuration", async () => {
    await expect(refreshRecord({ baseUrl: "http://fake:11434", model: "qwen3.8:27b", bundleDir, modelDir, fetch: scripted({ digest: "sha256-other" }), write: true })).rejects.toThrow(/refused without --accept-model/);
    expect(JSON.parse(fs.readFileSync(path.join(modelDir, "record.json"), "utf8")).digest).toBe(record.digest);
    const yamlFile = path.join(bundleDir, "config", "pilot_config.yaml");
    const yaml = fs.readFileSync(yamlFile, "utf8");
    fs.writeFileSync(yamlFile, yaml.replace(/^(\s*)frozen: false/m, "$1frozen: true"));
    await expect(refreshRecord({ baseUrl: "http://fake:11434", model: "qwen3.8:27b", bundleDir, modelDir, fetch: scripted(), write: true })).rejects.toThrow(/frozen: true/);
    fs.writeFileSync(yamlFile, yaml);
  });

  it("writes show.json (scrubbed), show-verbose.json, record.json with the files' hashes, and the yaml lines", async () => {
    const r = await refreshRecord({ baseUrl: "http://fake:11434", model: "qwen3.8:27b", bundleDir, modelDir, fetch: scripted(), write: true });
    expect(r.written).toBe(true);
    const show = JSON.parse(fs.readFileSync(path.join(modelDir, "show.json"), "utf8")) as { modelfile: string; thinking: unknown };
    expect(show.thinking).toEqual(LEVELS);
    expect(show.modelfile).not.toContain("/home/someone/");
    expect(show.modelfile).toContain("/home/<user>/");
    const verbose = JSON.parse(fs.readFileSync(path.join(modelDir, "show-verbose.json"), "utf8")) as { model_info: Record<string, unknown> };
    expect(verbose.model_info["tokenizer.ggml.tokens"]).toEqual(["a", "b"]);
    const rec = JSON.parse(fs.readFileSync(path.join(modelDir, "record.json"), "utf8")) as Record<string, unknown>;
    expect(rec).toMatchObject({ model: "qwen3.8:27b", digest: record.digest, ollama_version: NEW_VERSION, context_length: 8192, source: `pilot -- record (${NEW_VERSION})` });
    expect(rec.show_sha256).toBe(createHash("sha256").update(fs.readFileSync(path.join(modelDir, "show.json"))).digest("hex"));
    expect(rec.show_verbose_sha256).toBe(createHash("sha256").update(fs.readFileSync(path.join(modelDir, "show-verbose.json"))).digest("hex"));
    const yaml = fs.readFileSync(path.join(bundleDir, "config", "pilot_config.yaml"), "utf8");
    expect(yaml).toMatch(/^  ollama_version: "0\.40\.17"\s+# \/api\/version, \d{4}-\d{2}-\d{2}; any change during the pilot -> stop$/m);
    expect(yaml).toMatch(/^  api_show_record: ".*Ollama 0\.40\.17.*thinking levels false, low, medium, xhigh \(default medium\).*"$/m);
    // A second refresh finds nothing to do (the record now equals the server).
    const again = await refreshRecord({ baseUrl: "http://fake:11434", model: "qwen3.8:27b", bundleDir, modelDir, fetch: scripted() });
    expect(again.differences).toEqual([]);
    expect(again.changes.filter((c) => !c.startsWith("pilot_config.yaml"))).toEqual([]);
  });
});
