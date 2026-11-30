import { createHash, timingSafeEqual } from "node:crypto";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { ExposureDetectionError } from "../analysis/exposure.js";
import { ExposureConflictError, ExposureService } from "../analysis/exposureService.js";
import { exposureFactsCsv, exposureRunsCsv } from "../analysis/exposureReport.js";
import { BatchValidationError, type BatchService } from "../batch/service.js";
import { SpecLibrary } from "../batch/specLibrary.js";
import { CONSENSUS_RULES } from "../consensus/index.js";
import { getTestbedVersion } from "../config/version.js";
import type { EvaluatorRegistry } from "../evaluation/registry.js";
import { ConfigValidationError, configHash, HUMAN_INTERACTION_PROFILES, parseExperimentConfig, RunOverridesSchema, taskDefinitionHash, type RunOverrides } from "../experiment/config.js";
import { COMMON_LANGUAGES } from "../experiment/languages.js";
import { PROTOCOL_FINGERPRINT } from "../experiment/protocolFingerprint.js";
import { AUTHORED_PROTOCOL_LANGUAGES } from "../experiment/protocolStrings.js";
import { toJsonSchema } from "../experiment/jsonSchema.js";
import { OUTCOMES } from "../experiment/outcome.js";
import { checkRunnable, ConfigNotRunnableError, InvalidCommandError, withEffectiveEvaluatorParams, type OperatorCommand } from "../experiment/runner.js";
import type { ExperimentService } from "../experiment/service.js";
import { InteractionError, type HumanInteractionService } from "../interaction/service.js";
import type { ExternalRoomService } from "../rooms/service.js";
import type { OpenRouterModelCatalog } from "../llm/openRouterModels.js";
import { isSelfHostedProvider, type ProviderRegistry } from "../llm/registry.js";
import type { Db } from "../persistence/db.js";
import { EventRepository } from "../persistence/eventRepository.js";
import { ExperimentRepository, type ExperimentRecord } from "../persistence/experimentRepository.js";
import { ExposureRepository } from "../persistence/exposureRepository.js";
import { ReadOnlyScenarioError, ScenarioRepository, type ScenarioRecord } from "../persistence/scenarioRepository.js";
import { BUILTIN_SCENARIOS, DEMO, demoFacts, loadPilotDemoDataset, PILOT_DEMO_METHODS, PilotAnnotationBodySchema, PilotAnnotationError, PilotAnnotationStore, pilotDemoBatchSummary, pilotDemoInstances, pilotDemoInstanceView, type PilotG7Half, PilotLiveDemoService, pilotLiveEstimateUsd, type PilotLiveModels } from "../scenarios/index.js";
import { SCHEDULER_TYPES } from "../scheduling/index.js";
import { decodeRouteParam, HttpError, readJsonBody, requestUrl, requireJsonContentType, sendJson, serveStatic } from "./http.js";

const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "gui", "public");

export interface AppDeps {
  db: Db;
  providers: ProviderRegistry;
  evaluators: EvaluatorRegistry;
  service: ExperimentService;
  batches: BatchService;
  interaction: HumanInteractionService;
  /** External room bindings; optional so the operator app can run without them (tests). */
  rooms?: ExternalRoomService;
  /** Host names served besides loopback (GUI_ALLOWED_HOSTS) — e.g. the machine's name when bound to 0.0.0.0. */
  allowedHosts?: string[];
  /** OpenRouter model list for the editor; omitted = not offered. */
  openRouterModels?: OpenRouterModelCatalog;
  /** OPERATOR_TOKEN: when set, every operator request needs it (HTTP Basic password, or Bearer). */
  operatorToken?: string;
  /** The External Room API mounted under /api/external/* on this listener (EXTERNAL_API_LISTENER=main). */
  externalApi?: http.RequestListener;
  /** Batch specs offered in the batch form (default: specs/, examples/ and experiments/pilot-settlement/ under the working directory). */
  specLibrary?: SpecLibrary;
  /** Exposure labeling jobs, summaries and manual labeling (created from db/providers/evaluators when omitted). */
  exposure?: ExposureService;
  /** The research demo's replay dataset directory (default: experiments/pilot-settlement/demo). */
  pilotDemoDir?: string;
  /** The research demo's live run: the agents' and the extraction model (default: the demo's OpenRouter models when OpenRouter is configured; null = no live run offered). */
  pilotDemoLive?: PilotLiveModels | null;
  /** The live-run sessions (created from db/service/providers when omitted). */
  pilotLive?: PilotLiveDemoService;
  /**
   * The internal workbench (TESTBED_WORKBENCH=1): the G7 annotation page over the draws under
   * `<pilotLogsDir>/g7/`. Omitted = the workbench routes answer 404 and the sidebar does not show them.
   */
  workbench?: { pilotLogsDir: string };
}

interface RouteContext {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  params: string[];
  url: URL;
  deps: AppDeps;
  scenarios: ScenarioRepository;
  experiments: ExperimentRepository;
  events: EventRepository;
}

interface Route {
  method: "GET" | "POST" | "PUT" | "DELETE";
  pattern: RegExp;
  handle(ctx: RouteContext): Promise<void> | void;
}

const ID = "([^/]+)";

const ConfigBody = z.object({ config: z.unknown() });
const CreateScenarioBody = z.union([z.object({ builtin: z.string() }), ConfigBody]);
const StartExperimentBody = z.object({ config: z.unknown(), scenarioId: z.string().optional(), overrides: RunOverridesSchema.optional() });
const RunScenarioBody = z.object({ overrides: RunOverridesSchema.optional() });
const BatchBody = z.object({ spec: z.unknown() });
const LabelBody = z.object({ batchId: z.string().optional(), experimentId: z.string().optional(), model: z.unknown(), force: z.boolean().optional(), whileBusy: z.boolean().optional() });
const SampleBody = z.object({ n: z.number().int().min(1).max(1000), seed: z.number().int().min(0), name: z.string().max(200).optional() });
const AnnotationBody = z.object({
  annotator: z.string().trim().min(1).max(100),
  experimentId: z.string().min(1),
  messageId: z.string().min(1),
  labels: z.record(z.string()),
});
/** A person's text message in the room — chat only; it can never carry an operator command. */
const HumanMessageBody = z.object({
  senderId: z.string().trim().min(1).max(100),
  displayName: z.string().trim().min(1).max(60),
  text: z.string().trim().min(1).max(2000),
  replyTo: z.string().max(200).nullable().optional(),
  mentions: z.array(z.string().max(100)).max(10).optional(),
});
const DebriefBody = z.object({ action: z.enum(["open", "close"]) });
const ControlBody = z.discriminatedUnion("type", [
  z.object({ type: z.literal("pause") }),
  z.object({ type: z.literal("resume") }),
  z.object({ type: z.literal("step") }),
  z.object({ type: z.literal("select_next"), agentId: z.string() }),
  z.object({ type: z.literal("force_decision") }),
  z.object({ type: z.literal("stop") }),
]);

async function body<T>(req: http.IncomingMessage, schema: z.ZodType<T>): Promise<T> {
  const parsed = schema.safeParse(await readJsonBody(req));
  if (!parsed.success) throw new HttpError(400, `Invalid request body: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  return parsed.data;
}

function scenarioSummary(s: ScenarioRecord, evaluators: EvaluatorRegistry) {
  const evaluator = evaluators.list().find((e) => e.id === s.config.evaluator?.id);
  // Both hashes as a run started now (without overrides) records them: evaluator defaults applied, current version.
  const params = evaluator?.paramsSchema.safeParse(s.config.evaluator?.params);
  const effective = params?.success ? withEffectiveEvaluatorParams(s.config, params.data) : s.config;
  const builtin = s.builtin ? BUILTIN_SCENARIOS.find((b) => b.id === s.builtin!.id) : undefined;
  return {
    id: s.id,
    name: s.name,
    version: s.version,
    builtin: s.builtin,
    readOnly: Boolean(s.builtin),
    summary: builtin?.summary ?? s.config.description ?? "",
    configHash: configHash(effective),
    taskDefinitionHash: taskDefinitionHash(effective, evaluator?.version ?? null),
    agents: s.config.agents?.length ?? 0,
    agentNames: (s.config.agents ?? []).map((a) => a.name),
    scheduler: s.config.scheduler?.type,
    consensus: s.config.consensus?.rule,
    language: s.config.conversation?.language ?? "en",
    presentationLanguages: Object.keys(s.config.presentation?.strings ?? {}),
    narrated: Boolean(s.config.presentation?.narrator),
    paced: Boolean(s.config.presentation?.pacing && (s.config.presentation.pacing.minVisibleIntervalMs > 0 || s.config.presentation.pacing.perCharMs > 0)),
    updatedAt: s.updatedAt,
  };
}

function experimentSummary(e: ExperimentRecord, running: boolean) {
  const summary = (e.summary ?? {}) as Record<string, any>;
  return {
    id: e.id,
    name: e.config.name,
    scenarioId: e.scenarioId,
    scenarioVersion: e.scenarioVersion,
    batchId: e.batchId,
    conditionKey: e.conditionKey,
    phase: e.phase,
    status: e.status,
    outcome: e.outcome,
    intervened: e.intervened,
    running,
    createdAt: e.createdAt,
    finishedAt: e.finishedAt,
    turns: summary.turns?.total ?? null,
    tokens: summary.tokens?.total ?? null,
    costUsd: summary.costUsd?.total ?? null,
    durationMs: summary.durationMs?.active ?? null,
  };
}

/** Whether the demo runs on real models: OpenRouter is configured. */
const annotationStores = new WeakMap<AppDeps, PilotAnnotationStore>();
/** The workbench's annotation store, or 404 when the workbench is off. */
function annotationStore(deps: AppDeps): PilotAnnotationStore {
  if (!deps.workbench) throw new HttpError(404, "the internal workbench is not enabled on this server (TESTBED_WORKBENCH=1)");
  let store = annotationStores.get(deps);
  if (!store) {
    store = new PilotAnnotationStore(deps.workbench.pilotLogsDir);
    annotationStores.set(deps, store);
  }
  return store;
}
function demoLive(deps: AppDeps): boolean {
  return deps.providers.status().some((p) => p.id === "openrouter" && p.configured);
}

/** The research demo's live models: given, or the demo's OpenRouter models when OpenRouter is configured. */
function pilotLiveModels(deps: AppDeps): PilotLiveModels | null {
  if (deps.pilotDemoLive !== undefined) return deps.pilotDemoLive;
  if (!demoLive(deps)) return null;
  return { agents: { ...DEMO.liveModels.agents, structuredOutput: "prompt" }, extraction: { ...DEMO.liveModels.agents, structuredOutput: "native" } };
}
const LiveBody = z.object({ instance: z.string().min(1) });

/** The live run's availability, models, price estimate and every session (without the views). */
function liveStatus(deps: AppDeps) {
  const models = pilotLiveModels(deps);
  const sessions = deps.pilotLive!.list().map(({ view: _view, ...s }) => s);
  return models
    ? { available: true, agents: models.agents.model, extraction: models.extraction.model, estimateUsd: pilotLiveEstimateUsd(models), sessions }
    : { available: false, agents: null, extraction: null, estimateUsd: null, sessions };
}

/** Starting a run and validating a config report the same problems in the same shape. */
function startExperiment(ctx: RouteContext, config: unknown, scenario?: ScenarioRecord, overrides?: RunOverrides) {
  const { runner } = ctx.deps.service.start({
    config,
    scenarioId: scenario?.id ?? null,
    scenarioVersion: scenario?.version ?? null,
    overrides,
  });
  sendJson(ctx.res, 201, { id: runner.id, state: runner.state() });
}

const ROUTES: Route[] = [
  {
    method: "GET",
    pattern: /^\/api\/meta$/,
    handle: ({ res, deps }) =>
      sendJson(res, 200, {
        testbedVersion: getTestbedVersion(),
        protocolFingerprint: PROTOCOL_FINGERPRINT,
        providers: deps.providers.status(),
        stubModels: deps.providers.stub.models(),
        evaluators: deps.evaluators.list().map((e) => ({
          id: e.id,
          version: e.version,
          description: e.description,
          proposalSchema: toJsonSchema(e.proposalSchema, "proposal"),
        })),
        schedulers: SCHEDULER_TYPES,
        consensusRules: Object.keys(CONSENSUS_RULES),
        outcomes: OUTCOMES,
        builtinScenarios: BUILTIN_SCENARIOS.map((s) => ({ id: s.id, name: s.name, version: s.version, summary: s.summary })),
        languages: { suggested: COMMON_LANGUAGES, authoredProtocol: AUTHORED_PROTOCOL_LANGUAGES },
        humanInteraction: { profiles: HUMAN_INTERACTION_PROFILES },
        runningExperiments: deps.service.runningIds(),
        workbench: Boolean(deps.workbench),
      }),
  },

  {
    method: "GET",
    pattern: /^\/api\/providers\/openrouter\/models$/,
    handle: async ({ res, deps }) => {
      if (!deps.openRouterModels) throw new HttpError(404, "OpenRouter model list is not available");
      try {
        sendJson(res, 200, await deps.openRouterModels.get());
      } catch (err) {
        throw new HttpError(502, `Could not load the OpenRouter model list: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  },
  {
    // The models a self-hosted OpenAI-compatible endpoint serves (its GET /models), for the editor.
    method: "GET",
    pattern: new RegExp(`^/api/providers/openai-compatible/${ID}/models$`),
    handle: async ({ res, params, deps }) => {
      const name = decodeRouteParam(params[0]!);
      const id = `openai-compatible:${name}` as const;
      const provider = deps.providers.has(id) ? deps.providers.get(id) : null;
      if (!isSelfHostedProvider(provider)) throw new HttpError(404, `Self-hosted endpoint "${name}" is not configured`);
      try {
        sendJson(res, 200, { models: await provider.listModels() });
      } catch (err) {
        throw new HttpError(502, err instanceof Error ? err.message : String(err));
      }
    },
  },

  // ------------------------------------------------------------ scenarios
  {
    method: "GET",
    pattern: /^\/api\/scenarios$/,
    handle: ({ res, scenarios, deps }) => sendJson(res, 200, { scenarios: scenarios.list().map((s) => scenarioSummary(s, deps.evaluators)) }),
  },
  {
    method: "POST",
    pattern: /^\/api\/scenarios$/,
    handle: async ({ req, res, scenarios }) => {
      const input = await body(req, CreateScenarioBody);
      let config: unknown;
      if ("builtin" in input) {
        const builtin = BUILTIN_SCENARIOS.find((s) => s.id === input.builtin);
        if (!builtin) throw new HttpError(404, `Unknown builtin scenario "${input.builtin}"`);
        config = builtin.config();
      } else {
        config = input.config;
      }
      sendJson(res, 201, { scenario: scenarios.create(config) });
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/scenarios\/validate$/,
    handle: async ({ req, res, deps }) => {
      const { config } = await body(req, ConfigBody);
      try {
        const resolved = parseExperimentConfig(config);
        checkRunnable(deps, resolved);
        sendJson(res, 200, { ok: true, config: resolved, problems: [] });
      } catch (err) {
        if (err instanceof ConfigValidationError) {
          return sendJson(res, 200, { ok: false, problems: err.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`) });
        }
        if (err instanceof ConfigNotRunnableError) return sendJson(res, 200, { ok: false, problems: err.problems });
        throw err;
      }
    },
  },
  {
    method: "GET",
    pattern: new RegExp(`^/api/scenarios/${ID}$`),
    handle: ({ res, params, scenarios }) => sendJson(res, 200, { scenario: scenarios.getOrThrow(decodeRouteParam(params[0]!)) }),
  },
  {
    method: "PUT",
    pattern: new RegExp(`^/api/scenarios/${ID}$`),
    handle: async ({ req, res, params, scenarios }) => {
      const { config } = await body(req, ConfigBody);
      sendJson(res, 200, { scenario: scenarios.update(decodeRouteParam(params[0]!), config) });
    },
  },
  {
    method: "DELETE",
    pattern: new RegExp(`^/api/scenarios/${ID}$`),
    handle: ({ res, params, scenarios }) => {
      scenarios.delete(decodeRouteParam(params[0]!));
      sendJson(res, 200, { ok: true });
    },
  },
  {
    method: "POST",
    pattern: new RegExp(`^/api/scenarios/${ID}/duplicate$`),
    handle: ({ res, params, scenarios }) => sendJson(res, 201, { scenario: scenarios.duplicate(decodeRouteParam(params[0]!)) }),
  },
  {
    method: "POST",
    pattern: new RegExp(`^/api/scenarios/${ID}/run$`),
    handle: async (ctx) => {
      const scenario = ctx.scenarios.getOrThrow(decodeRouteParam(ctx.params[0]!));
      const { overrides } = await body(ctx.req, RunScenarioBody);
      startExperiment(ctx, scenario.config, scenario, overrides);
    },
  },

  // ------------------------------------------------------------ demo page
  {
    method: "GET",
    pattern: /^\/api\/demo$/,
    handle: ({ res, deps, scenarios }) => {
      const scenario = scenarios.getBuiltin(DEMO.scenario);
      const live = demoLive(deps);
      sendJson(res, 200, { content: DEMO.content, live, scenarioId: scenario?.id ?? null, facts: scenario ? demoFacts(scenario.config, live) : [] });
    },
  },
  {
    // One button: real models when OpenRouter is configured, the scenario's scripted stub agents otherwise.
    method: "POST",
    pattern: /^\/api\/demo\/run$/,
    handle: (ctx) => {
      const scenario = ctx.scenarios.getBuiltin(DEMO.scenario);
      if (!scenario) throw new HttpError(404, `Demo scenario "${DEMO.scenario}" is not in the library`);
      const overrides: RunOverrides = { language: DEMO.language, ...(demoLive(ctx.deps) ? { models: DEMO.liveModels } : {}) };
      startExperiment(ctx, scenario.config, scenario, overrides);
    },
  },

  // ------------------------------------------------------------ internal workbench: G7 annotation (docs/web-ui.md, RUNBOOK §9)
  {
    method: "GET",
    pattern: /^\/api\/pilot\/g7$/,
    handle: ({ res, deps }) => sendJson(res, 200, { draws: annotationStore(deps).listDraws() }),
  },
  {
    method: "GET",
    pattern: new RegExp(`^\\/api\\/pilot\\/g7\\/${ID}\\/(tuning|held_out)$`),
    handle: ({ res, deps, params, url }) => {
      const annotator = url.searchParams.get("annotator") ?? "draft";
      const r = annotationStore(deps).read(decodeRouteParam(params[0]!), params[1] as PilotG7Half, annotator);
      sendJson(res, 200, { draw: decodeRouteParam(params[0]!), half: params[1], annotator, ...r });
    },
  },
  {
    method: "PUT",
    pattern: new RegExp(`^\\/api\\/pilot\\/g7\\/${ID}\\/(tuning|held_out)\\/${ID}$`),
    handle: async ({ req, res, deps, params }) => {
      const store = annotationStore(deps);
      const { messages } = await body(req, PilotAnnotationBodySchema);
      sendJson(res, 200, store.write(decodeRouteParam(params[0]!), params[1] as PilotG7Half, decodeRouteParam(params[2]!), messages));
    },
  },
  {
    method: "GET",
    pattern: new RegExp(`^\\/api\\/pilot\\/g7\\/${ID}\\/(tuning|held_out)\\/score$`),
    handle: ({ res, deps, params, url }) => sendJson(res, 200, annotationStore(deps).score(decodeRouteParam(params[0]!), params[1] as PilotG7Half, url.searchParams.get("annotator") ?? "draft")),
  },
  {
    method: "GET",
    pattern: new RegExp(`^\\/api\\/pilot\\/g7\\/${ID}\\/(tuning|held_out)\\/agreement$`),
    handle: ({ res, deps, params, url }) => {
      const a = url.searchParams.get("a");
      const b = url.searchParams.get("b");
      if (!a || !b) throw new HttpError(400, "agreement needs ?a=<annotator>&b=<annotator>");
      sendJson(res, 200, annotationStore(deps).agreement(decodeRouteParam(params[0]!), params[1] as PilotG7Half, a, b));
    },
  },
  {
    method: "GET",
    pattern: new RegExp(`^\\/api\\/pilot\\/g7\\/${ID}\\/context\\/${ID}$`),
    handle: ({ res, deps, params }) => sendJson(res, 200, annotationStore(deps).context(decodeRouteParam(params[0]!), decodeRouteParam(params[1]!))),
  },

  // ------------------------------------------------------------ research demo (the pilot's dev runs as a replay; docs/scenarios/pilot-settlement.md)
  {
    method: "GET",
    pattern: /^\/api\/pilot-demo$/,
    handle: ({ res, deps }) => {
      const ds = loadPilotDemoDataset(deps.pilotDemoDir);
      const live = liveStatus(deps);
      if (!ds.instances.length) return sendJson(res, 200, { available: false, instances: [], batch: null, methods: PILOT_DEMO_METHODS, live });
      sendJson(res, 200, { available: true, instances: pilotDemoInstances(ds), batch: pilotDemoBatchSummary(ds), methods: PILOT_DEMO_METHODS, live });
    },
  },
  {
    method: "GET",
    pattern: /^\/api\/pilot-demo\/live$/,
    handle: ({ res, deps }) => sendJson(res, 200, liveStatus(deps)),
  },
  {
    method: "POST",
    pattern: new RegExp(`^/api/pilot-demo/live/${ID}/cancel$`),
    handle: ({ res, params, deps }) => {
      try {
        const { view: _view, ...session } = deps.pilotLive!.cancel(decodeRouteParam(params[0]!));
        sendJson(res, 200, session);
      } catch (err) {
        throw new HttpError(409, err instanceof Error ? err.message : String(err));
      }
    },
  },
  {
    // A live run of one instance (Complete, then Ring, then the detector) on the demo's models; exploratory, n = 1.
    method: "POST",
    pattern: /^\/api\/pilot-demo\/live$/,
    handle: async ({ req, res, deps }) => {
      const models = pilotLiveModels(deps);
      if (!models) throw new HttpError(409, "No live run here: OpenRouter is not configured");
      const { instance } = await body(req, LiveBody);
      if (!loadPilotDemoDataset(deps.pilotDemoDir).instances.includes(instance)) throw new HttpError(404, "Not a replay instance");
      try {
        const { view: _view, ...session } = deps.pilotLive!.start(instance, models);
        sendJson(res, 202, session);
      } catch (err) {
        throw new HttpError(409, err instanceof Error ? err.message : String(err));
      }
    },
  },
  {
    method: "GET",
    pattern: new RegExp(`^/api/pilot-demo/live/${ID}$`),
    handle: ({ res, params, deps }) => {
      const session = deps.pilotLive?.get(decodeRouteParam(params[0]!));
      if (!session) throw new HttpError(404, "No such live run");
      sendJson(res, 200, session);
    },
  },
  {
    method: "GET",
    pattern: new RegExp(`^/api/pilot-demo/instances/${ID}$`),
    handle: ({ res, params, deps }) => {
      const view = pilotDemoInstanceView(loadPilotDemoDataset(deps.pilotDemoDir), decodeRouteParam(params[0]!));
      if (!view) throw new HttpError(404, "No paired runs for that instance in the replay dataset");
      sendJson(res, 200, view);
    },
  },

  // ------------------------------------------------------------ experiments
  {
    method: "GET",
    pattern: /^\/api\/experiments$/,
    handle: ({ res, url, experiments, deps }) => {
      const list = experiments.list({
        scenarioId: url.searchParams.get("scenarioId") ?? undefined,
        batchId: url.searchParams.get("batchId") ?? undefined,
        taskDefinitionHash: url.searchParams.get("taskDefinitionHash") ?? undefined,
        excludeBatches: url.searchParams.get("batches") === "exclude",
        limit: Number(url.searchParams.get("limit")) || undefined,
      });
      sendJson(res, 200, { experiments: list.map((e) => experimentSummary(e, deps.service.isRunning(e.id))) });
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/experiments$/,
    handle: async (ctx) => {
      const input = await body(ctx.req, StartExperimentBody);
      const scenario = input.scenarioId ? ctx.scenarios.getOrThrow(input.scenarioId) : undefined;
      startExperiment(ctx, input.config, scenario, input.overrides);
    },
  },
  {
    method: "GET",
    pattern: new RegExp(`^/api/experiments/${ID}$`),
    handle: ({ res, params, experiments, deps }) => {
      const id = decodeRouteParam(params[0]!);
      sendJson(res, 200, {
        experiment: experiments.getOrThrow(id),
        running: deps.service.isRunning(id),
        live: deps.service.liveState(id),
        // Bound to an external room (until the binding is closed): people talk there; this UI only watches.
        externalRoom: deps.rooms?.openBindingFor(id) ?? null,
      });
    },
  },
  {
    method: "DELETE",
    pattern: new RegExp(`^/api/experiments/${ID}$`),
    handle: ({ res, params, experiments, deps }) => {
      const id = decodeRouteParam(params[0]!);
      experiments.getOrThrow(id);
      if (deps.service.isRunning(id)) throw new HttpError(409, "Stop the experiment before deleting it");
      deps.interaction.forget(id);
      deps.rooms?.forgetExperiment(id);
      experiments.delete(id);
      sendJson(res, 200, { ok: true });
    },
  },
  {
    method: "GET",
    pattern: new RegExp(`^/api/experiments/${ID}/events$`),
    handle: ({ res, params, url, experiments, events }) => {
      const id = decodeRouteParam(params[0]!);
      experiments.getOrThrow(id);
      const after = Number(url.searchParams.get("after")) || 0;
      sendJson(res, 200, { events: events.list(id, after) });
    },
  },
  {
    method: "POST",
    pattern: new RegExp(`^/api/experiments/${ID}/control$`),
    handle: async ({ req, res, params, experiments, deps }) => {
      const id = decodeRouteParam(params[0]!);
      experiments.getOrThrow(id);
      const command = (await body(req, ControlBody)) as OperatorCommand;
      sendJson(res, 200, { live: deps.service.control(id, command) });
    },
  },
  // ------------------------------------------------------------ human interaction (outside the experiment)
  {
    method: "GET",
    pattern: new RegExp(`^/api/experiments/${ID}/interaction$`),
    handle: ({ res, params, url, deps }) => {
      const after = Number(url.searchParams.get("after")) || 0;
      sendJson(res, 200, deps.interaction.view(decodeRouteParam(params[0]!), after));
    },
  },
  {
    method: "POST",
    pattern: new RegExp(`^/api/experiments/${ID}/room/messages$`),
    handle: async ({ req, res, params, deps }) => {
      const input = await body(req, HumanMessageBody);
      const experimentId = decodeRouteParam(params[0]!);
      // One human surface per room: a question asked here would be answered in the external room, where nobody saw it.
      if (deps.rooms?.openBindingFor(experimentId)) {
        throw new HttpError(409, "This experiment is connected to an external room — people talk there; this view is read-only until the binding is closed", "EXTERNAL_ROOM_ACTIVE");
      }
      const result = await deps.interaction.receive(experimentId, {
        ...input,
        replyTo: input.replyTo ?? null,
        mentions: input.mentions ?? [],
      });
      sendJson(res, 201, result);
    },
  },
  {
    method: "POST",
    pattern: new RegExp(`^/api/experiments/${ID}/debrief$`),
    handle: async ({ req, res, params, deps }) => {
      const id = decodeRouteParam(params[0]!);
      const { action } = await body(req, DebriefBody);
      const session = action === "open" ? await deps.interaction.openDebrief(id, "operator") : deps.interaction.closeDebrief(id);
      sendJson(res, 200, { session });
    },
  },
  {
    method: "POST",
    pattern: new RegExp(`^/api/experiments/${ID}/rerun$`),
    handle: (ctx) => {
      const source = ctx.experiments.getOrThrow(decodeRouteParam(ctx.params[0]!));
      const { runner } = ctx.deps.service.start({
        config: source.config,
        scenarioId: source.scenarioId,
        scenarioVersion: source.scenarioVersion,
      });
      sendJson(ctx.res, 201, { id: runner.id, state: runner.state() });
    },
  },
  {
    method: "GET",
    pattern: new RegExp(`^/api/experiments/${ID}/export$`),
    handle: ({ res, params, experiments, events }) => {
      const id = decodeRouteParam(params[0]!);
      const experiment = experiments.getOrThrow(id);
      res.setHeader("Content-Disposition", `attachment; filename="experiment-${id}.json"`);
      sendJson(res, 200, { exportedAt: new Date().toISOString(), experiment, events: events.list(id) });
    },
  },

  // ------------------------------------------------------------ exposure (docs/exposure.md)
  {
    method: "GET",
    pattern: /^\/api\/exposure$/,
    handle: ({ res, deps }) => sendJson(res, 200, { job: deps.exposure!.status(), busy: { runningExperiments: deps.exposure!.runningExperiments() } }),
  },
  {
    method: "POST",
    pattern: /^\/api\/exposure\/label$/,
    handle: async ({ req, res, deps }) => {
      const input = await body(req, LabelBody);
      const scope = input.experimentId ? { experimentId: input.experimentId } : input.batchId ? { batchId: input.batchId } : {};
      sendJson(res, 202, { job: deps.exposure!.start(scope, input.model, input.force ?? false, input.whileBusy ?? false) });
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/exposure\/cancel$/,
    handle: ({ res, deps }) => sendJson(res, 200, { cancelled: deps.exposure!.cancel() }),
  },
  {
    method: "GET",
    pattern: new RegExp(`^/api/experiments/${ID}/exposure$`),
    handle: ({ res, params, deps, experiments }) => {
      const id = decodeRouteParam(params[0]!);
      experiments.getOrThrow(id);
      sendJson(res, 200, deps.exposure!.runExposure(id));
    },
  },
  {
    method: "GET",
    pattern: new RegExp(`^/api/batches/${ID}/exposure$`),
    handle: ({ res, params, deps }) => {
      const id = decodeRouteParam(params[0]!);
      deps.batches.view(id); // 404 for an unknown batch
      sendJson(res, 200, { ...deps.exposure!.batchExposure(id), samples: deps.exposure!.samples(id) });
    },
  },
  {
    method: "GET",
    pattern: new RegExp(`^/api/batches/${ID}/exposure/export$`),
    handle: ({ res, params, url, deps, experiments }) => {
      const id = decodeRouteParam(params[0]!);
      deps.batches.view(id);
      const exposures = new ExposureRepository(deps.db);
      const entries = experiments.list({ batchId: id, limit: 100000 }).map((run) => ({ run, detection: exposures.latest(run.id) }));
      const kind = url.searchParams.get("kind") === "facts" ? "facts" : "runs";
      res.writeHead(200, { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="exposure-${kind}-${id}.csv"` });
      res.end(kind === "facts" ? exposureFactsCsv(entries) : exposureRunsCsv(entries));
    },
  },
  {
    method: "POST",
    pattern: new RegExp(`^/api/batches/${ID}/exposure/samples$`),
    handle: async ({ req, res, params, deps }) => {
      const id = decodeRouteParam(params[0]!);
      deps.batches.view(id);
      const input = await body(req, SampleBody);
      sendJson(res, 201, { sample: deps.exposure!.createSample(id, input.n, input.seed, input.name) });
    },
  },
  {
    method: "GET",
    pattern: new RegExp(`^/api/exposure/samples/${ID}$`),
    handle: ({ res, params, url, deps }) =>
      sendJson(res, 200, deps.exposure!.sampleForAnnotator(decodeRouteParam(params[0]!), (url.searchParams.get("annotator") ?? "").trim())),
  },
  {
    method: "PUT",
    pattern: new RegExp(`^/api/exposure/samples/${ID}/annotations$`),
    handle: async ({ req, res, params, deps }) => {
      deps.exposure!.saveAnnotation(decodeRouteParam(params[0]!), await body(req, AnnotationBody));
      sendJson(res, 200, { ok: true });
    },
  },
  {
    method: "GET",
    pattern: new RegExp(`^/api/exposure/samples/${ID}/agreement$`),
    handle: ({ res, params, deps }) => sendJson(res, 200, deps.exposure!.agreement(decodeRouteParam(params[0]!))),
  },
  {
    method: "GET",
    pattern: new RegExp(`^/api/exposure/samples/${ID}/annotations\\.csv$`),
    handle: ({ res, params, deps }) => {
      const id = decodeRouteParam(params[0]!);
      res.writeHead(200, { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="annotations-${id}.csv"` });
      res.end(deps.exposure!.annotationsCsv(id));
    },
  },

  // ------------------------------------------------------------ batches
  {
    method: "GET",
    pattern: /^\/api\/batch-specs$/,
    handle: ({ res, url, deps }) => {
      const library = deps.specLibrary ?? new SpecLibrary();
      const id = url.searchParams.get("id");
      if (id === null) return sendJson(res, 200, { specs: library.list() });
      const spec = library.read(id);
      if (spec === null) throw new HttpError(404, `No loadable batch spec "${id}"`);
      sendJson(res, 200, { id, spec });
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/batches\/preview$/,
    handle: async ({ req, res, deps }) => {
      const { spec } = await body(req, BatchBody);
      try {
        const resolved = deps.batches.resolve(spec);
        sendJson(res, 200, { ok: true, conditions: resolved.conditions, totalRuns: resolved.totalRuns, spec: resolved.spec, problems: [] });
      } catch (err) {
        if (err instanceof BatchValidationError) return sendJson(res, 200, { ok: false, problems: err.problems });
        throw err;
      }
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/batches$/,
    handle: async ({ req, res, deps }) => {
      const { spec } = await body(req, BatchBody);
      sendJson(res, 201, { batch: deps.batches.start(spec) });
    },
  },
  {
    method: "GET",
    pattern: /^\/api\/batches$/,
    handle: ({ res, deps }) =>
      sendJson(res, 200, {
        batches: deps.batches.list().map(({ batch, progress }) => ({
          id: batch.id,
          name: batch.name,
          status: batch.status,
          createdAt: batch.createdAt,
          finishedAt: batch.finishedAt,
          conditions: batch.resolved.conditions.length,
          repetitions: batch.resolved.spec.repetitions,
          progress,
        })),
      }),
  },
  {
    method: "GET",
    pattern: new RegExp(`^/api/batches/${ID}$`),
    handle: ({ res, params, deps }) => sendJson(res, 200, deps.batches.view(decodeRouteParam(params[0]!))),
  },
  {
    method: "POST",
    pattern: new RegExp(`^/api/batches/${ID}/cancel$`),
    handle: ({ res, params, deps }) => {
      const id = decodeRouteParam(params[0]!);
      const { batch } = deps.batches.view(id); // 404 for an unknown batch
      if (!deps.batches.isRunning(id)) {
        // Marked running in the database, but its owner is gone: record it as interrupted.
        if (deps.batches.closeOrphan(id)) return sendJson(res, 200, { ok: true, interrupted: true });
        if (batch.status === "running") throw new HttpError(409, "Batch is running in another process (e.g. a CLI batch) — stop it there");
        throw new HttpError(409, "Batch is not running");
      }
      deps.batches.cancel(id);
      sendJson(res, 200, { ok: true });
    },
  },
  {
    method: "GET",
    pattern: new RegExp(`^/api/batches/${ID}/export$`),
    handle: ({ res, params, url, deps }) => {
      const id = decodeRouteParam(params[0]!);
      const view = deps.batches.view(id);
      if (url.searchParams.get("format") === "csv") {
        res.writeHead(200, { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="batch-${id}.csv"` });
        res.end(deps.batches.csv(id));
        return;
      }
      res.setHeader("Content-Disposition", `attachment; filename="batch-${id}.json"`);
      sendJson(res, 200, {
        exportedAt: new Date().toISOString(),
        ...view,
        runs: deps.batches.runs(id).map((r) => ({
          id: r.id,
          conditionKey: r.conditionKey,
          repetition: r.repetition,
          outcome: r.outcome,
          status: r.status,
          intervened: r.intervened,
          configHash: r.configHash,
          summary: r.summary,
        })),
      });
    },
  },
];

function errorStatusAndMessage(err: unknown): { status: number; body: Record<string, unknown> } {
  if (err instanceof HttpError) return { status: err.status, body: { error: err.message, ...(err.code ? { code: err.code } : {}) } };
  if (err instanceof PilotAnnotationError) return { status: err.status, body: { error: err.message } };
  if (err instanceof InteractionError) return { status: err.status, body: { error: err.message } };
  if (err instanceof ConfigValidationError) {
    return { status: 400, body: { error: err.message, problems: err.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`) } };
  }
  if (err instanceof ConfigNotRunnableError) return { status: 400, body: { error: err.message, problems: err.problems } };
  if (err instanceof BatchValidationError) return { status: 400, body: { error: err.message, problems: err.problems } };
  if (err instanceof InvalidCommandError || err instanceof ReadOnlyScenarioError) return { status: 409, body: { error: err.message } };
  if (err instanceof ExposureConflictError || err instanceof ExposureDetectionError) return { status: 409, body: { error: err.message } };
  if (err instanceof z.ZodError) return { status: 400, body: { error: err.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ") } };
  if (err instanceof Error && /^(Scenario|Experiment|Batch) not found:/.test(err.message)) return { status: 404, body: { error: err.message } };
  return { status: 500, body: { error: err instanceof Error ? err.message : String(err) } };
}

/**
 * DNS-rebinding guard for this unauthenticated API: a page on another domain
 * that rebinds its name to 127.0.0.1 is same-origin to the browser, but its
 * requests still carry that domain in Host. Only loopback names (any port)
 * and explicitly configured names are served.
 */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** HTTP Basic with the token as the password (any user name), or a Bearer token. Constant-time. */
export function operatorAuthorized(header: string | undefined, token: string): boolean {
  if (!header) return false;
  const basic = /^Basic\s+(\S+)$/i.exec(header);
  const bearer = /^Bearer\s+(.+)$/i.exec(header);
  let presented: string | null = null;
  if (basic) {
    const decoded = Buffer.from(basic[1]!, "base64").toString("utf8");
    const colon = decoded.indexOf(":");
    presented = colon >= 0 ? decoded.slice(colon + 1) : null;
  } else if (bearer) {
    presented = bearer[1]!.trim();
  }
  if (presented === null) return false;
  const digest = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(digest(presented), digest(token));
}

export function hostAllowed(hostHeader: string | undefined, extraHosts: readonly string[] = []): boolean {
  if (!hostHeader) return false;
  const host = hostHeader.trim().toLowerCase().replace(/:\d+$/, "");
  return LOOPBACK_HOSTS.has(host) || extraHosts.some((h) => h.toLowerCase() === host);
}

export function createApp(appDeps: AppDeps): http.Server {
  const withExposure: AppDeps = appDeps.exposure ? appDeps : { ...appDeps, exposure: new ExposureService(appDeps) };
  const deps: AppDeps = withExposure.pilotLive ? withExposure : { ...withExposure, pilotLive: new PilotLiveDemoService({ db: appDeps.db, service: appDeps.service, providers: appDeps.providers }) };
  // A live session a previous process left running is closed as interrupted (its experiments are recovered by the experiment service).
  const interrupted = deps.pilotLive!.recoverInterrupted();
  if (interrupted.length) console.error(`Research demo: ${interrupted.length} live run(s) interrupted by a restart: ${interrupted.join(", ")}`);
  const repos = {
    scenarios: new ScenarioRepository(deps.db),
    experiments: new ExperimentRepository(deps.db),
    events: new EventRepository(deps.db),
  };

  return http.createServer((req, res) => {
    void (async () => {
      try {
        const url = requestUrl(req);
        // Liveness for a platform's health check: no host check, no auth, no data.
        if (url.pathname === "/healthz" && (req.method === "GET" || req.method === "HEAD")) return sendJson(res, 200, { ok: true });
        // The External Room API uses its own bearer token.
        if (deps.externalApi && url.pathname.startsWith("/api/external/")) return deps.externalApi(req, res);
        if (deps.operatorToken && !operatorAuthorized(req.headers.authorization, deps.operatorToken)) {
          res.setHeader("WWW-Authenticate", 'Basic realm="Agent Testbed", charset="UTF-8"');
          return sendJson(res, 401, { error: "Authentication required (OPERATOR_TOKEN)" });
        }
        if (!hostAllowed(req.headers.host, deps.allowedHosts)) {
          return sendJson(res, 421, { error: `Host "${req.headers.host ?? ""}" is not served. Add it to GUI_ALLOWED_HOSTS if you reach the testbed under that name.` });
        }
        if (req.method === "POST" || req.method === "PUT") requireJsonContentType(req);

        for (const route of ROUTES) {
          if (route.method !== req.method) continue;
          const match = route.pattern.exec(url.pathname);
          if (match) return await route.handle({ req, res, params: match.slice(1), url, deps, ...repos });
        }

        if (url.pathname.startsWith("/api/")) return sendJson(res, 404, { error: "Not found" });
        if (req.method === "GET") return serveStatic(res, PUBLIC_DIR, url.pathname);
        sendJson(res, 405, { error: "Method not allowed" });
      } catch (err) {
        const { status, body: errorBody } = errorStatusAndMessage(err);
        if (status >= 500) console.error(err);
        if (!res.headersSent) sendJson(res, status, errorBody);
      }
    })();
  });
}
