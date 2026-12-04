#!/usr/bin/env node
/**
 * The pilot's run logs (docs/scenarios/pilot-settlement.md).
 *
 *   npm run pilot -- export   (--batch <id> | --experiment <id>) --out <dir> [--db <dir>]
 *   npm run pilot -- validate <run_log.json>… [--python "<command>"]
 *   npm run pilot -- calibrate --base-url <url> --model <name> --out <file> [--worst-case] [--num-predict <n>] [--generation thinking|non_thinking]
 *   npm run pilot -- pairs --instances dev|pilot|<id,id,…> --endpoint <name> --base-url <url> --model <name> --out <dir>
 *                        [--kind discussion|controls] [--generation thinking|non_thinking] [--replicate <n>] [--first alternating|complete|ring]
 *                        [--resume] [--max-excluded <n>] [--db <dir>]   (pilot: the 40 instances in the seed-20261121 order, max-excluded 4)
 *   npm run pilot -- determinism --logs <dev logs dir> --base-url <url> --model <name> --out <file> [--instance <id>] [--generation thinking|non_thinking]
 *   npm run pilot -- detect --logs <logs dir> --base-url <url> --model <name> --out <dir> [--runs <id,id,…>] [--postprocess-only]
 *   npm run pilot -- g7 sample --logs <dev logs dir> --detector <detector dir> --out <dir> [--seed <n>] [--synthetic <file>]
 *   npm run pilot -- g7 score --gold <annotated half.json> --logs <dev logs dir> --detector <detector dir> [--out <file>]
 *   npm run pilot -- g7 agreement --a <annotation.json> --b <annotation.json> [--out <file>]
 *   npm run pilot -- freeze --base-url <url> --model <name> --generation thinking|non_thinking [--config-version <v>] [--write]
 *   npm run pilot -- record --base-url <url> --model <name> [--write] [--accept-model]
 *
 * export: one run log per run (schemas/run_log.schema.json of the bundle),
 * from the trace; thinking texts go to <run_id>.thinking.json next to it.
 * validate: the bundle's own tools/validate_run_log.py on each log, as an
 * independent check (a log that fails it is not structurally valid). The
 * validator is run with `uv run --no-project --with jsonschema python` by
 * default (uv in the user's home brings a current Python and the schema
 * package; the bundle's tools need Python ≥ 3.7); --python names another
 * interpreter command (e.g. "python3.12").
 * calibrate: gate G2 against the real server (plan §4 steps 1–4, and 6 with
 * --worst-case): model record, system-prompt counts, counting semantics
 * (prompt_count_rule), truncation canary; the report goes to --out.
 * pairs: the pair runner (plan §3.2): per instance preload, snapshot, first
 * run, snapshot, second run, snapshot; deviation re-executions; run logs
 * with the snapshots written to --out as each pair finishes.
 * determinism: gate G6 — 3 discussion and 2 final calls from the dev logs
 * and one public-only call, each 3× cold and 3× warm with the same seed
 * under snapshots; identical content passes.
 * detect: the exposure detector (plan §8) over the discussion logs of a
 * directory — the LLM extraction (cached per run under <out>/extractions/)
 * and the deterministic post-processing; one <run_id>.detector.json per run
 * and a summary.
 * g7: the detector's validation (plan §8.4, §8.5) — sample draws the two
 * halves of the validation set with their drafts, score computes the freeze
 * metrics of an annotated half, agreement compares two annotators.
 * freeze: the freeze record (plan §12 step 7) — collects version, digest,
 * hardware and the bundle's hashes, compares the served model with the
 * record, and with --write fills pilot_config.yaml, the manifest and
 * model/freeze.json. Without --write it only prints what it would do.
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { parseArgs } from "node:util";
import { openDb } from "../persistence/db.js";
import { EventRepository } from "../persistence/eventRepository.js";
import { ExperimentRepository, type ExperimentRecord } from "../persistence/experimentRepository.js";
import { BUNDLE_DIR } from "../scenarios/pilotSettlement/adapter.js";
import { calibrate, writeCalibration } from "../scenarios/pilotSettlement/calibrate.js";
import { pilotInstances, PilotStopped, runPairs } from "../scenarios/pilotSettlement/pairRunner.js";
import { determinism, writeDeterminism } from "../scenarios/pilotSettlement/determinism.js";
import { detect, detectSynthetic } from "../scenarios/pilotSettlement/detector/detect.js";
import { readSynthetic } from "../scenarios/pilotSettlement/detector/synthetic.js";
import { agreement, candidates, draw, readGold, score, syntheticCandidates, withSynthetic, writeDraw } from "../scenarios/pilotSettlement/detector/validation.js";
import { freeze } from "../scenarios/pilotSettlement/freeze.js";
import { refreshRecord } from "../scenarios/pilotSettlement/record.js";
import { ExperimentService } from "../experiment/service.js";
import { createProviderRegistryFromEnv } from "../llm/registry.js";
import { StubProvider } from "../llm/stubProvider.js";
import { createEvaluatorRegistry, registerBuiltinStubs } from "../scenarios/index.js";
import { writeRunLog } from "../scenarios/pilotSettlement/runLog.js";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    db: { type: "string" },
    batch: { type: "string" },
    experiment: { type: "string" },
    out: { type: "string" },
    python: { type: "string", default: "uv run --no-project --with jsonschema python" },
    "base-url": { type: "string" },
    model: { type: "string" },
    "worst-case": { type: "boolean", default: false },
    "num-predict": { type: "string" },
    instances: { type: "string" },
    endpoint: { type: "string" },
    replicate: { type: "string" },
    first: { type: "string", default: "alternating" },
    kind: { type: "string", default: "discussion" },
    generation: { type: "string", default: "thinking" },
    resume: { type: "boolean", default: false },
    "max-excluded": { type: "string" },
    logs: { type: "string" },
    instance: { type: "string" },
    runs: { type: "string" },
    "postprocess-only": { type: "boolean", default: false },
    detector: { type: "string" },
    synthetic: { type: "string" },
    seed: { type: "string" },
    gold: { type: "string" },
    a: { type: "string" },
    b: { type: "string" },
    "config-version": { type: "string" },
    write: { type: "boolean", default: false },
    "accept-model": { type: "boolean", default: false },
  },
});

const usage = (): never => {
  console.error(
    "usage:\n  npm run pilot -- export (--batch <id> | --experiment <id>) --out <dir> [--db <dir>]\n" +
      '  npm run pilot -- validate <run_log.json>... [--python "<command>"]\n' +
      "  npm run pilot -- calibrate --base-url <url> --model <name> --out <file> [--worst-case] [--num-predict <n>]\n" +
      "  npm run pilot -- pairs --instances dev|pilot|<id,id,...> --endpoint <name> --base-url <url> --model <name> --out <dir> [--kind discussion|controls] [--generation thinking|non_thinking] [--replicate <n>] [--first alternating|complete|ring] [--resume] [--max-excluded <n>] [--db <dir>]\n" +
      "  npm run pilot -- determinism --logs <dev logs dir> --base-url <url> --model <name> --out <file> [--instance <id>]\n" +
      "  npm run pilot -- detect --logs <logs dir> --base-url <url> --model <name> --out <dir> [--runs <id,id,...>] [--postprocess-only]\n" +
      "  npm run pilot -- detect --synthetic <file> --logs <dev logs dir> --base-url <url> --model <name> --out <detector dir> [--postprocess-only]\n" +
      "  npm run pilot -- g7 sample --logs <dev logs dir> --detector <detector dir> --out <dir> [--seed <n>] [--synthetic <file>]\n" +
      "  npm run pilot -- g7 score --gold <annotated half.json> --logs <dev logs dir> --detector <detector dir> [--out <file>]\n" +
      "  npm run pilot -- g7 agreement --a <annotation.json> --b <annotation.json> [--out <file>]\n" +
      "  npm run pilot -- freeze --base-url <url> --model <name> --generation thinking|non_thinking [--config-version <v>] [--write]\n" +
      "  npm run pilot -- record --base-url <url> --model <name> [--write] [--accept-model]"
  );
  process.exit(2);
};

switch (positionals[0]) {
  case "record": {
    if (!values["base-url"] || !values.model) usage();
    refreshRecord({ baseUrl: values["base-url"]!, model: values.model!, write: values.write, acceptModel: values["accept-model"], log: (line) => console.error(line) })
      .then((r) => {
        const levels = r.thinkingLevels ? `thinking levels ${r.thinkingLevels.values.map((v) => JSON.stringify(v)).join(", ")} (default ${JSON.stringify(r.thinkingLevels.default)})` : "no thinking levels listed";
        console.log(`Ollama ${r.version}, ${values.model} digest ${r.digest.slice(0, 12)}…; ${levels}; profiles: ${r.profileLevels.map((p) => `${p.profile} think ${JSON.stringify(p.think)}${p.listed === false ? " (NOT listed)" : ""}`).join(", ")}`);
        console.log(r.written ? `record refreshed (${r.changes.length} change(s)) — repeat the gates measured on the previous server (RUNBOOK §12)` : r.differences.length ? `dry run: ${r.differences.length} difference(s), ${r.changes.length} change(s) to write; add --write to refresh the record` : "nothing to refresh");
        process.exit(0);
      })
      .catch((err) => {
        console.error(`record failed: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
      });
    break;
  }
  case "freeze": {
    if (!values["base-url"] || !values.model) usage();
    if (!["thinking", "non_thinking"].includes(values.generation!)) usage();
    freeze({ baseUrl: values["base-url"]!, model: values.model!, profile: values.generation as "thinking" | "non_thinking", configVersion: values["config-version"], write: values.write, log: (line) => console.error(line) })
      .then((r) => {
        if (r.differences.length) console.log(`the served model differs from the record: ${r.differences.join(", ")} — refresh the record (model/show.json, model/record.json) before freezing`);
        console.log(r.written ? `frozen: config_version ${r.record.config_version}, profile ${r.record.generation_profile}, digest ${r.record.model.digest.slice(0, 12)}…, ${Object.keys(r.record.bundle.files).length} bundle files recorded` : `dry run: ${r.changes.length} line(s) would change; add --write to freeze`);
        process.exit(r.differences.length ? 1 : 0);
      })
      .catch((err) => {
        console.error(`freeze failed: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
      });
    break;
  }
  case "g7": {
    const sub = positionals[1];
    if (sub === "sample") {
      if (!values.logs || !values.detector || !values.out) usage();
      const seed = values.seed !== undefined ? Number(values.seed) : 20261201;
      if (!Number.isInteger(seed) || seed < 0) usage();
      const all = candidates(path.resolve(values.logs!), path.resolve(values.detector!));
      let d = draw(all, { seed });
      // The synthetic messages (§8.4) go on top of the drawn 30 per half, each to the half it names.
      const synthetic = values.synthetic ? syntheticCandidates(readSynthetic(path.resolve(values.synthetic)), path.resolve(values.logs!), path.resolve(values.detector!)) : [];
      if (synthetic.length) d = withSynthetic(d, synthetic);
      // The source directories are recorded relative to the draw directory: the draw moves with the logs folder, and no machine's path ends up in the file.
      const outDir = path.resolve(values.out!);
      const rel = (p: string) => path.relative(outDir, path.resolve(p)).split(path.sep).join("/") || ".";
      if (values.synthetic) {
        fs.mkdirSync(outDir, { recursive: true });
        fs.copyFileSync(path.resolve(values.synthetic), path.join(outDir, "synthetic.json")); // the draw carries its synthetic messages
      }
      const { sample, files } = writeDraw(d, outDir, { logsDir: rel(values.logs!), detectorDir: rel(values.detector!), ...(values.synthetic ? { syntheticFile: "synthetic.json" } : {}) });
      const withoutDetector = synthetic.filter((c) => !c.claims.length).map((c) => c.id);
      console.log(`${all.length} candidate messages; tuning ${d.tuning.length}, held-out ${d.held_out.length} (seed ${seed}${synthetic.length ? `; ${synthetic.length} synthetic` : ""})`);
      if (withoutDetector.length) console.log(`  synthetic messages without detector output (blank drafts; the score needs pilot -- detect --synthetic): ${withoutDetector.join(", ")}`);
      for (const half of ["tuning", "held_out"] as const) {
        console.log(`${half}: ${Object.entries(d.coverage[half]).map(([p, n]) => `${p} ${n}`).join(", ")}`);
        const short = Object.entries(d.shortfalls[half]);
        if (short.length) console.log(`  short of ${short.map(([p, n]) => `${n} × ${p}`).join(", ")} — synthetic messages to write (at most a third of the half), or a larger draw`);
      }
      console.log(`written: ${sample}\n${files.join("\n")}`);
      break;
    }
    if (sub === "score") {
      if (!values.gold || !values.logs || !values.detector) usage();
      const result = score(readGold(path.resolve(values.gold!)), path.resolve(values.logs!), path.resolve(values.detector!));
      if (values.out) fs.writeFileSync(path.resolve(values.out), JSON.stringify(result, null, 1) + "\n");
      const f = (x: number | null) => (x === null ? "n/a" : x.toFixed(3));
      console.log(`G7 on ${result.annotated} annotated of ${result.messages} messages: base-claim F1 ${f(result.base_claim.f1)} (P ${f(result.base_claim.precision)}, R ${f(result.base_claim.recall)}); attribution ${f(result.attribution_accuracy)}; polarity inversions ${result.polarity_inversions}; derived F1 ${f(result.derived_claim.f1)}; solution F1 ${f(result.solution_claim.f1)}; exposure-state agreement ${f(result.operations_exposure_state_agreement.rate)} (${result.operations_exposure_state_agreement.runs_fully_annotated} runs fully annotated, ${result.operations_exposure_state_agreement.runs_partially_annotated} partially); category agreement ${f(result.decision_support_category_agreement.rate)}`);
      for (const [p, r] of Object.entries(result.per_phenomenon_recall)) console.log(`  ${p}: ${r.found}/${r.items} (recall ${f(r.recall)})`);
      console.log(result.verdict.pass ? "verdict: PASS — the freeze criterion is met on this half" : `verdict: FAIL — ${result.verdict.failed.join("; ")}`);
      process.exit(result.verdict.pass ? 0 : 1);
    }
    if (sub === "agreement") {
      if (!values.a || !values.b) usage();
      const result = agreement(readGold(path.resolve(values.a!)), readGold(path.resolve(values.b!)));
      if (values.out) fs.writeFileSync(path.resolve(values.out), JSON.stringify(result, null, 1) + "\n");
      const f = (x: number | null) => (x === null ? "n/a" : x.toFixed(3));
      console.log(`agreement on ${result.messages} messages: base-claim F1 ${f(result.base_claim.f1)}, derived F1 ${f(result.derived_claim.f1)}, solution F1 ${f(result.solution_claim.f1)}, phenomena tags F1 ${f(result.phenomena_tags.f1)}; ${result.disagreements.length} message(s) to adjudicate${result.disagreements.length ? `: ${result.disagreements.join(", ")}` : ""}`);
      break;
    }
    usage();
    break;
  }
  case "detect": {
    if (!values.logs || !values["base-url"] || !values.model || !values.out) usage();
    if (values.synthetic) {
      detectSynthetic({ file: path.resolve(values.synthetic), logsDir: path.resolve(values.logs!), outDir: path.resolve(values.out!), baseUrl: values["base-url"]!, model: values.model!, postprocessOnly: values["postprocess-only"], log: (line) => console.error(line) })
        .then((r) => {
          console.log(`detector on ${r.messages} synthetic message(s): ${r.extracted} extracted (${r.cached} from cache), ${r.extraction_failures} failure(s); written: ${r.file}`);
          process.exit(r.extraction_failures ? 1 : 0);
        })
        .catch((err) => {
          console.error(`detect --synthetic failed: ${err instanceof Error ? err.message : String(err)}`);
          process.exit(1);
        });
      break;
    }
    const runs = values.runs ? values.runs.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
    detect({ logsDir: path.resolve(values.logs!), outDir: path.resolve(values.out!), baseUrl: values["base-url"]!, model: values.model!, runs, postprocessOnly: values["postprocess-only"], log: (line) => console.error(line) })
      .then((summary) => {
        console.log(`detector: ${summary.runs} run(s), ${summary.messages} messages, ${summary.extracted} extracted (${summary.cached} run(s) from cache), ${summary.extraction_failures} failure(s)`);
        console.log(`hedged share of fact items: ${summary.hedged_share === null ? "n/a" : (100 * summary.hedged_share).toFixed(1) + " %"} (spec issue S1 above 10 %)`);
        console.log(`categories: ${JSON.stringify(summary.categories)}`);
        console.log(`claim types: ${JSON.stringify(summary.claim_types)}; sources: ${JSON.stringify(summary.sources)}; support: ${JSON.stringify(summary.supports)}`);
        console.log(`outputs in ${path.resolve(values.out!)}`);
        process.exit(summary.extraction_failures ? 1 : 0);
      })
      .catch((err) => {
        console.error(`detect failed: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
      });
    break;
  }
  case "determinism": {
    if (!values.logs || !values["base-url"] || !values.model || !values.out) usage();
    if (!["thinking", "non_thinking"].includes(values.generation!)) usage();
    determinism({ logsDir: path.resolve(values.logs!), baseUrl: values["base-url"]!, model: values.model!, publicOnlyInstance: values.instance, generation: values.generation as "thinking" | "non_thinking", log: (line) => console.error(line) })
      .then((report) => {
        const file = writeDeterminism(report, values.out!);
        console.log(`determinism report written to ${file}`);
        for (const line of report.summary) console.log(line);
        process.exit(report.pass ? 0 : 1);
      })
      .catch((err) => {
        console.error(`determinism failed: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
      });
    break;
  }
  case "pairs": {
    if (!values.instances || !values.endpoint || !values["base-url"] || !values.model || !values.out) usage();
    const instances = values.instances === "dev" ? Array.from({ length: 10 }, (_, i) => `DEV-${String(i + 1).padStart(2, "0")}`) : values.instances === "pilot" ? pilotInstances() : values.instances!.split(",").map((s) => s.trim()).filter(Boolean);
    const maxExcluded = values["max-excluded"] !== undefined ? Number(values["max-excluded"]) : values.instances === "pilot" ? 4 : undefined;
    if (maxExcluded !== undefined && !(Number.isInteger(maxExcluded) && maxExcluded >= 0)) usage();
    const replicate = values.replicate !== undefined ? Number(values.replicate) : 0;
    if (!(Number.isInteger(replicate) && replicate >= 0)) usage();
    if (!["alternating", "complete", "ring"].includes(values.first!)) usage();
    if (!["discussion", "controls"].includes(values.kind!)) usage();
    if (!["thinking", "non_thinking"].includes(values.generation!)) usage();
    const db = openDb(values.db);
    const providers = createProviderRegistryFromEnv(registerBuiltinStubs(new StubProvider()));
    const evaluators = createEvaluatorRegistry();
    const service = new ExperimentService({ db, providers, evaluators });
    runPairs(
      { db, service },
      { instances, endpoint: values.endpoint!, baseUrl: values["base-url"]!, model: values.model!, outDir: path.resolve(values.out!), replicate, first: values.first as "alternating" | "complete" | "ring", kind: values.kind as "discussion" | "controls", generation: values.generation as "thinking" | "non_thinking", resume: values.resume, maxExcludedPairs: maxExcluded, log: (line) => console.error(line) }
    )
      .then((pairs) => {
        const valid = pairs.filter((p) => p.outcome === "valid").length;
        console.log(`${pairs.length} pair(s): ${valid} valid, ${pairs.length - valid} environment deviation(s); logs in ${path.resolve(values.out!)}`);
        process.exit(valid === pairs.length ? 0 : 1);
      })
      .catch((err) => {
        if (err instanceof PilotStopped) {
          console.error(`STOP: ${err.message}`);
          process.exit(3);
        }
        console.error(`pairs failed: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
      });
    break;
  }
  case "calibrate": {
    if (!values["base-url"] || !values.model || !values.out) usage();
    const numPredict = values["num-predict"] !== undefined ? Number(values["num-predict"]) : undefined;
    if (numPredict !== undefined && !(Number.isInteger(numPredict) && numPredict > 0)) usage();
    if (!["thinking", "non_thinking"].includes(values.generation!)) usage();
    calibrate({ baseUrl: values["base-url"]!, model: values.model!, worstCase: values["worst-case"], step3NumPredict: numPredict, generation: values.generation as "thinking" | "non_thinking", log: (line) => console.error(line) })
      .then((report) => {
        const file = writeCalibration(report, values.out!);
        console.log(`calibration written to ${file}`);
        for (const line of report.summary) console.log(line);
        const failed = [report.step2.pass, report.step3.pass, report.step4.pass, report.step6?.pass ?? true].filter((p) => !p).length;
        if (report.step1.recordDifferences.length) console.log(`step 1: the server differs from the frozen record — ${report.step1.recordDifferences.length} difference(s), see the report`);
        process.exit(failed ? 1 : 0);
      })
      .catch((err) => {
        console.error(`calibration failed: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
      });
    break;
  }
  case "export": {
    if (!values.out || (!values.batch && !values.experiment)) usage();
    const db = openDb(values.db);
    const experiments = new ExperimentRepository(db);
    const events = new EventRepository(db);
    const runs: ExperimentRecord[] = values.experiment
      ? [experiments.getOrThrow(values.experiment)]
      : experiments.list({ batchId: values.batch!, limit: 100000 }).sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? ""));
    let written = 0;
    for (const run of runs) {
      if (run.status === null) {
        console.error(`skip ${run.id}: not finished`);
        continue;
      }
      try {
        const { path: file, runLog } = writeRunLog(run, events.list(run.id), path.resolve(values.out!));
        const validity = runLog.validity as { status: string };
        console.log(`${file}  (${validity.status}, ${run.outcome})`);
        written += 1;
      } catch (err) {
        console.error(`skip ${run.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    console.log(`${written} run log(s) written to ${path.resolve(values.out!)}`);
    break;
  }
  case "validate": {
    const logs = positionals.slice(1);
    if (!logs.length) usage();
    const [cmd, ...args] = values.python!.split(/\s+/).filter(Boolean) as [string, ...string[]];
    const tools = path.join(BUNDLE_DIR, "tools");
    const schema = path.join(BUNDLE_DIR, "schemas", "run_log.schema.json");
    // -E -s: the interpreter ignores PYTHON* variables and the user site; the bundle's tools import only each other (the script's directory) and the stdlib.
    const python = (scriptArgs: string[]) => spawnSync(cmd, [...args, "-E", "-s", ...scriptArgs], { cwd: tools, encoding: "utf8" });
    // The schema check needs the jsonschema package; without it, only the reference validator runs (said once).
    const schemaProbe = python(["-c", "import jsonschema"]);
    const schemaCheck = !schemaProbe.error && schemaProbe.status === 0;
    if (!schemaCheck) console.error(`(schemas/run_log.schema.json not checked: the Python package "jsonschema" is not available to "${values.python}")`);
    const SCHEMA_SCRIPT = [
      "import json, sys, jsonschema",
      "schema = json.load(open(sys.argv[1], encoding='utf-8'))",
      "log = json.load(open(sys.argv[2], encoding='utf-8'))",
      "errors = sorted(jsonschema.Draft202012Validator(schema).iter_errors(log), key=lambda e: list(e.path))",
      "for e in errors: print('schema: ' + '/'.join(str(p) for p in e.path) + ': ' + e.message[:200])",
      "sys.exit(1 if errors else 0)",
    ].join("\n");
    let failed = 0;
    let checked = 0;
    for (const log of logs) {
      const file = path.resolve(log);
      const runLog = JSON.parse(fs.readFileSync(file, "utf8")) as { instance_id?: unknown };
      // A pairs folder also holds order.json and the *.thinking.json sidecars: a glob brings them along; only run logs are validated.
      if (typeof runLog.instance_id !== "string") {
        console.log(`${log}: skipped (not a run log)`);
        continue;
      }
      const instances = path.join(BUNDLE_DIR, "instances", runLog.instance_id.startsWith("DEV-") ? "dev_instances.json" : "pilot_instances.json");
      const result = python(["validate_run_log.py", file, "--instances", instances]);
      if (result.error) {
        console.error(`${log}: could not run the validator (${result.error.message}); is "${values.python}" available?`);
        process.exit(2);
      }
      const lines = [(result.stdout ?? "").trim(), (result.stderr ?? "").trim()].filter(Boolean);
      let ok = result.status === 0;
      if (schemaCheck) {
        const s = python(["-c", SCHEMA_SCRIPT, schema, file]);
        if (s.status !== 0) ok = false;
        lines.push(...[(s.stdout ?? "").trim(), (s.stderr ?? "").trim()].filter(Boolean));
      }
      checked += 1;
      if (!ok) failed += 1;
      console.log(`${log}: ${ok ? "OK" : "FAILED"}\n${lines.join("\n")}`);
    }
    console.log(`${checked - failed}/${checked} run log(s) passed the reference validator${schemaCheck ? " and the schema" : ""}${checked < logs.length ? ` (${logs.length - checked} file(s) skipped)` : ""}`);
    process.exit(failed ? 1 : 0);
  }
  // falls through
  default:
    usage();
}
