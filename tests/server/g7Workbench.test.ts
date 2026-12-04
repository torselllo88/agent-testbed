import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BatchService } from "../../src/batch/service.js";
import { ExperimentService } from "../../src/experiment/service.js";
import { HumanInteractionService } from "../../src/interaction/service.js";
import { ProviderRegistry } from "../../src/llm/registry.js";
import { StubProvider } from "../../src/llm/stubProvider.js";
import { createInMemoryDb } from "../../src/persistence/db.js";
import { ScenarioRepository } from "../../src/persistence/scenarioRepository.js";
import { BUILTIN_SCENARIOS, createEvaluatorRegistry, registerBuiltinStubs } from "../../src/scenarios/index.js";
import { DEMO_DATA_DIR } from "../../src/scenarios/pilotSettlement/demoData.js";
import { candidates, draw, syntheticCandidates, withSynthetic, writeDraw, type GoldMessage } from "../../src/scenarios/pilotSettlement/detector/validation.js";
import { createApp } from "../../src/server/app.js";

/**
 * The internal workbench's G7 annotation API (/api/pilot/g7/*) on a draw from the research demo's
 * dataset: the draws' listing, the draft and an annotator's file, saving (validated, the draft
 * read-only), the context of a message, the score and the agreement; and every route 404 on a
 * server without the workbench.
 */

const LOGS = path.join(DEMO_DATA_DIR, "dev-runs");
const DETECTOR = path.join(DEMO_DATA_DIR, "detector");
const available = fs.existsSync(path.join(DETECTOR, "DEV-01-COMPLETE.detector.json"));

describe.skipIf(!available)("internal workbench: G7 annotation API", () => {
  let logsDir: string;
  let base: string;
  let plainBase: string;
  const servers: Array<() => Promise<void>> = [];

  async function start(workbench: boolean) {
    const db = createInMemoryDb();
    new ScenarioRepository(db).syncBuiltins(BUILTIN_SCENARIOS);
    const providers = new ProviderRegistry([], registerBuiltinStubs(new StubProvider()));
    const evaluators = createEvaluatorRegistry();
    const service = new ExperimentService({ db, providers, evaluators });
    const batches = new BatchService({ db, providers, evaluators, service });
    const interaction = new HumanInteractionService({ db, providers, experiments: service });
    const server = createApp({ db, providers, evaluators, service, batches, interaction, workbench: workbench ? { pilotLogsDir: logsDir } : undefined });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    servers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }
  const call = async (method: string, url: string, body?: unknown) => {
    const res = await fetch(url, { method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };

  beforeAll(async () => {
    logsDir = fs.mkdtempSync(path.join(os.tmpdir(), "pilot-wb-"));
    // A draw as `pilot -- g7 sample` writes it, with the sources relative to the draw directory.
    const outDir = path.join(logsDir, "g7", "draw-1");
    const rel = (p: string) => path.relative(outDir, p).split(path.sep).join("/");
    // One synthetic message in the tuning half, standing in for turn 4 of DEV-01-RING.
    const synthetic = syntheticCandidates([{ id: "SYN-T01", half: "tuning", run_id: "DEV-01-RING", turn: 4, text: "I think Treasury approval is probably approved.", phenomena: ["hedged_statement", "unsourced_claim"] }], LOGS, DETECTOR);
    writeDraw(withSynthetic(draw(candidates(LOGS, DETECTOR), { seed: 20261201 }), synthetic), outDir, { logsDir: rel(LOGS), detectorDir: rel(DETECTOR) });
    fs.mkdirSync(path.join(logsDir, "g7", "not-a-draw"));
    base = await start(true);
    plainBase = await start(false);
  });
  afterAll(async () => {
    for (const close of servers) await close();
    fs.rmSync(logsDir, { recursive: true, force: true });
  });

  it("announces the workbench in /api/meta and lists the draws with their halves and files", async () => {
    expect((await call("GET", `${base}/api/meta`)).body.workbench).toBe(true);
    expect((await call("GET", `${plainBase}/api/meta`)).body.workbench).toBe(false);
    const { status, body } = await call("GET", `${base}/api/pilot/g7`);
    expect(status).toBe(200);
    expect(body.draws).toHaveLength(1);
    expect(body.draws[0]).toMatchObject({ id: "draw-1", seed: 20261201, source: { available: true } });
    expect(body.draws[0].source.logsDir).not.toMatch(/^[A-Za-z]:|^\//); // relative, never a machine's path
    expect(body.draws[0].halves.tuning).toMatchObject({ messages: 31, annotations: [{ annotator: "draft", annotated: 0, messages: 31 }] } /* 30 drawn + 1 synthetic */);
    expect(body.draws[0].coverage.tuning.own_direct_fact).toBeGreaterThanOrEqual(5);
  });

  it("serves the draft until the annotator saves, then the annotator's file; the draft stays read-only", async () => {
    const fresh = await call("GET", `${base}/api/pilot/g7/draw-1/tuning?annotator=anna`);
    expect(fresh.status).toBe(200);
    expect(fresh.body).toMatchObject({ draw: "draw-1", half: "tuning", annotator: "anna", exists: false, saved_at: null });
    expect(fresh.body.messages).toHaveLength(31);
    expect(fresh.body.messages.every((m: GoldMessage) => m.annotator === "detector-draft")).toBe(true);

    const messages = fresh.body.messages as GoldMessage[];
    messages[0]!.annotator = "anna";
    messages[0]!.notes = "checked";
    messages[1]!.annotator = "anna";
    const saved = await call("PUT", `${base}/api/pilot/g7/draw-1/tuning/anna`, { messages });
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({ file: "tuning.anna.json", annotated: 2 });
    expect(fs.existsSync(path.join(logsDir, "g7", "draw-1", "tuning.anna.json"))).toBe(true);

    const again = await call("GET", `${base}/api/pilot/g7/draw-1/tuning?annotator=anna`);
    expect(again.body.exists).toBe(true);
    expect(again.body.saved_at).toBe(saved.body.saved_at);
    expect(again.body.messages[0].notes).toBe("checked");
    // The draft is untouched and cannot be written.
    const draft = await call("GET", `${base}/api/pilot/g7/draw-1/tuning?annotator=draft`);
    expect(draft.body.messages[0].annotator).toBe("detector-draft");
    expect((await call("PUT", `${base}/api/pilot/g7/draw-1/tuning/draft`, { messages })).status).toBe(400);
    // The listing now shows the file.
    const list = await call("GET", `${base}/api/pilot/g7`);
    expect(list.body.draws[0].halves.tuning.annotations.map((a: { annotator: string }) => a.annotator)).toEqual(["anna", "draft"]);
  });

  it("validates what it saves: the claim schema, the annotator name, the half's membership", async () => {
    const { body } = await call("GET", `${base}/api/pilot/g7/draw-1/tuning?annotator=draft`);
    const messages = body.messages as GoldMessage[];
    const bad = JSON.parse(JSON.stringify(messages)) as GoldMessage[];
    (bad[0]!.claims[0] as unknown as { phenomena: string[] }).phenomena = ["not_a_phenomenon"];
    const r1 = await call("PUT", `${base}/api/pilot/g7/draw-1/tuning/anna`, { messages: bad });
    expect(r1.status).toBe(400);
    expect(r1.body.error).toMatch(/phenomena/);
    expect((await call("PUT", `${base}/api/pilot/g7/draw-1/tuning/Anna%20B`, { messages })).status).toBe(400);
    const foreign = JSON.parse(JSON.stringify(messages)) as GoldMessage[];
    foreign[0]!.id = "DEV-99-RING#1";
    const r3 = await call("PUT", `${base}/api/pilot/g7/draw-1/tuning/anna`, { messages: foreign });
    expect(r3.status).toBe(400);
    expect(r3.body.error).toMatch(/not in the tuning half/);
    // A synthetic message may be appended.
    const withSynthetic = [...messages, { ...messages[0]!, id: "SYN-1", run_id: "SYN", topology: "synthetic" as const, synthetic: true, annotator: "anna" }];
    expect((await call("PUT", `${base}/api/pilot/g7/draw-1/tuning/anna`, { messages: withSynthetic })).status).toBe(200);
    expect((await call("GET", `${base}/api/pilot/g7/no-such-draw/tuning`)).status).toBe(404);
  });

  it("gives a message's context: the sender's role card and what reached it before the turn", async () => {
    const { body } = await call("GET", `${base}/api/pilot/g7/draw-1/tuning?annotator=draft`);
    const m = (body.messages as GoldMessage[]).find((x) => x.turn > 3)!;
    const ctx = await call("GET", `${base}/api/pilot/g7/draw-1/context/${encodeURIComponent(m.id)}`);
    expect(ctx.status).toBe(200);
    expect(ctx.body.sender).toBe(m.sender);
    expect(ctx.body.role_card).toContain(`(${m.sender})`);
    expect(ctx.body.before.every((b: { turn: number; sender: string; recipients: string[]; direction: string }) => b.turn < m.turn && (b.direction === "sent" ? b.sender === m.sender : b.recipients.includes(m.sender)))).toBe(true);
    expect((await call("GET", `${base}/api/pilot/g7/draw-1/context/DEV-01-COMPLETE%23999`)).status).toBe(404);
    // A synthetic message: the context of the turn it stands in for.
    const syn = (body.messages as GoldMessage[]).find((x) => x.id === "SYN-T01")!;
    expect(syn).toMatchObject({ synthetic: true, topology: "synthetic", run_id: "DEV-01-RING", turn: 4 });
    const sctx = await call("GET", `${base}/api/pilot/g7/draw-1/context/SYN-T01`);
    expect(sctx.status).toBe(200);
    expect(sctx.body).toMatchObject({ sender: syn.sender, synthetic: true, run_id: "DEV-01-RING", turn: 4 });
    expect(sctx.body.before.every((b: { turn: number }) => b.turn < 4)).toBe(true);
    expect((await call("GET", `${base}/api/pilot/g7/draw-1/context/SYN-NONE`)).status).toBe(404);
  });

  it("scores a saved file and measures the agreement of two files", async () => {
    const { body } = await call("GET", `${base}/api/pilot/g7/draw-1/held_out?annotator=draft`);
    const anna = (body.messages as GoldMessage[]).map((m) => ({ ...m, annotator: "anna" }));
    expect((await call("PUT", `${base}/api/pilot/g7/draw-1/held_out/anna`, { messages: anna })).status).toBe(200);
    const score = await call("GET", `${base}/api/pilot/g7/draw-1/held_out/score?annotator=anna`);
    expect(score.status).toBe(200);
    expect(score.body.annotated).toBe(30);
    expect(score.body.base_claim.f1).toBe(1);
    expect(score.body.thresholds.base_claim_f1).toBe(0.95);
    expect((await call("GET", `${base}/api/pilot/g7/draw-1/held_out/score?annotator=nobody`)).status).toBe(404);

    const boris = anna.map((m) => ({ ...m, annotator: "boris" }));
    boris[0] = { ...boris[0]!, claims: boris[0]!.claims.filter((c) => c.type !== "base") };
    expect((await call("PUT", `${base}/api/pilot/g7/draw-1/held_out/boris`, { messages: boris })).status).toBe(200);
    const agree = await call("GET", `${base}/api/pilot/g7/draw-1/held_out/agreement?a=anna&b=boris`);
    expect(agree.status).toBe(200);
    expect(agree.body.messages).toBe(30);
    expect(agree.body.disagreements).toEqual(anna[0]!.claims.some((c) => c.type === "base") ? [anna[0]!.id] : []);
    expect((await call("GET", `${base}/api/pilot/g7/draw-1/held_out/agreement?a=anna`)).status).toBe(400);
  });

  it("answers 404 on every workbench route when the workbench is off", async () => {
    for (const [method, p] of [
      ["GET", "/api/pilot/g7"],
      ["GET", "/api/pilot/g7/draw-1/tuning"],
      ["PUT", "/api/pilot/g7/draw-1/tuning/anna"],
      ["GET", "/api/pilot/g7/draw-1/tuning/score"],
      ["GET", "/api/pilot/g7/draw-1/context/DEV-01-COMPLETE%231"],
    ] as const) {
      const r = await call(method, `${plainBase}${p}`, method === "PUT" ? { messages: [] } : undefined);
      expect(r.status, `${method} ${p}`).toBe(404);
      expect(r.body.error).toMatch(/workbench/);
    }
  });
});
