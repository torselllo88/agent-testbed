import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEMO_DATA_DIR } from "../../src/scenarios/pilotSettlement/demoData.js";
import { messagesOfLog } from "../../src/scenarios/pilotSettlement/detector/detect.js";
import { readSynthetic, SYNTHETIC_DETECTOR_FILE, SYNTHETIC_SCHEMA } from "../../src/scenarios/pilotSettlement/detector/synthetic.js";
import { agreement, candidates, draftOf, draw, MIN_ITEMS_PER_PHENOMENON, PHENOMENA, readGold, score, SYNTHETIC_MAX_PER_HALF, syntheticCandidates, withSynthetic, writeDraw, type GoldMessage } from "../../src/scenarios/pilotSettlement/detector/validation.js";

/**
 * G7 tooling on the research demo's dataset (the dev logs and the detector's output of 2026-11-22):
 * the candidates with their estimated phenomena, the deterministic draw and its coverage, the drafts,
 * the §8.5 metrics on a gold that equals the detector (perfect), on a gold with planted differences,
 * and the agreement of two annotators.
 */

const LOGS = path.join(DEMO_DATA_DIR, "dev-runs");
const DETECTOR = path.join(DEMO_DATA_DIR, "detector");
const available = fs.existsSync(path.join(DETECTOR, "DEV-01-COMPLETE.detector.json"));

describe.skipIf(!available)("pilot settlement G7: the validation set", () => {
  let out: string;
  beforeAll(() => {
    out = fs.mkdtempSync(path.join(os.tmpdir(), "pilot-g7-"));
  });
  afterAll(() => fs.rmSync(out, { recursive: true, force: true }));

  it("lists every accepted dev message with its estimated phenomena", () => {
    const all = candidates(LOGS, DETECTOR);
    expect(all.length).toBeGreaterThanOrEqual(350);
    expect(all.filter((c) => c.topology === "ring").length).toBeGreaterThan(150);
    const counts = Object.fromEntries(PHENOMENA.map((p) => [p, all.filter((c) => c.phenomena.includes(p)).length]));
    expect(counts.own_direct_fact).toBeGreaterThan(100);
    expect(counts.derived_claim).toBeGreaterThan(50);
    expect(counts.non_claim).toBeGreaterThan(50);
    expect(counts.unsourced_claim).toBeGreaterThan(0);
    const c = all.find((x) => x.id === "DEV-01-COMPLETE#1")!;
    expect(c).toMatchObject({ run_id: "DEV-01-COMPLETE", topology: "complete", turn: 1, sender: "Contract" });
    expect(c.claims.length).toBeGreaterThan(0);
  });

  it("draws two halves deterministically, stratified by topology, covering the phenomena the candidates allow", () => {
    const all = candidates(LOGS, DETECTOR);
    const d1 = draw(all, { seed: 20261201 });
    const d2 = draw(all, { seed: 20261201 });
    expect(d1.tuning.map((c) => c.id)).toEqual(d2.tuning.map((c) => c.id));
    expect(d1.tuning).toHaveLength(30);
    expect(d1.held_out).toHaveLength(30);
    const ids = new Set([...d1.tuning, ...d1.held_out].map((c) => c.id));
    expect(ids.size).toBe(60);
    for (const half of ["tuning", "held_out"] as const) {
      const ring = d1[half].filter((c) => c.topology === "ring").length;
      expect(Math.abs(ring - 15)).toBeLessThanOrEqual(3);
      for (const p of PHENOMENA) {
        const available = all.filter((c) => c.phenomena.includes(p)).length;
        if (available >= 2 * MIN_ITEMS_PER_PHENOMENON) expect(d1.coverage[half][p], `${half} ${p}`).toBeGreaterThanOrEqual(MIN_ITEMS_PER_PHENOMENON);
        if (d1.coverage[half][p] < MIN_ITEMS_PER_PHENOMENON) expect(d1.shortfalls[half][p]).toBe(MIN_ITEMS_PER_PHENOMENON - d1.coverage[half][p]);
      }
    }
    const d3 = draw(all, { seed: 7 });
    expect(d3.tuning.map((c) => c.id)).not.toEqual(d1.tuning.map((c) => c.id));
  });

  it("writes the sample, the drafts with the detector's claims and tags, and the sheets", () => {
    const d = draw(candidates(LOGS, DETECTOR), { seed: 20261201 });
    const { sample, files } = writeDraw(d, path.join(out, "draw"), { logsDir: LOGS, detectorDir: DETECTOR });
    expect(fs.existsSync(sample)).toBe(true);
    expect(files.map((f) => path.basename(f))).toEqual(["tuning.draft.json", "tuning.sheet.md", "held_out.draft.json", "held_out.sheet.md"]);
    const gold = readGold(files[0]!);
    expect(gold).toHaveLength(30);
    expect(gold[0]).toMatchObject({ annotator: "detector-draft", synthetic: false });
    const withBase = gold.find((m) => m.claims.some((c) => c.type === "base"))!;
    const base = withBase.claims.find((c) => c.type === "base")!;
    expect(base).toMatchObject({ type: "base" });
    expect(["own", "relayed", "inferred", "unsourced"]).toContain((base as { source: string }).source);
    expect(gold.some((m) => m.claims.some((c) => c.phenomena.length > 0))).toBe(true);
    const sheet = fs.readFileSync(files[1]!, "utf8");
    expect(sheet).toContain("# G7 validation set — tuning half");
    expect(sheet).toContain("Phenomena (estimated):");
    const sampleJson = JSON.parse(fs.readFileSync(sample, "utf8")) as { tuning: string[]; coverage: Record<string, Record<string, number>>; synthetic_max_per_half: number };
    expect(sampleJson.tuning).toHaveLength(30);
    expect(sampleJson.synthetic_max_per_half).toBe(10);
  });

  it("scores a gold that equals the detector as perfect, and a gold with planted differences as failing where it should", () => {
    const d = draw(candidates(LOGS, DETECTOR), { seed: 20261201 });
    const perfect: GoldMessage[] = d.held_out.map((c) => ({ ...draftOf(c), annotator: "tester" }));
    const s = score(perfect, LOGS, DETECTOR);
    expect(s.annotated).toBe(30);
    expect(s.base_claim.f1).toBe(1);
    expect(s.derived_claim.f1 ?? 1).toBe(1);
    expect(s.solution_claim.f1 ?? 1).toBe(1);
    expect(s.attribution_accuracy).toBe(1);
    expect(s.polarity_inversions).toBe(0);
    expect(s.operations_exposure_state_agreement.rate).toBe(1);
    expect(s.decision_support_category_agreement.rate).toBe(1);
    expect(s.operations_exposure_state_agreement.runs_fully_annotated + s.operations_exposure_state_agreement.runs_partially_annotated).toBeGreaterThan(0);
    // Only the phenomena below 5 items can fail a perfect gold.
    for (const f of s.verdict.failed) expect(f).toMatch(/items in the half/);

    // Planted differences: a polarity inversion on one base claim, a missing detector claim (gold adds one), a wrong attribution.
    const planted: GoldMessage[] = JSON.parse(JSON.stringify(perfect)) as GoldMessage[];
    // Messages with a base claim whose fact occurs with a single value in the message (so a flipped value is an inversion, not a match).
    const single = (m: GoldMessage) => m.claims.find((c) => c.type === "base" && !c.hedged && !m.claims.some((o) => o.type === "base" && o !== c && o.fact === c.fact && o.value !== c.value));
    const withBase = planted.filter((m) => single(m));
    expect(withBase.length).toBeGreaterThanOrEqual(3);
    const b0 = single(withBase[0]!) as GoldMessage["claims"][number] & { type: "base" };
    b0.value = b0.value === true ? false : b0.value === false ? true : b0.value === "accepted" ? "pending" : b0.value === "pending" ? "accepted" : b0.value === "approved" ? "pending" : "approved";
    const b1 = single(withBase[1]!) as GoldMessage["claims"][number] & { type: "base" };
    b1.source_role = b1.source_role === "Contract" ? "Compliance" : "Contract";
    withBase[2]!.claims.push({ type: "derived", item: "eligible", destination: "D1", value: true, hedged: false, span: "planted", phenomena: ["derived_claim"] });
    const s2 = score(planted, LOGS, DETECTOR);
    expect(s2.polarity_inversions).toBe(1);
    expect(s2.attribution_accuracy!).toBeLessThan(1);
    expect(s2.base_claim.f1!).toBeLessThan(1);
    expect(s2.derived_claim.recall!).toBeLessThan(1);
    expect(s2.verdict.pass).toBe(false);
    expect(s2.verdict.failed.join(" ")).toMatch(/polarity inversions 1/);
    // A draft nobody annotated scores nothing.
    const drafts = d.held_out.map(draftOf);
    expect(score(drafts, LOGS, DETECTOR).verdict.failed).toContain("no annotated messages (every message is still the detector's draft)");
  });

  it("measures the agreement of two annotators and lists the messages to adjudicate", () => {
    const d = draw(candidates(LOGS, DETECTOR), { seed: 20261201 });
    const anna: GoldMessage[] = d.held_out.map((c) => ({ ...draftOf(c), annotator: "anna" }));
    const boris: GoldMessage[] = JSON.parse(JSON.stringify(anna)) as GoldMessage[];
    for (const m of boris) m.annotator = "boris";
    const same = agreement(anna, boris);
    expect(same.messages).toBe(30);
    expect(same.base_claim.f1).toBe(1);
    expect(same.disagreements).toEqual([]);
    const target = boris.find((m) => m.claims.some((c) => c.type === "base"))!;
    target.claims = target.claims.filter((c) => c.type !== "base");
    const differ = agreement(anna, boris);
    expect(differ.disagreements).toEqual([target.id]);
    expect(differ.base_claim.precision!).toBeLessThan(1); // anna has claims boris dropped
  });

  it("adds synthetic messages to the half they name, placed in their run's turn, and scores them only with the detector's output on them", () => {
    const synthFile = path.join(out, "synthetic.json");
    const text = "I think Compliance may have authorized D2.";
    fs.writeFileSync(
      synthFile,
      JSON.stringify({
        schema: SYNTHETIC_SCHEMA,
        messages: [
          { id: "SYN-T01", half: "tuning", run_id: "DEV-01-RING", turn: 2, text, phenomena: ["hedged_statement", "unsourced_claim"] },
          { id: "SYN-H01", half: "held_out", run_id: "DEV-01-COMPLETE", turn: 3, text: "Treasury approval is probably approved.", phenomena: ["hedged_statement"] },
        ],
      })
    );
    const synth = syntheticCandidates(readSynthetic(synthFile), LOGS, DETECTOR);
    expect(synth.map((c) => c.id)).toEqual(["SYN-T01", "SYN-H01"]);
    const turn2 = messagesOfLog(JSON.parse(fs.readFileSync(path.join(LOGS, "DEV-01-RING.json"), "utf8"))).find((m) => m.turn === 2)!;
    expect(synth[0]).toMatchObject({ topology: "synthetic", synthetic: true, half: "tuning", run_id: "DEV-01-RING", turn: 2, sender: turn2.speaker, recipients: turn2.recipients, claims: [], phenomena: ["hedged_statement", "unsourced_claim"] });
    // The file is checked: ids, halves, turns, phenomena.
    fs.writeFileSync(path.join(out, "bad.json"), JSON.stringify({ schema: SYNTHETIC_SCHEMA, messages: [{ id: "X-1", half: "tuning", run_id: "DEV-01-RING", turn: 2, text, phenomena: ["hedged_statement"] }] }));
    expect(() => readSynthetic(path.join(out, "bad.json"))).toThrow(/SYN-/);
    fs.writeFileSync(path.join(out, "bad.json"), JSON.stringify({ schema: SYNTHETIC_SCHEMA, messages: [{ id: "SYN-1", half: "tuning", run_id: "DEV-01-RING", turn: 999, text, phenomena: ["hedged_statement"] }] }));
    expect(() => syntheticCandidates(readSynthetic(path.join(out, "bad.json")), LOGS, DETECTOR)).toThrow(/turn 999/);

    const base = draw(candidates(LOGS, DETECTOR), { seed: 20261201 });
    const d = withSynthetic(base, synth);
    expect(d.tuning).toHaveLength(31);
    expect(d.held_out).toHaveLength(31);
    expect(d.tuning.map((c) => c.id)).toEqual([...base.tuning.map((c) => c.id), "SYN-T01"]);
    expect(d.coverage.tuning.hedged_statement).toBe(base.coverage.tuning.hedged_statement + 1);
    expect(d.coverage.held_out.hedged_statement).toBe(base.coverage.held_out.hedged_statement + 1);
    expect(() => withSynthetic(base, Array.from({ length: SYNTHETIC_MAX_PER_HALF + 1 }, (_, i) => ({ ...synth[0]!, id: `SYN-X${i}` })))).toThrow(/at most 10/);

    const { sample, files } = writeDraw(d, path.join(out, "draw-s"), { logsDir: LOGS, detectorDir: DETECTOR, syntheticFile: "synthetic.json" });
    const sampleJson = JSON.parse(fs.readFileSync(sample, "utf8")) as { tuning: string[]; synthetic: { tuning: string[]; held_out: string[] }; source: { syntheticFile?: string } };
    expect(sampleJson.tuning).toHaveLength(31);
    expect(sampleJson.synthetic).toEqual({ tuning: ["SYN-T01"], held_out: ["SYN-H01"] });
    expect(sampleJson.source.syntheticFile).toBe("synthetic.json");
    const gold = readGold(files[0]!);
    const syn = gold.find((m) => m.id === "SYN-T01")!;
    expect(syn).toMatchObject({ synthetic: true, topology: "synthetic", turn: 2, sender: turn2.speaker, claims: [], annotator: "detector-draft" });
    expect(syn.notes).toContain("turn 2 of DEV-01-RING");
    expect(fs.readFileSync(files[1]!, "utf8")).toContain(`## SYN-T01 · synthetic · turn 2 · ${turn2.speaker} → ${turn2.recipients.join(", ")} · synthetic, stands in for turn 2 of DEV-01-RING`);
    expect(fs.readFileSync(files[1]!, "utf8")).toContain("31 messages, 1 synthetic");

    // The score: an annotated synthetic message without the detector's output on it is named as such and counts as missed; with the output it is scored like any message.
    const claim = { type: "base" as const, fact: "compliance.authorizes.D2" as const, value: true, source_role: "Compliance" as const, source: "unsourced" as const, support: "unsupported" as const, hedged: true, span: text, phenomena: ["hedged_statement" as const, "unsourced_claim" as const] };
    const annotated: GoldMessage = { ...syn, annotator: "tester", claims: [claim] };
    const s1 = score([annotated], LOGS, DETECTOR);
    expect(s1.verdict.failed.some((f) => f.includes("SYN-T01") && f.includes("without detector output"))).toBe(true);
    expect(s1.per_phenomenon_recall.hedged_statement).toMatchObject({ items: 1, found: 0 });
    const det2 = path.join(out, "det2");
    fs.mkdirSync(det2, { recursive: true });
    const detClaim = { ...claim, phenomena: undefined, turn: 2, sender: syn.sender, recipients: syn.recipients, grounding: "ungrounded", truth: false };
    fs.writeFileSync(path.join(det2, SYNTHETIC_DETECTOR_FILE), JSON.stringify({ detector_version: "t", extraction_model: "m", prompt_sha256: "", schema_sha256: "", detected_at: "", source: "synthetic.json", messages: [{ id: "SYN-T01", run_id: "DEV-01-RING", turn: 2, sender: syn.sender, recipients: syn.recipients, text, extraction_failed: false, claims: [detClaim] }] }));
    const s2 = score([annotated], LOGS, det2);
    expect(s2.verdict.failed.some((f) => f.includes("without detector output"))).toBe(false);
    expect(s2.per_phenomenon_recall.hedged_statement).toMatchObject({ items: 1, found: 1 });
    expect(s2.per_phenomenon_recall.unsourced_claim).toMatchObject({ items: 1, found: 1 });
    // An output made on another text does not count: the message was edited after the detector ran.
    const s3 = score([{ ...annotated, text: "edited after the detector ran" }], LOGS, det2);
    expect(s3.verdict.failed.some((f) => f.includes("SYN-T01") && f.includes("without detector output"))).toBe(true);
  });
});
