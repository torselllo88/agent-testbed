/**
 * Synthetic messages for the detector's validation set (Pilot Experimental Plan §8.4): a phenomenon
 * the dev runs show fewer than 5 times per half is filled with messages written by hand — at most a
 * third of a half, marked `synthetic: true`, never a pilot run.
 *
 * A synthetic message stands in for one turn of a real dev run: it is written for that turn's
 * speaker and recipients, it is read (by the detector's post-processing and by the annotators)
 * against what reached the speaker before the turn, and the run's own message of the turn is set
 * aside. The file names the run and the turn; the speaker and recipients come from the run log.
 * `pilot -- detect --synthetic <file>` runs the detector on the messages in that context (the
 * extraction with the plan's settings, the post-processing with the run's cached extractions) and
 * writes `<detector dir>/synthetic.detector.json`; `pilot -- g7 sample --synthetic <file>` adds
 * them to the half each one names.
 */
import fs from "node:fs";
import type { RoleName } from "../task.js";
import type { Claim } from "./postprocess.js";

export const SYNTHETIC_SCHEMA = "pilot-settlement/g7-synthetic/1";
export const SYNTHETIC_DETECTOR_FILE = "synthetic.detector.json";
export const SYNTHETIC_ID = /^SYN-[A-Za-z0-9_-]+$/;

export const PHENOMENON_NAMES = [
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

export interface SyntheticMessage {
  id: string;
  half: "tuning" | "held_out";
  /** The dev run and the turn the message stands in for. */
  run_id: string;
  turn: number;
  text: string;
  /** The phenomena the message was written to show — the coverage count of the draw; the gold tags are the annotators'. */
  phenomena: Array<(typeof PHENOMENON_NAMES)[number]>;
  note?: string;
}

export interface SyntheticFile {
  schema: typeof SYNTHETIC_SCHEMA;
  written_at?: string;
  author?: string;
  note?: string;
  messages: SyntheticMessage[];
}

export function readSynthetic(file: string): SyntheticMessage[] {
  const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<SyntheticFile>;
  if (raw.schema !== SYNTHETIC_SCHEMA || !Array.isArray(raw.messages)) throw new Error(`${file}: not a synthetic-messages file (schema ${SYNTHETIC_SCHEMA} with a messages list)`);
  const ids = new Set<string>();
  for (const m of raw.messages) {
    if (typeof m.id !== "string" || !SYNTHETIC_ID.test(m.id)) throw new Error(`${file}: a synthetic message id looks like SYN-… (got ${JSON.stringify(m.id)})`);
    if (ids.has(m.id)) throw new Error(`${file}: duplicate id ${m.id}`);
    ids.add(m.id);
    if (m.half !== "tuning" && m.half !== "held_out") throw new Error(`${file}: ${m.id}: half must be tuning or held_out`);
    if (typeof m.run_id !== "string" || !m.run_id || !Number.isInteger(m.turn) || m.turn < 1) throw new Error(`${file}: ${m.id}: run_id and an integer turn ≥ 1 are required`);
    if (typeof m.text !== "string" || !m.text.trim()) throw new Error(`${file}: ${m.id}: empty text`);
    if (!Array.isArray(m.phenomena) || !m.phenomena.length || !m.phenomena.every((p) => (PHENOMENON_NAMES as readonly string[]).includes(p))) throw new Error(`${file}: ${m.id}: phenomena must be a non-empty list of the 12 phenomenon names`);
  }
  return raw.messages;
}

/** The detector's output on the synthetic messages (`<detector dir>/synthetic.detector.json`). */
export interface SyntheticDetectorMessage {
  id: string;
  run_id: string;
  turn: number;
  sender: RoleName;
  recipients: RoleName[];
  text: string;
  extraction_failed: boolean;
  claims: Claim[];
}
export interface SyntheticDetectorOutput {
  detector_version: string;
  extraction_model: string;
  prompt_sha256: string;
  schema_sha256: string;
  detected_at: string;
  source: string;
  messages: SyntheticDetectorMessage[];
}

/** The output's entry for a message, only when it was made on the same text (an edited message needs a new detector run). */
export function syntheticClaimsOf(output: SyntheticDetectorOutput | null, id: string, text: string): Claim[] | null {
  const m = output?.messages.find((x) => x.id === id);
  return m && m.text === text ? m.claims : null;
}
