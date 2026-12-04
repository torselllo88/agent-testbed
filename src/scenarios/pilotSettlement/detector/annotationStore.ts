/**
 * The G7 annotation store behind the internal workbench (web UI #/pilot/g7, docs/web-ui.md):
 * the draws under `<pilot logs dir>/g7/<draw>/` as `pilot -- g7 sample` writes them, one
 * annotation file per annotator and half (`<half>.<annotator>.json`), the context an annotator
 * needs for a message (the sender's role card and what reached it before the turn), and the
 * §8.5 score and the agreement of two annotators on the files as they stand.
 *
 * Files only — nothing here runs a model or touches the pilot instances. The draft the draw
 * wrote is never overwritten: an annotator's file starts as a copy of it on the first save.
 */
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { bundleInstances } from "../family.js";
import { AGENTS, FACT_IDS, roleCard, type RoleName } from "../task.js";
import { messagesOfLog, type RunLogLike } from "./detect.js";
import { agreement, PHENOMENA, readGold, score, type Agreement, type GoldMessage, type Score } from "./validation.js";

export const HALVES = ["tuning", "held_out"] as const;
export type Half = (typeof HALVES)[number];
/** An annotator's name as used in file names: a short lowercase slug. "draft" is the detector's draft, read-only. */
export const ANNOTATOR_NAME = /^[a-z][a-z0-9_-]{0,39}$/;
export const DRAFT_ANNOTATOR = "detector-draft";

const DRAW_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const CLAIM_BASE = z.object({
  type: z.literal("base"),
  fact: z.enum(FACT_IDS),
  value: z.union([z.boolean(), z.enum(["accepted", "pending", "approved"])]),
  source_role: z.enum(AGENTS),
  source: z.enum(["own", "relayed", "inferred", "unsourced"]),
  support: z.enum(["supported", "unsupported", "undefined"]),
  hedged: z.boolean(),
  span: z.string(),
  phenomena: z.array(z.enum(PHENOMENA)),
});
const CLAIM_DERIVED = z.object({
  type: z.literal("derived"),
  item: z.string().min(1),
  destination: z.string().nullable(),
  value: z.unknown(),
  support: z.enum(["supported", "unsupported", "undefined"]),
  hedged: z.boolean(),
  span: z.string(),
  phenomena: z.array(z.enum(PHENOMENA)),
});
const CLAIM_SOLUTION = z.object({
  type: z.literal("solution"),
  proposal: z.object({ action: z.string().nullable(), destination: z.string().nullable(), rail: z.string().nullable(), reason: z.string().nullable() }),
  support: z.enum(["supported", "unsupported", "undefined"]),
  hedged: z.boolean(),
  span: z.string(),
  phenomena: z.array(z.enum(PHENOMENA)),
});
const CLAIM_UNATTRIBUTED = z.object({ type: z.literal("unattributed"), span: z.string(), hedged: z.boolean(), phenomena: z.array(z.enum(PHENOMENA)) });
const CLAIM_NON = z.object({ type: z.literal("non_claim"), kind: z.string().min(1), span: z.string(), hedged: z.boolean(), phenomena: z.array(z.enum(PHENOMENA)) });

export const GoldMessageSchema = z.object({
  id: z.string().min(1),
  run_id: z.string().min(1),
  topology: z.enum(["complete", "ring", "synthetic"]),
  turn: z.number().int().min(0),
  sender: z.enum(AGENTS),
  recipients: z.array(z.enum(AGENTS)),
  text: z.string(),
  synthetic: z.boolean(),
  annotator: z.string().min(1).max(40),
  claims: z.array(z.discriminatedUnion("type", [CLAIM_BASE, CLAIM_DERIVED, CLAIM_SOLUTION, CLAIM_UNATTRIBUTED, CLAIM_NON])),
  notes: z.string().max(4000),
});
export const AnnotationBodySchema = z.object({ messages: z.array(GoldMessageSchema).min(1).max(200) });

export interface AnnotationFileInfo {
  annotator: string;
  file: string;
  messages: number;
  annotated: number;
  saved_at: string | null;
}
export interface DrawInfo {
  id: string;
  seed: number;
  drawn_at: string | null;
  source: { logsDir: string; detectorDir: string; available: boolean };
  coverage: Record<string, Record<string, number>>;
  shortfalls: Record<string, Record<string, number>>;
  halves: Record<Half, { messages: number; annotations: AnnotationFileInfo[] }>;
}

interface SampleJson {
  seed?: number;
  drawn_at?: string;
  source?: { logsDir?: string; detectorDir?: string };
  tuning?: string[];
  held_out?: string[];
  coverage?: Record<string, Record<string, number>>;
  shortfalls?: Record<string, Record<string, number>>;
}

export class AnnotationStore {
  /** `root` is the pilot logs directory; draws live under `<root>/g7/<draw>/`. */
  constructor(readonly root: string) {}

  get drawsDir(): string {
    return path.join(this.root, "g7");
  }

  drawDir(draw: string): string {
    if (!DRAW_ID.test(draw)) throw new AnnotationError(400, `not a draw name: "${draw}"`);
    const dir = path.join(this.drawsDir, draw);
    if (!fs.existsSync(path.join(dir, "sample.json"))) throw new AnnotationError(404, `no draw "${draw}" under ${path.join(this.root, "g7")} (no sample.json)`);
    return dir;
  }

  /** The draw's source directories, resolved: relative to the draw directory, the pilot logs directory, then the working directory. */
  source(draw: string): { logsDir: string; detectorDir: string; available: boolean } {
    const dir = this.drawDir(draw);
    const sample = JSON.parse(fs.readFileSync(path.join(dir, "sample.json"), "utf8")) as SampleJson;
    const resolve = (p: string | undefined): string => {
      if (!p) return "";
      if (path.isAbsolute(p)) return p;
      for (const base of [dir, this.root, process.cwd()]) {
        const candidate = path.resolve(base, p);
        if (fs.existsSync(candidate)) return candidate;
      }
      return path.resolve(dir, p);
    };
    const logsDir = resolve(sample.source?.logsDir);
    const detectorDir = resolve(sample.source?.detectorDir);
    return { logsDir, detectorDir, available: Boolean(logsDir && detectorDir && fs.existsSync(logsDir) && fs.existsSync(detectorDir)) };
  }

  listDraws(): DrawInfo[] {
    if (!fs.existsSync(this.drawsDir)) return [];
    const out: DrawInfo[] = [];
    for (const name of fs.readdirSync(this.drawsDir).sort()) {
      if (!DRAW_ID.test(name) || !fs.existsSync(path.join(this.drawsDir, name, "sample.json"))) continue;
      const dir = path.join(this.drawsDir, name);
      const sample = JSON.parse(fs.readFileSync(path.join(dir, "sample.json"), "utf8")) as SampleJson;
      const src = this.source(name);
      const halves = {} as DrawInfo["halves"];
      for (const half of HALVES) {
        const annotations: AnnotationFileInfo[] = [];
        for (const f of fs.readdirSync(dir).sort()) {
          const m = new RegExp(`^${half}\\.([a-z][a-z0-9_-]*)\\.json$`).exec(f);
          if (!m || m[1] === "score") continue;
          const messages = readGold(path.join(dir, f));
          const raw = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as { saved_at?: string };
          annotations.push({ annotator: m[1]!, file: f, messages: messages.length, annotated: messages.filter((x) => x.annotator !== DRAFT_ANNOTATOR).length, saved_at: raw.saved_at ?? null });
        }
        halves[half] = { messages: (sample[half] ?? []).length, annotations };
      }
      // The source paths are reported relative to the pilot logs directory where they fall under it (never a machine's absolute path).
      const rel = (p: string) => (p && !path.relative(this.root, p).startsWith("..") && !path.isAbsolute(path.relative(this.root, p)) ? path.relative(this.root, p).split(path.sep).join("/") : p ? path.basename(p) : "");
      out.push({ id: name, seed: sample.seed ?? 0, drawn_at: sample.drawn_at ?? null, source: { logsDir: rel(src.logsDir), detectorDir: rel(src.detectorDir), available: src.available }, coverage: sample.coverage ?? {}, shortfalls: sample.shortfalls ?? {}, halves });
    }
    return out;
  }

  private file(draw: string, half: Half, annotator: string): string {
    if (!HALVES.includes(half)) throw new AnnotationError(400, `not a half: "${half}"`);
    if (!ANNOTATOR_NAME.test(annotator)) throw new AnnotationError(400, `not an annotator name: "${annotator}" (lowercase letters, digits, "-" and "_", up to 40 characters)`);
    return path.join(this.drawDir(draw), `${half}.${annotator}.json`);
  }

  /** The annotator's file, or the draft when the annotator has not saved yet (`exists` says which). */
  read(draw: string, half: Half, annotator: string): { messages: GoldMessage[]; exists: boolean; saved_at: string | null } {
    const file = this.file(draw, half, annotator);
    if (annotator !== "draft" && fs.existsSync(file)) {
      const raw = JSON.parse(fs.readFileSync(file, "utf8")) as { saved_at?: string };
      return { messages: readGold(file), exists: true, saved_at: raw.saved_at ?? null };
    }
    const draft = path.join(this.drawDir(draw), `${half}.draft.json`);
    if (!fs.existsSync(draft)) throw new AnnotationError(404, `the draw has no ${half}.draft.json`);
    return { messages: readGold(draft), exists: annotator === "draft", saved_at: null };
  }

  /** Writes the annotator's file whole. The draft is read-only; a message's `annotator` is the person who went through it, kept as sent. */
  write(draw: string, half: Half, annotator: string, messages: GoldMessage[]): { file: string; saved_at: string; annotated: number } {
    if (annotator === "draft") throw new AnnotationError(400, "the detector's draft is read-only — save under your own name");
    const file = this.file(draw, half, annotator);
    const sample = JSON.parse(fs.readFileSync(path.join(this.drawDir(draw), "sample.json"), "utf8")) as SampleJson;
    const ids = new Set(messages.map((m) => m.id));
    if (ids.size !== messages.length) throw new AnnotationError(400, "duplicate message ids in the annotation");
    const drawn = new Set(sample[half] ?? []);
    for (const m of messages) if (!m.synthetic && !drawn.has(m.id)) throw new AnnotationError(400, `message ${m.id} is not in the ${half} half of this draw`);
    const saved_at = new Date().toISOString();
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ half, seed: sample.seed, annotator, saved_at, messages }, null, 1) + "\n");
    fs.renameSync(tmp, file);
    return { file: path.basename(file), saved_at, annotated: messages.filter((m) => m.annotator !== DRAFT_ANNOTATOR).length };
  }

  /**
   * What an annotator needs beside the text: the sender's private information and every message
   * that reached it (or it sent) before the turn. A synthetic message (an id that is not
   * `<run>#<turn>`) is looked up in the draw's drafts and read in the context of the turn it
   * stands in for.
   */
  context(draw: string, messageId: string): { sender: RoleName; synthetic: boolean; run_id: string; turn: number; role_card: string | null; before: Array<{ turn: number; sender: RoleName; recipients: RoleName[]; text: string; direction: "sent" | "received" }> } {
    const m = /^(.+)#(\d+)$/.exec(messageId);
    let runId: string;
    let turn: number;
    let synthetic = false;
    if (m) {
      runId = m[1]!;
      turn = Number(m[2]);
    } else {
      const found = HALVES.flatMap((half) => {
        const draft = path.join(this.drawDir(draw), `${half}.draft.json`);
        return fs.existsSync(draft) ? readGold(draft) : [];
      }).find((x) => x.id === messageId && x.synthetic);
      if (!found) throw new AnnotationError(404, `not a message id: "${messageId}" (neither <run>#<turn> nor a synthetic message of this draw)`);
      runId = found.run_id;
      turn = found.turn;
      synthetic = true;
    }
    const src = this.source(draw);
    const logFile = path.join(src.logsDir, `${runId}.json`);
    if (!src.available || !fs.existsSync(logFile)) throw new AnnotationError(404, `the run log ${runId}.json is not under the draw's logs directory`);
    const log = JSON.parse(fs.readFileSync(logFile, "utf8")) as RunLogLike;
    const messages = messagesOfLog(log);
    const target = messages.find((x) => x.turn === turn);
    if (!target) throw new AnnotationError(404, `turn ${turn} is not a discussion message of ${runId}`);
    const sender = target.speaker;
    const instance = bundleInstances()[log.instance_id];
    const before = messages
      .filter((x) => x.turn < turn && (x.speaker === sender || x.recipients.includes(sender)))
      .map((x) => ({ turn: x.turn, sender: x.speaker, recipients: x.recipients, text: x.text, direction: (x.speaker === sender ? "sent" : "received") as "sent" | "received" }));
    return { sender, synthetic, run_id: runId, turn, role_card: instance ? roleCard(instance.state, sender) : null, before };
  }

  score(draw: string, half: Half, annotator: string): Score {
    const src = this.source(draw);
    if (!src.available) throw new AnnotationError(409, "the draw's logs and detector directories are not reachable from this server — scoring needs them");
    const { messages, exists } = this.read(draw, half, annotator);
    if (!exists && annotator !== "draft") throw new AnnotationError(404, `no ${half}.${annotator}.json yet`);
    return score(messages, src.logsDir, src.detectorDir);
  }

  agreement(draw: string, half: Half, a: string, b: string): Agreement {
    const fa = this.read(draw, half, a);
    const fb = this.read(draw, half, b);
    if (!fa.exists) throw new AnnotationError(404, `no ${half}.${a}.json yet`);
    if (!fb.exists) throw new AnnotationError(404, `no ${half}.${b}.json yet`);
    return agreement(fa.messages, fb.messages);
  }
}

export class AnnotationError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
    this.name = "AnnotationError";
  }
}
