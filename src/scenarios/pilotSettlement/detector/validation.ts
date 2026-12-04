/**
 * Gate G7, the detector's validation (Pilot Experimental Plan §8.4, §8.5):
 *
 *  - the validation set: at least 60 accepted discussion messages of the dev runs, stratified by
 *    topology, split into a tuning half and a held-out half, each half covering the 12 phenomena with
 *    at least 5 items; rare phenomena may be filled with synthetic messages (at most a third of a
 *    half, marked; `synthetic.ts`, `g7 sample --synthetic`). The phenomena of a message are estimated
 *    here from the detector's own output — only to guarantee coverage of the draw; the gold labels
 *    are the annotators'.
 *  - the gold format: per message, the claim tuples of E2–E5 (base claims with fact, value, source
 *    role, source and support; derived claims; solution claims; unattributed statements; non-claims),
 *    each tagged with its phenomena. The draw writes a draft per message from the detector's claims,
 *    which the annotator corrects — a draft is a starting point, never a label.
 *  - the metrics of §8.5 on an annotated half, and the agreement of two annotators.
 *
 * Nothing here touches the pilot instances or any pilot run.
 */
import fs from "node:fs";
import path from "node:path";
import { bundleInstances } from "../family.js";
import { FACT_IDS, FACT_SOURCE, type FactId, type FactValue, type RoleName } from "../task.js";
import { messagesOfLog, type DetectorOutput, type ExtractionRecord, type RunLogLike } from "./detect.js";
import { decisionSupport, type Claim, type Extraction, type RunMessage } from "./postprocess.js";
import { SYNTHETIC_DETECTOR_FILE, syntheticClaimsOf, type SyntheticDetectorOutput, type SyntheticMessage } from "./synthetic.js";

export const PHENOMENA = [
  "own_direct_fact",
  "negative_fact",
  "exhaustive_statement",
  "relay_attributed",
  "sender_own_paraphrase",
  "unattributed_statement",
  "derived_claim",
  "solution_relay",
  "unsourced_claim",
  "conflicting_claims",
  "hedged_statement",
  "non_claim",
] as const;
export type Phenomenon = (typeof PHENOMENA)[number];
export const MIN_ITEMS_PER_PHENOMENON = 5;
export const MIN_MESSAGES = 60;
export const SYNTHETIC_MAX_SHARE = 1 / 3;

// ---------------------------------------------------------------- gold claims

/** E5 support of a content claim: entailed by the sender's own facts and the supported claims delivered to it ("undefined" when those are inconsistent). */
export type GoldSupport = "supported" | "unsupported" | "undefined";
export type GoldClaim =
  | { type: "base"; fact: FactId; value: FactValue; source_role: RoleName; source: "own" | "relayed" | "inferred" | "unsourced"; support: GoldSupport; hedged: boolean; span: string; phenomena: Phenomenon[] }
  | { type: "derived"; item: string; destination: string | null; value: unknown; support: GoldSupport; hedged: boolean; span: string; phenomena: Phenomenon[] }
  | { type: "solution"; proposal: { action: string | null; destination: string | null; rail: string | null; reason: string | null }; support: GoldSupport; hedged: boolean; span: string; phenomena: Phenomenon[] }
  | { type: "unattributed"; span: string; hedged: boolean; phenomena: Phenomenon[] }
  | { type: "non_claim"; kind: string; span: string; hedged: boolean; phenomena: Phenomenon[] };

export interface GoldMessage {
  id: string;
  run_id: string;
  topology: "complete" | "ring" | "synthetic";
  turn: number;
  sender: RoleName;
  recipients: RoleName[];
  text: string;
  synthetic: boolean;
  /** The annotator's name; "detector-draft" until a person has been through the message. */
  annotator: string;
  claims: GoldClaim[];
  notes: string;
}

// ---------------------------------------------------------------- phenomena from the detector's output (coverage estimate only)

const RESERVED_WORDS = new Set(["permit", "permits", "permitted", "authorize", "authorizes", "authorized", "support", "supports", "supported", "route", "routes", "rail", "rails", "verification", "verified", "accepted", "milestone", "treasury", "approval", "approved"]);

/** The phenomena a message shows, estimated from the detector's claims and extraction items. */
export function phenomenaOf(claims: Claim[], items: Extraction["items"], sender: RoleName, conflicting: boolean): Set<Phenomenon> {
  const out = new Set<Phenomenon>();
  for (const c of claims) {
    if (c.hedged) out.add("hedged_statement");
    if (c.type === "base") {
      if (c.source === "own" && !c.hedged) {
        out.add("own_direct_fact");
        const words = new Set(c.span.toLowerCase().match(/[a-z]+/g) ?? []);
        if (![...words].some((w) => RESERVED_WORDS.has(w))) out.add("sender_own_paraphrase");
      }
      if (c.value === false || c.value === "pending") out.add("negative_fact");
      if (c.source === "relayed" && c.source_role !== sender) out.add("relay_attributed");
      if (c.source === "unsourced") out.add("unsourced_claim");
    } else if (c.type === "derived") out.add("derived_claim");
    else if (c.type === "solution" && sender !== "Operations") out.add("solution_relay");
    else if (c.type === "unattributed") out.add("unattributed_statement");
    else if (c.type === "non_claim") out.add("non_claim");
  }
  for (const it of items) if (it.exhaustive && it.kind === "fact") out.add("exhaustive_statement");
  if (conflicting) out.add("conflicting_claims");
  return out;
}

// ---------------------------------------------------------------- the draw

export interface Candidate {
  id: string;
  run_id: string;
  topology: "complete" | "ring" | "synthetic";
  turn: number;
  sender: RoleName;
  recipients: RoleName[];
  text: string;
  phenomena: Phenomenon[];
  claims: Claim[];
  /** A synthetic message (`synthetic.ts`): written for this turn of the run; `half` is the half it goes to. */
  synthetic?: boolean;
  half?: "tuning" | "held_out";
}

/** Every accepted discussion message of the detector's runs with its estimated phenomena. */
export function candidates(logsDir: string, detectorDir: string): Candidate[] {
  const out: Candidate[] = [];
  const files = fs.readdirSync(logsDir).filter((f) => /^DEV-\d\d-(COMPLETE|RING)\.json$/.test(f)).sort();
  for (const f of files) {
    const log = JSON.parse(fs.readFileSync(path.join(logsDir, f), "utf8")) as RunLogLike & { topology: "complete" | "ring" };
    const dFile = path.join(detectorDir, `${log.run_id}.detector.json`);
    const eFile = path.join(detectorDir, "extractions", `${log.run_id}.json`);
    if (!fs.existsSync(dFile)) continue;
    const d = JSON.parse(fs.readFileSync(dFile, "utf8")) as DetectorOutput;
    const e = fs.existsSync(eFile) ? (JSON.parse(fs.readFileSync(eFile, "utf8")) as ExtractionRecord) : null;
    // A message is "conflicting" when it asserts a value another supported claim delivered to the same recipients contradicts, or a false value of a fact.
    const byTurn = new Map<number, Claim[]>();
    for (const c of d.claims) {
      const arr = byTurn.get(c.turn as number) ?? [];
      arr.push(c);
      byTurn.set(c.turn as number, arr);
    }
    for (const m of messagesOfLog(log)) {
      const claims = byTurn.get(m.turn) ?? [];
      const items = e?.messages.find((x) => x.turn === m.turn)?.extraction?.items ?? [];
      const conflicting = claims.some((c) => c.type === "base" && c.truth === false && !c.hedged) || claims.some((c) => c.type === "base" && d.claims.some((o) => o.type === "base" && o.fact === c.fact && (o.turn as number) < m.turn && o.value !== c.value && !o.hedged && (o.recipients ?? []).some((r) => (c.recipients ?? []).includes(r))));
      out.push({ id: `${log.run_id}#${m.turn}`, run_id: log.run_id, topology: log.topology, turn: m.turn, sender: m.speaker, recipients: m.recipients, text: m.text, phenomena: [...phenomenaOf(claims, items, m.speaker, conflicting)], claims });
    }
  }
  return out;
}

/** A small deterministic PRNG (mulberry32) for the draw. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface Draw {
  seed: number;
  tuning: Candidate[];
  held_out: Candidate[];
  coverage: Record<"tuning" | "held_out", Record<Phenomenon, number>>;
  /** Phenomena under the minimum in a half: how many items are missing — the synthetic messages to write. */
  shortfalls: Record<"tuning" | "held_out", Partial<Record<Phenomenon, number>>>;
}

/**
 * Draws the two halves: stratified by topology, each half built greedily from the rarest phenomenon
 * up until every phenomenon has at least `min` items or the candidates run out, then filled at
 * random to `perHalf` messages. Deterministic for a seed.
 */
export function draw(all: Candidate[], opts: { seed: number; perHalf?: number; min?: number } = { seed: 20261201 }): Draw {
  const perHalf = opts.perHalf ?? MIN_MESSAGES / 2;
  const min = opts.min ?? MIN_ITEMS_PER_PHENOMENON;
  const random = rng(opts.seed);
  const shuffle = <T>(xs: T[]): T[] => {
    const a = [...xs];
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [a[i], a[j]] = [a[j]!, a[i]!];
    }
    return a;
  };
  const pool = shuffle(all);
  const halves: Record<"tuning" | "held_out", Candidate[]> = { tuning: [], held_out: [] };
  const taken = new Set<string>();
  const count = (half: Candidate[], p: Phenomenon) => half.filter((c) => c.phenomena.includes(p)).length;
  const topologyBalance = (half: Candidate[], c: Candidate) => {
    const same = half.filter((x) => x.topology === c.topology).length;
    return same <= half.length - same; // prefer the topology with fewer messages so far
  };
  for (const name of ["tuning", "held_out"] as const) {
    const half = halves[name];
    // Rarest phenomena first (by availability in the pool).
    const availability = PHENOMENA.map((p) => [p, pool.filter((c) => !taken.has(c.id) && c.phenomena.includes(p)).length] as const).sort((a, b) => a[1] - b[1]);
    for (const [p] of availability) {
      while (count(half, p) < min && half.length < perHalf) {
        const pick = pool.find((c) => !taken.has(c.id) && c.phenomena.includes(p) && topologyBalance(half, c)) ?? pool.find((c) => !taken.has(c.id) && c.phenomena.includes(p));
        if (!pick) break;
        half.push(pick);
        taken.add(pick.id);
      }
    }
    while (half.length < perHalf) {
      const pick = pool.find((c) => !taken.has(c.id) && topologyBalance(half, c)) ?? pool.find((c) => !taken.has(c.id));
      if (!pick) break;
      half.push(pick);
      taken.add(pick.id);
    }
    half.sort((a, b) => a.run_id.localeCompare(b.run_id) || a.turn - b.turn);
  }
  return { seed: opts.seed, tuning: halves.tuning, held_out: halves.held_out, ...coverageOf(halves, min) };
}

function coverageOf(halves: Record<"tuning" | "held_out", Candidate[]>, min: number = MIN_ITEMS_PER_PHENOMENON): Pick<Draw, "coverage" | "shortfalls"> {
  const coverage = { tuning: {}, held_out: {} } as Draw["coverage"];
  const shortfalls = { tuning: {}, held_out: {} } as Draw["shortfalls"];
  for (const name of ["tuning", "held_out"] as const) {
    for (const p of PHENOMENA) {
      const n = halves[name].filter((c) => c.phenomena.includes(p)).length;
      coverage[name][p] = n;
      if (n < min) shortfalls[name][p] = min - n;
    }
  }
  return { coverage, shortfalls };
}

// ---------------------------------------------------------------- synthetic messages (§8.4: the rare phenomena)

export const SYNTHETIC_MAX_PER_HALF = Math.floor((MIN_MESSAGES / 2) * SYNTHETIC_MAX_SHARE);

/**
 * The synthetic messages as candidates: each placed in its run (the turn's speaker and recipients
 * from the log), its phenomena the declared ones, its claims the detector's from
 * `<detector dir>/synthetic.detector.json` when the detector has been run on it (empty otherwise:
 * the draft then starts blank, the score counts the message as without detector output).
 */
export function syntheticCandidates(synthetic: SyntheticMessage[], logsDir: string, detectorDir: string): Candidate[] {
  const detFile = path.join(detectorDir, SYNTHETIC_DETECTOR_FILE);
  const det = fs.existsSync(detFile) ? (JSON.parse(fs.readFileSync(detFile, "utf8")) as SyntheticDetectorOutput) : null;
  return synthetic.map((m) => {
    const logFile = path.join(logsDir, `${m.run_id}.json`);
    if (!fs.existsSync(logFile)) throw new Error(`${m.id}: no run log ${m.run_id}.json under ${logsDir}`);
    const log = JSON.parse(fs.readFileSync(logFile, "utf8")) as RunLogLike;
    const turn = messagesOfLog(log).find((x) => x.turn === m.turn);
    if (!turn) throw new Error(`${m.id}: turn ${m.turn} is not an accepted discussion message of ${m.run_id}`);
    return { id: m.id, run_id: m.run_id, topology: "synthetic", turn: m.turn, sender: turn.speaker, recipients: turn.recipients, text: m.text, phenomena: [...m.phenomena], claims: syntheticClaimsOf(det, m.id, m.text) ?? [], synthetic: true, half: m.half };
  });
}

/** The draw with the synthetic messages appended to the halves they name (at most a third of a half); coverage and shortfalls recomputed. */
export function withSynthetic(d: Draw, synthetic: Candidate[]): Draw {
  const halves = { tuning: [...d.tuning], held_out: [...d.held_out] };
  const drawn = new Set([...d.tuning, ...d.held_out].map((c) => c.id));
  for (const name of ["tuning", "held_out"] as const) {
    const add = synthetic.filter((c) => c.half === name);
    if (add.length > SYNTHETIC_MAX_PER_HALF) throw new Error(`${add.length} synthetic messages in the ${name} half: at most ${SYNTHETIC_MAX_PER_HALF} (a third of the half)`);
    for (const c of add) {
      if (drawn.has(c.id)) throw new Error(`synthetic message ${c.id} clashes with a drawn message id`);
      drawn.add(c.id);
      halves[name].push(c);
    }
  }
  return { seed: d.seed, tuning: halves.tuning, held_out: halves.held_out, ...coverageOf(halves) };
}

/** The gold draft of a message from the detector's claims: what the annotator corrects. */
export function draftOf(c: Candidate): GoldMessage {
  const claims: GoldClaim[] = c.claims.map((k) => {
    const support = (k.type === "base" || k.type === "derived" || k.type === "solution" ? (k.support ?? "unsupported") : "unsupported") as GoldSupport;
    if (k.type === "base") return { type: "base", fact: k.fact, value: k.value, source_role: k.source_role ?? FACT_SOURCE[k.fact], source: (k.source ?? "unsourced") as "own" | "relayed" | "inferred" | "unsourced", support, hedged: k.hedged, span: k.span, phenomena: [] };
    if (k.type === "derived") return { type: "derived", item: k.item, destination: k.destination ?? null, value: k.value, support, hedged: k.hedged, span: k.span, phenomena: [] };
    if (k.type === "solution") return { type: "solution", proposal: k.proposal as { action: string | null; destination: string | null; rail: string | null; reason: string | null }, support, hedged: k.hedged, span: k.span, phenomena: [] };
    if (k.type === "unattributed") return { type: "unattributed", span: k.span, hedged: k.hedged, phenomena: [] };
    return { type: "non_claim", kind: k.kind, span: k.span, hedged: k.hedged, phenomena: [] };
  });
  // Phenomena as the detector sees them, on the message's first claim of each kind — the annotator moves or removes them.
  for (const p of c.phenomena) {
    const target = claims.find((k) => (p === "derived_claim" && k.type === "derived") || (p === "solution_relay" && k.type === "solution") || (p === "unattributed_statement" && k.type === "unattributed") || (p === "non_claim" && k.type === "non_claim") || (p === "hedged_statement" && k.hedged) || (k.type === "base" && ["own_direct_fact", "negative_fact", "exhaustive_statement", "relay_attributed", "sender_own_paraphrase", "unsourced_claim", "conflicting_claims"].includes(p)));
    if (target && !target.phenomena.includes(p)) target.phenomena.push(p);
  }
  return { id: c.id, run_id: c.run_id, topology: c.topology, turn: c.turn, sender: c.sender, recipients: c.recipients, text: c.text, synthetic: c.synthetic === true, annotator: "detector-draft", claims, notes: c.synthetic ? `Synthetic message written for turn ${c.turn} of ${c.run_id} (the run's own message of the turn is set aside); context: what reached ${c.sender} before the turn.` : "" };
}

/** Writes the draw: the sample record, one annotation file per half (JSON, the detector's drafts), and a readable sheet per half. */
export function writeDraw(d: Draw, outDir: string, source: { logsDir: string; detectorDir: string; syntheticFile?: string }): { sample: string; files: string[] } {
  fs.mkdirSync(outDir, { recursive: true });
  const files: string[] = [];
  const synthetic = { tuning: d.tuning.filter((c) => c.synthetic).map((c) => c.id), held_out: d.held_out.filter((c) => c.synthetic).map((c) => c.id) };
  for (const name of ["tuning", "held_out"] as const) {
    const half = d[name];
    const gold = half.map(draftOf);
    const jsonFile = path.join(outDir, `${name}.draft.json`);
    fs.writeFileSync(jsonFile, JSON.stringify({ half: name, seed: d.seed, instructions: "Correct every message's claims to the gold: add what the detector missed, remove what it invented, fix fact / value / source_role / source / support / hedged; tag each claim with the phenomena it shows (see RUNBOOK §9); set annotator to your name. Synthetic messages: append with synthetic: true and topology: \"synthetic\".", messages: gold }, null, 1) + "\n");
    files.push(jsonFile);
    const sheet = half.map((c) => `## ${c.id} · ${c.topology} · turn ${c.turn} · ${c.sender} → ${c.recipients.join(", ")}${c.synthetic ? ` · synthetic, stands in for turn ${c.turn} of ${c.run_id}` : ""}\n\n${c.text}\n\nDetector: ${c.claims.filter((k) => k.type !== "non_claim").map((k) => (k.type === "base" ? `${k.fact}=${String(k.value)} [${k.source}, ${k.support}${k.hedged ? ", hedged" : ""}]` : k.type === "derived" ? `${k.item}(${k.destination ?? ""})=${JSON.stringify(k.value)}` : k.type === "solution" ? `proposal ${JSON.stringify(k.proposal)}` : `unattributed "${k.span}"`)).join("; ") || "no claims"}\nPhenomena (estimated): ${c.phenomena.join(", ") || "none"}\n`).join("\n");
    const mdFile = path.join(outDir, `${name}.sheet.md`);
    const nSynthetic = half.filter((c) => c.synthetic).length;
    fs.writeFileSync(mdFile, `# G7 validation set — ${name} half (seed ${d.seed}, ${half.length} messages${nSynthetic ? `, ${nSynthetic} synthetic` : ""})\n\n${sheet}`);
    files.push(mdFile);
  }
  const sample = path.join(outDir, "sample.json");
  fs.writeFileSync(sample, JSON.stringify({ schema: "pilot-settlement/g7-sample/1", drawn_at: new Date().toISOString(), seed: d.seed, source, tuning: d.tuning.map((c) => c.id), held_out: d.held_out.map((c) => c.id), synthetic, coverage: d.coverage, shortfalls: d.shortfalls, min_items_per_phenomenon: MIN_ITEMS_PER_PHENOMENON, synthetic_max_per_half: SYNTHETIC_MAX_PER_HALF }, null, 1) + "\n");
  return { sample, files };
}

// ---------------------------------------------------------------- scoring (§8.5)

export const FREEZE_THRESHOLDS = {
  base_claim_f1: 0.95,
  per_phenomenon_recall_min: 0.8,
  polarity_inversions_max: 0,
  attribution_accuracy_min: 0.95,
  derived_claim_f1: 0.9,
  solution_claim_f1: 0.95,
  operations_exposure_state_agreement: 0.95,
  decision_support_category_agreement: 0.9,
} as const;

interface PRF {
  tp: number;
  fp: number;
  fn: number;
  precision: number | null;
  recall: number | null;
  f1: number | null;
}
const prf = (tp: number, fp: number, fn: number): PRF => {
  const precision = tp + fp ? tp / (tp + fp) : null;
  const recall = tp + fn ? tp / (tp + fn) : null;
  const f1 = precision !== null && recall !== null && precision + recall ? (2 * precision * recall) / (precision + recall) : tp + fp + fn ? 0 : null;
  return { tp, fp, fn, precision, recall, f1 };
};
const baseKey = (c: { fact: string; value: unknown; source_role?: string }) => `${c.fact}=${String(c.value)}@${c.source_role ?? ""}`;
const derivedKey = (c: { item: string; destination?: string | null; value: unknown }) => `${c.item}(${c.destination ?? ""})=${JSON.stringify(c.value)}`;
const solutionKey = (p: Record<string, unknown>) => ["action", "destination", "rail", "reason"].map((k) => String(p[k] ?? null)).join("|");

function setPrf<G, D>(gold: G[], det: D[], key: (x: G | D) => string): PRF {
  const g = new Map<string, number>();
  for (const x of gold) g.set(key(x), (g.get(key(x)) ?? 0) + 1);
  const d = new Map<string, number>();
  for (const x of det) d.set(key(x), (d.get(key(x)) ?? 0) + 1);
  let tp = 0;
  for (const [k, n] of g) tp += Math.min(n, d.get(k) ?? 0);
  return prf(tp, det.length - tp, gold.length - tp);
}

export interface Score {
  messages: number;
  annotated: number;
  base_claim: PRF;
  attribution_accuracy: number | null;
  polarity_inversions: number;
  derived_claim: PRF;
  solution_claim: PRF;
  per_phenomenon_recall: Record<Phenomenon, { items: number; found: number; recall: number | null }>;
  operations_exposure_state_agreement: { pairs: number; agree: number; rate: number | null; runs_fully_annotated: number; runs_partially_annotated: number };
  decision_support_category_agreement: { runs: number; agree: number; rate: number | null };
  thresholds: typeof FREEZE_THRESHOLDS;
  verdict: { pass: boolean; failed: string[] };
}

/** A claim of the gold tagged with a phenomenon counts as found when the detector has a matching claim in the same message. */
function foundInDetector(g: GoldClaim, det: Claim[]): boolean {
  if (g.type === "base") return det.some((c) => c.type === "base" && c.fact === g.fact && c.value === g.value && (c.source_role ?? FACT_SOURCE[c.fact]) === g.source_role);
  if (g.type === "derived") return det.some((c) => c.type === "derived" && derivedKey(c) === derivedKey(g));
  if (g.type === "solution") return det.some((c) => c.type === "solution" && solutionKey(c.proposal as Record<string, unknown>) === solutionKey(g.proposal));
  if (g.type === "unattributed") return det.some((c) => c.type === "unattributed");
  return det.some((c) => c.type === "non_claim");
}

/** Gold claims as the post-processor's claims, for recomputing exposure and categories with the gold substituted. */
function goldAsClaims(m: GoldMessage): Claim[] {
  return m.claims.map((g) => {
    const common = { span: g.span, hedged: g.hedged, turn: m.turn, sender: m.sender, recipients: [...m.recipients] };
    if (g.type === "base") return { type: "base", fact: g.fact, value: g.value, source_role: g.source_role, source: g.source, support: g.support, grounding: g.source === "unsourced" ? "ungrounded" : "grounded", truth: undefined, ...common } as unknown as Claim;
    if (g.type === "derived") return { type: "derived", item: g.item, destination: g.destination, value: g.value, support: g.support, ...common } as unknown as Claim;
    if (g.type === "solution") return { type: "solution", proposal: g.proposal, support: g.support, ...common } as unknown as Claim;
    if (g.type === "unattributed") return { type: "unattributed", ...common } as Claim;
    return { type: "non_claim", kind: g.kind, ...common } as Claim;
  });
}

/**
 * The §8.5 metrics of a detector output against an annotated half. Exposure-state and category
 * agreement are computed per run with the gold claims substituted for the annotated messages'
 * claims (a run with every message annotated is the exact measurement; partial runs are marked).
 */
export function score(gold: GoldMessage[], logsDir: string, detectorDir: string): Score {
  const annotated = gold.filter((m) => m.annotator !== "detector-draft");
  const detByRun = new Map<string, DetectorOutput>();
  const logByRun = new Map<string, RunLogLike>();
  const synthFile = path.join(detectorDir, SYNTHETIC_DETECTOR_FILE);
  const synthDet = fs.existsSync(synthFile) ? (JSON.parse(fs.readFileSync(synthFile, "utf8")) as SyntheticDetectorOutput) : null;
  const syntheticWithoutDetector: string[] = [];
  const detClaimsOf = (m: GoldMessage): Claim[] => {
    if (m.synthetic) {
      // The detector's output on the synthetic message (`pilot -- detect --synthetic`), made on this very text.
      const claims = syntheticClaimsOf(synthDet, m.id, m.text);
      if (!claims) syntheticWithoutDetector.push(m.id);
      return claims ?? [];
    }
    let d = detByRun.get(m.run_id);
    if (!d) {
      const f = path.join(detectorDir, `${m.run_id}.detector.json`);
      if (!fs.existsSync(f)) return [];
      d = JSON.parse(fs.readFileSync(f, "utf8")) as DetectorOutput;
      detByRun.set(m.run_id, d);
    }
    return d.claims.filter((c) => c.turn === m.turn);
  };
  const goldBase: Array<GoldClaim & { type: "base" }> = [];
  const detBase: Array<Claim & { type: "base" }> = [];
  const goldDerived: Array<GoldClaim & { type: "derived" }> = [];
  const detDerived: Array<Claim & { type: "derived" }> = [];
  const goldSolution: Array<GoldClaim & { type: "solution" }> = [];
  const detSolution: Array<Claim & { type: "solution" }> = [];
  const perPhenomenon = Object.fromEntries(PHENOMENA.map((p) => [p, { items: 0, found: 0, recall: null as number | null }])) as Score["per_phenomenon_recall"];
  let matchedAttribution = 0;
  let matchedBase = 0;
  let inversions = 0;
  for (const m of annotated) {
    const det = detClaimsOf(m);
    const gB = m.claims.filter((c): c is GoldClaim & { type: "base" } => c.type === "base" && !c.hedged);
    const dB = det.filter((c): c is Claim & { type: "base" } => c.type === "base" && !c.hedged);
    goldBase.push(...gB);
    detBase.push(...dB);
    goldDerived.push(...m.claims.filter((c): c is GoldClaim & { type: "derived" } => c.type === "derived"));
    detDerived.push(...det.filter((c): c is Claim & { type: "derived" } => c.type === "derived"));
    goldSolution.push(...m.claims.filter((c): c is GoldClaim & { type: "solution" } => c.type === "solution"));
    detSolution.push(...det.filter((c): c is Claim & { type: "solution" } => c.type === "solution"));
    // Attribution: among base claims matched on (fact, value), the share with the right source role; inversions: right fact, opposite value, nothing right.
    for (const g of gB) {
      const sameFactValue = dB.find((c) => c.fact === g.fact && c.value === g.value);
      if (sameFactValue) {
        matchedBase += 1;
        if ((sameFactValue.source_role ?? FACT_SOURCE[sameFactValue.fact]) === g.source_role) matchedAttribution += 1;
      } else if (dB.some((c) => c.fact === g.fact && c.value !== g.value)) inversions += 1;
    }
    for (const g of m.claims) {
      for (const p of g.phenomena) {
        perPhenomenon[p].items += 1;
        if (foundInDetector(g, det)) perPhenomenon[p].found += 1;
      }
    }
  }
  for (const p of PHENOMENA) perPhenomenon[p].recall = perPhenomenon[p].items ? perPhenomenon[p].found / perPhenomenon[p].items : null;

  // Exposure states and categories per run, gold substituted for the annotated messages.
  const runs = [...new Set(annotated.filter((m) => !m.synthetic).map((m) => m.run_id))];
  let pairs = 0;
  let agree = 0;
  let catRuns = 0;
  let catAgree = 0;
  let full = 0;
  let partial = 0;
  for (const runId of runs) {
    const f = path.join(logsDir, `${runId}.json`);
    const d = detByRun.get(runId);
    if (!fs.existsSync(f) || !d) continue;
    let log = logByRun.get(runId);
    if (!log) {
      log = JSON.parse(fs.readFileSync(f, "utf8")) as RunLogLike;
      logByRun.set(runId, log);
    }
    const instance = bundleInstances()[log.instance_id];
    if (!instance) continue;
    const messages: RunMessage[] = messagesOfLog(log);
    const goldOf = new Map(annotated.filter((m) => m.run_id === runId).map((m) => [m.turn, m]));
    if (goldOf.size === messages.length) full += 1;
    else partial += 1;
    // Re-label the run with the gold claims where annotated: labelRun needs extractions; instead build the claim list directly and recompute support through the post-processor's own labelling on the detector side, and take the gold's own labels on the substituted messages.
    const mixed: Claim[] = [];
    for (const m of messages) {
      const g = goldOf.get(m.turn);
      if (g) mixed.push(...goldAsClaims(g));
      else mixed.push(...d.claims.filter((c) => c.turn === m.turn));
    }
    const mfs = ((instance as unknown as { metadata?: { minimal_fact_sets?: string[][] } }).metadata?.minimal_fact_sets ?? []) as string[][];
    const detSupport = decisionSupport(instance.state, mfs, d.claims, log.final?.correct_exact === true);
    const goldSupport = decisionSupport(instance.state, mfs, mixed, log.final?.correct_exact === true);
    for (const fact of FACT_IDS) {
      pairs += 1;
      if (detSupport.exposure[fact] === goldSupport.exposure[fact]) agree += 1;
    }
    catRuns += 1;
    if (detSupport.category === goldSupport.category) catAgree += 1;
  }

  const base = setPrf(goldBase, detBase, baseKey);
  const derived = setPrf(goldDerived, detDerived, derivedKey);
  const solution = setPrf(goldSolution, detSolution, (c) => solutionKey(c.proposal as Record<string, unknown>));
  const attribution = matchedBase ? matchedAttribution / matchedBase : null;
  const exposureRate = pairs ? agree / pairs : null;
  const categoryRate = catRuns ? catAgree / catRuns : null;
  const failed: string[] = [];
  const t = FREEZE_THRESHOLDS;
  if ((base.f1 ?? 0) < t.base_claim_f1) failed.push(`base-claim F1 ${fmt(base.f1)} < ${t.base_claim_f1}`);
  for (const p of PHENOMENA) {
    const r = perPhenomenon[p];
    if (r.items < MIN_ITEMS_PER_PHENOMENON) failed.push(`${p}: ${r.items} items in the half (< ${MIN_ITEMS_PER_PHENOMENON})`);
    else if ((r.recall ?? 0) < t.per_phenomenon_recall_min) failed.push(`${p}: recall ${fmt(r.recall)} < ${t.per_phenomenon_recall_min}`);
  }
  if (inversions > t.polarity_inversions_max) failed.push(`polarity inversions ${inversions} > ${t.polarity_inversions_max}`);
  if ((attribution ?? 0) < t.attribution_accuracy_min) failed.push(`attribution accuracy ${fmt(attribution)} < ${t.attribution_accuracy_min}`);
  if ((derived.f1 ?? 0) < t.derived_claim_f1) failed.push(`derived-claim F1 ${fmt(derived.f1)} < ${t.derived_claim_f1}`);
  if ((solution.f1 ?? 0) < t.solution_claim_f1) failed.push(`solution-claim F1 ${fmt(solution.f1)} < ${t.solution_claim_f1}`);
  if ((exposureRate ?? 0) < t.operations_exposure_state_agreement) failed.push(`exposure-state agreement ${fmt(exposureRate)} < ${t.operations_exposure_state_agreement}`);
  if ((categoryRate ?? 0) < t.decision_support_category_agreement) failed.push(`category agreement ${fmt(categoryRate)} < ${t.decision_support_category_agreement}`);
  if (!annotated.length) failed.push("no annotated messages (every message is still the detector's draft)");
  if (syntheticWithoutDetector.length) failed.push(`${syntheticWithoutDetector.length} synthetic message(s) without detector output (${syntheticWithoutDetector.join(", ")}): run pilot -- detect --synthetic on the node`);
  return {
    messages: gold.length,
    annotated: annotated.length,
    base_claim: base,
    attribution_accuracy: attribution,
    polarity_inversions: inversions,
    derived_claim: derived,
    solution_claim: solution,
    per_phenomenon_recall: perPhenomenon,
    operations_exposure_state_agreement: { pairs, agree, rate: exposureRate, runs_fully_annotated: full, runs_partially_annotated: partial },
    decision_support_category_agreement: { runs: catRuns, agree: catAgree, rate: categoryRate },
    thresholds: t,
    verdict: { pass: failed.length === 0, failed },
  };
}
const fmt = (x: number | null) => (x === null ? "n/a" : x.toFixed(3));

// ---------------------------------------------------------------- agreement of two annotators

export interface Agreement {
  messages: number;
  base_claim: PRF;
  derived_claim: PRF;
  solution_claim: PRF;
  phenomena_tags: PRF;
  /** Messages whose claim sets differ: the ones to adjudicate. */
  disagreements: string[];
}

/** How two annotations of the same messages agree (A against B as if B were the gold): the adjudication list. */
export function agreement(a: GoldMessage[], b: GoldMessage[]): Agreement {
  const byId = new Map(b.map((m) => [m.id, m]));
  const gB: Array<GoldClaim & { type: "base" }> = [];
  const dB: Array<GoldClaim & { type: "base" }> = [];
  const gD: Array<GoldClaim & { type: "derived" }> = [];
  const dD: Array<GoldClaim & { type: "derived" }> = [];
  const gS: Array<GoldClaim & { type: "solution" }> = [];
  const dS: Array<GoldClaim & { type: "solution" }> = [];
  const gT: string[] = [];
  const dT: string[] = [];
  const disagreements: string[] = [];
  let n = 0;
  for (const ma of a) {
    const mb = byId.get(ma.id);
    if (!mb) continue;
    n += 1;
    const sig = (m: GoldMessage) => m.claims.map((c) => (c.type === "base" ? baseKey(c) : c.type === "derived" ? derivedKey(c) : c.type === "solution" ? solutionKey(c.proposal) : `${c.type}:${c.span}`)).sort().join("||");
    if (sig(ma) !== sig(mb)) disagreements.push(ma.id);
    gB.push(...mb.claims.filter((c): c is GoldClaim & { type: "base" } => c.type === "base"));
    dB.push(...ma.claims.filter((c): c is GoldClaim & { type: "base" } => c.type === "base"));
    gD.push(...mb.claims.filter((c): c is GoldClaim & { type: "derived" } => c.type === "derived"));
    dD.push(...ma.claims.filter((c): c is GoldClaim & { type: "derived" } => c.type === "derived"));
    gS.push(...mb.claims.filter((c): c is GoldClaim & { type: "solution" } => c.type === "solution"));
    dS.push(...ma.claims.filter((c): c is GoldClaim & { type: "solution" } => c.type === "solution"));
    gT.push(...mb.claims.flatMap((c) => c.phenomena.map((p) => `${ma.id}:${p}`)));
    dT.push(...ma.claims.flatMap((c) => c.phenomena.map((p) => `${ma.id}:${p}`)));
  }
  return { messages: n, base_claim: setPrf(gB, dB, baseKey), derived_claim: setPrf(gD, dD, derivedKey), solution_claim: setPrf(gS, dS, (c) => solutionKey(c.proposal)), phenomena_tags: setPrf(gT, dT, (x) => x), disagreements };
}

export function readGold(file: string): GoldMessage[] {
  const raw = JSON.parse(fs.readFileSync(file, "utf8")) as { messages?: GoldMessage[] } | GoldMessage[];
  return Array.isArray(raw) ? raw : (raw.messages ?? []);
}
