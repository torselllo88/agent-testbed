import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BUNDLE_DIR } from "../../src/scenarios/pilotSettlement/adapter.js";
import { freeze, MODEL_DIR } from "../../src/scenarios/pilotSettlement/freeze.js";

/**
 * The freeze record on a scratch copy of the bundle's config, manifest and model record: a dry run
 * changes nothing, a write fills the FILL_AT_FREEZE fields, recomputes a valid manifest and writes
 * the record; a served model that differs from the record, or a profile without a measured
 * counting rule, is refused.
 */

const serverRecord = JSON.parse(fs.readFileSync(path.join(MODEL_DIR, "show.json"), "utf8")) as Record<string, unknown>;
const modelRecord = JSON.parse(fs.readFileSync(path.join(MODEL_DIR, "record.json"), "utf8")) as { digest: string; ollama_version: string };

function scripted(o: { version?: string; digest?: string; show?: Record<string, unknown> } = {}) {
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const fetchFn: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/api/version")) return json(200, { version: o.version ?? modelRecord.ollama_version });
    if (url.endsWith("/api/tags")) return json(200, { models: [{ name: "qwen3.8:27b", model: "qwen3.8:27b", digest: o.digest ?? modelRecord.digest }] });
    if (url.endsWith("/api/show")) return json(200, o.show ?? serverRecord);
    return json(404, {});
  };
  return fetchFn;
}
/**
 * The real bundle has been frozen (2026-12-02, config_version 0.3.3, profile non_thinking): the scratch
 * copy is put back into the state a freeze starts from, so the tests exercise the freeze itself.
 */
function unfreeze(bundleDir: string, modelDir: string): void {
  const yamlFile = path.join(bundleDir, "config/pilot_config.yaml");
  const yaml = fs
    .readFileSync(yamlFile, "utf8")
    .replace(/^  config_version: "0\.3\.3".*$/m, '  config_version: "0.3.3-draft"')
    .replace(/^  frozen: true$/m, "  frozen: false")
    .replace(/^  freeze_record: ".*"$/m, "  freeze_record: FILL_AT_FREEZE")
    .replace(/^  hardware_record: ".*"$/m, "  hardware_record: FILL_AT_FREEZE")
    .replace(/^  frozen_profile: ".*"\r?\n/m, "")
    .replace(/^  version: "pilot-settlement\/detector .*"$/m, "  version: FILL_AT_FREEZE");
  if (/^  frozen: true|^  frozen_profile:/m.test(yaml)) throw new Error("the scratch config is still frozen");
  fs.writeFileSync(yamlFile, yaml);
  const recordFile = path.join(modelDir, "record.json");
  const { frozen_at: _a, config_version: _b, generation_profile: _c, ...record } = JSON.parse(fs.readFileSync(recordFile, "utf8")) as Record<string, unknown>;
  fs.writeFileSync(recordFile, JSON.stringify(record, null, 1));
}
const nvidia = () => ({ gpus: "0, NVIDIA A30, 580.65.06, 24576 MiB", cuda: "13.0", driver: "580.65.06" });

describe("pilot settlement: the freeze record", () => {
  let dir: string;
  let bundleDir: string;
  let modelDir: string;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "pilot-freeze-"));
    bundleDir = path.join(dir, "bundle");
    modelDir = path.join(dir, "model");
    // A scratch bundle: the real files the manifest lists, copied, so the manifest can be recomputed.
    for (const line of fs.readFileSync(path.join(BUNDLE_DIR, "MANIFEST.sha256"), "utf8").split(/\r?\n/).filter((l) => l.trim())) {
      const name = line.trim().split("  ")[1]!.replace(/^\.\//, "");
      fs.mkdirSync(path.dirname(path.join(bundleDir, name)), { recursive: true });
      fs.copyFileSync(path.join(BUNDLE_DIR, name), path.join(bundleDir, name));
    }
    fs.copyFileSync(path.join(BUNDLE_DIR, "MANIFEST.sha256"), path.join(bundleDir, "MANIFEST.sha256"));
    fs.mkdirSync(modelDir);
    for (const f of ["show.json", "record.json"]) fs.copyFileSync(path.join(MODEL_DIR, f), path.join(modelDir, f));
    unfreeze(bundleDir, modelDir);
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("a dry run collects the record and lists the changes without touching a file", async () => {
    const before = fs.readFileSync(path.join(bundleDir, "config/pilot_config.yaml"), "utf8");
    const lines: string[] = [];
    const r = await freeze({ baseUrl: "http://fake:11434", model: "qwen3.8:27b", profile: "thinking", bundleDir, modelDir, fetch: scripted(), nvidiaSmi: nvidia, hostname: "pvgpu1", log: (l) => lines.push(l) });
    expect(r.written).toBe(false);
    expect(r.differences).toEqual([]);
    expect(r.record).toMatchObject({ schema: "pilot-settlement/freeze/1", config_version: "0.3.3", generation_profile: "thinking", prompt_count_rule: { templateTokens: 15 }, ollama_version: modelRecord.ollama_version, hardware: { host: "pvgpu1", cuda: "13.0", driver: "580.65.06" } });
    expect(r.record.model.digest).toBe(modelRecord.digest);
    expect(Object.keys(r.record.bundle.files)).toHaveLength(27);
    expect(r.changes.join("\n")).toMatch(/config_version "0.3.3"/);
    expect(r.changes.join("\n")).toMatch(/frozen true/);
    expect(r.changes.join("\n")).toMatch(/frozen_profile thinking/);
    expect(fs.readFileSync(path.join(bundleDir, "config/pilot_config.yaml"), "utf8")).toBe(before);
    expect(fs.existsSync(path.join(modelDir, "freeze.json"))).toBe(false);
    expect(lines.some((l) => l.includes("the served model is the recorded one"))).toBe(true);
  });

  it("refuses a served model that differs from the record", async () => {
    const other = await freeze({ baseUrl: "http://fake:11434", model: "qwen3.8:27b", profile: "thinking", bundleDir, modelDir, fetch: scripted({ digest: "sha256-other" }), nvidiaSmi: nvidia });
    expect(other.differences.join(" ")).toMatch(/digest: record/);
    await expect(freeze({ baseUrl: "http://fake:11434", model: "qwen3.8:27b", profile: "thinking", bundleDir, modelDir, fetch: scripted({ digest: "sha256-other" }), nvidiaSmi: nvidia, write: true })).rejects.toThrow(/differs from the bundle's record/);
    expect(fs.existsSync(path.join(modelDir, "freeze.json"))).toBe(false);
  });

  it("writes the config, a valid manifest, the record and the pair runner's record", async () => {
    const r = await freeze({ baseUrl: "http://fake:11434", model: "qwen3.8:27b", profile: "thinking", configVersion: "1.0.0", bundleDir, modelDir, fetch: scripted(), nvidiaSmi: nvidia, hostname: "pvgpu1", write: true });
    expect(r.written).toBe(true);
    const yaml = fs.readFileSync(path.join(bundleDir, "config/pilot_config.yaml"), "utf8");
    expect(yaml).toMatch(/^  config_version: "1\.0\.0"/m);
    expect(yaml).toMatch(/^  frozen: true/m);
    expect(yaml).toMatch(/^  freeze_record: "testbed experiments\/pilot-settlement\/model\/freeze\.json/m);
    expect(yaml).toMatch(/^  hardware_record: "host pvgpu1; 0, NVIDIA A30, 580\.65\.06, 24576 MiB; driver 580\.65\.06; CUDA 13\.0"/m);
    expect(yaml).toMatch(/^  frozen_profile: "thinking"/m);
    expect(yaml).toMatch(/^  version: "pilot-settlement\/detector 1\.0 \(prompt [0-9a-f]{12}, schema [0-9a-f]{12}\)"/m);
    expect(yaml).not.toMatch(/:\s*FILL_AT_FREEZE/); // no field left to fill (the header comment still names the convention)
    // The manifest lists every file with its current hash, the config included.
    const manifest = fs.readFileSync(path.join(bundleDir, "MANIFEST.sha256"), "utf8").split("\n").filter((l) => l.trim());
    expect(manifest).toHaveLength(27);
    for (const line of manifest) {
      const [digest, name] = line.split("  ") as [string, string];
      expect(createHash("sha256").update(fs.readFileSync(path.join(bundleDir, name.replace(/^\.\//, "")))).digest("hex"), name).toBe(digest);
    }
    const record = JSON.parse(fs.readFileSync(path.join(modelDir, "freeze.json"), "utf8")) as { config_version: string; bundle: { manifest_sha256: string; files: Record<string, string> } };
    expect(record.config_version).toBe("1.0.0");
    expect(record.bundle.files["./config/pilot_config.yaml"]).toBe(createHash("sha256").update(fs.readFileSync(path.join(bundleDir, "config/pilot_config.yaml"))).digest("hex"));
    expect(record.bundle.manifest_sha256).toBe(createHash("sha256").update(fs.readFileSync(path.join(bundleDir, "MANIFEST.sha256"))).digest("hex"));
    const pairRecord = JSON.parse(fs.readFileSync(path.join(modelDir, "record.json"), "utf8")) as { frozen_at?: string; config_version?: string; generation_profile?: string };
    expect(pairRecord).toMatchObject({ config_version: "1.0.0", generation_profile: "thinking" });
    expect(pairRecord.frozen_at).toBeTruthy();
    // A second freeze on the frozen config keeps it consistent (the profile line is already set).
    const again = await freeze({ baseUrl: "http://fake:11434", model: "qwen3.8:27b", profile: "thinking", configVersion: "1.0.0", bundleDir, modelDir, fetch: scripted(), nvidiaSmi: nvidia, hostname: "pvgpu1" });
    expect(again.changes.filter((c) => c.startsWith("config_version") || c.startsWith("frozen "))).toEqual([]);
  });
});
