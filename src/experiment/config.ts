import { createHash } from "node:crypto";
import { z } from "zod";
import { THINK_LEVELS, type ThinkSetting } from "../llm/provider.js";

/**
 * The serializable experiment configuration — everything a run needs,
 * editable from the UI's raw-JSON view, and snapshotted verbatim on every
 * run. Credentials never appear here: a model reference names a provider id,
 * and the provider's key lives only in .env (see llm/registry.ts).
 */

const idPattern = /^[a-z0-9][a-z0-9_-]*$/;

const slugList = z.array(z.string().trim().min(1)).min(1);

/**
 * OpenRouter upstream-provider routing (OpenRouter-specific; rejected for any
 * other provider). A typed subset of OpenRouter's request `provider` object:
 * the same nominal model can behave materially differently depending on the
 * backend that serves it, so controlled runs may want to constrain it. Omitted
 * = OpenRouter chooses automatically. Values are provider slugs as OpenRouter
 * expects them (e.g. "deepinfra", "together").
 */
export const OpenRouterRoutingSchema = z
  .object({
    /** Try these providers first, in this order. */
    order: slugList.optional(),
    /** Only ever use these providers. */
    only: slugList.optional(),
    /** Never use these providers. */
    ignore: slugList.optional(),
    /** Whether OpenRouter may fall back to other providers when the preferred ones are unavailable (OpenRouter default: true). */
    allowFallbacks: z.boolean().optional(),
    /**
     * Only route to providers supporting every request parameter. Effective
     * default: true when structuredOutput is "native" (routing to a backend
     * without response_format support contradicts that mode), otherwise
     * OpenRouter's own default.
     */
    requireParameters: z.boolean().optional(),
    sort: z.enum(["price", "throughput", "latency"]).optional(),
    /** e.g. ["fp16", "bf16"] */
    quantizations: slugList.optional(),
    dataCollection: z.enum(["allow", "deny"]).optional(),
  })
  .strict();
export type OpenRouterRouting = z.infer<typeof OpenRouterRoutingSchema>;

export const PROVIDER_KINDS = ["openrouter", "azure", "openai-compatible", "stub"] as const;
/** The name of a self-hosted OpenAI-compatible endpoint (vLLM, TGI, …), configured in the environment — never its URL or key. */
export const EndpointNameSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]*$/, "lower-case letters, digits, - and _");

/**
 * Sampling settings beyond temperature and seed — the knobs a self-hosted
 * server exposes (Ollama options top_p, top_k, min_p, presence_penalty,
 * repeat_penalty). Sent as given and recorded with every call; a protocol
 * that fixes them (the pilot) sets them in its scenario.
 */
export const SamplingOptionsSchema = z
  .object({
    topP: z.number().min(0).max(1).optional(),
    topK: z.number().int().min(0).optional(),
    minP: z.number().min(0).max(1).optional(),
    presencePenalty: z.number().min(-2).max(2).optional(),
    repeatPenalty: z.number().min(0).optional(),
  })
  .strict();
export type SamplingOptions = z.infer<typeof SamplingOptionsSchema>;

/**
 * think, contextLength and sampling are settings of a self-hosted model
 * server: no other provider takes them. Sampling alone is also accepted on
 * the stub (which ignores it), so a scenario can fix its sampling settings
 * while its agents are still scripted; a `$models` switch to a self-hosted
 * endpoint then carries them over.
 */
const ThinkSchema = z.union([z.boolean(), z.enum(THINK_LEVELS)]);

function checkServingOptions(ref: { provider: string; think?: ThinkSetting; contextLength?: number; sampling?: SamplingOptions; keepAlive?: string }, ctx: z.RefinementCtx): void {
  for (const key of ["think", "contextLength", "sampling", "keepAlive"] as const) {
    if (ref[key] === undefined || ref.provider === "openai-compatible") continue;
    if ((key === "sampling" || key === "keepAlive") && ref.provider === "stub") continue;
    ctx.addIssue({ code: "custom", path: [key], message: `${key} is only meaningful for a self-hosted endpoint (provider "openai-compatible")` });
  }
}

/** "openai-compatible" needs an endpoint name; every other provider must not have one. */
function checkEndpoint(ref: { provider: string; endpoint?: string }, ctx: z.RefinementCtx): void {
  if (ref.provider === "openai-compatible" && !ref.endpoint) {
    ctx.addIssue({ code: "custom", path: ["endpoint"], message: `provider "openai-compatible" needs an endpoint name (one of OPENAI_COMPATIBLE_ENDPOINTS)` });
  }
  if (ref.provider !== "openai-compatible" && ref.endpoint !== undefined) {
    ctx.addIssue({ code: "custom", path: ["endpoint"], message: `endpoint is only meaningful for provider "openai-compatible"` });
  }
}

export const ModelRefSchema = z.object({
  provider: z.enum(PROVIDER_KINDS),
  /** openai-compatible only: which configured endpoint serves the model. */
  endpoint: EndpointNameSchema.optional(),
  /** OpenRouter model id, Azure deployment name, the endpoint's model name, or stub script name. */
  model: z.string().min(1),
  temperature: z.number().min(0).max(2).optional(),
  /** Best-effort only — recorded, never relied upon for reproducibility. */
  seed: z.number().int().optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  /**
   * Self-hosted endpoints only: the model's thinking (reasoning) mode — off,
   * on, or a level the server lists for the model (Ollama's "think": false /
   * true / "low" / "medium" / "high" / "xhigh"); on an OpenAI-API server,
   * chat_template_kwargs.enable_thinking (vLLM, SGLang: on unless false).
   * Omitted = the server's default.
   */
  think: ThinkSchema.optional(),
  /**
   * Ollama endpoints only: the context window of every call, in tokens
   * (num_ctx). Omitted = the server's default, which may be shorter than a
   * long discussion — and Ollama truncates an over-long prompt silently.
   */
  contextLength: z.number().int().positive().optional(),
  /** Self-hosted endpoints only: sampling settings beyond temperature and seed (see SamplingOptionsSchema). */
  sampling: SamplingOptionsSchema.optional(),
  /** Ollama endpoints only: how long the server keeps the model loaded after a call (keep_alive, e.g. "30m"). */
  keepAlive: z.string().regex(/^-?\d+(\.\d+)?(ms|s|m|h)?$/, 'a duration such as "30m", or -1 to keep the model loaded').optional(),
  /**
   * "native": ask the provider to enforce the response JSON schema.
   * "prompt": describe the schema in the prompt only — for models whose
   * provider route rejects response_format. Either way the response is parsed
   * and validated by the runtime.
   */
  structuredOutput: z.enum(["native", "prompt"]).default("native"),
  /** OpenRouter only: upstream-provider routing. Omit for automatic routing. */
  routing: OpenRouterRoutingSchema.optional(),
}).superRefine((ref, ctx) => {
  if (ref.routing && ref.provider !== "openrouter") {
    ctx.addIssue({ code: "custom", path: ["routing"], message: `routing is OpenRouter-specific and has no meaning for provider "${ref.provider}"` });
  }
  checkEndpoint(ref, ctx);
  checkServingOptions(ref, ctx);
});
export type ModelRef = z.infer<typeof ModelRefSchema>;

/** The registry key of the provider serving a model reference: the provider, or "openai-compatible:<endpoint>". */
export function modelProviderKey(ref: { provider: string; endpoint?: string }): string {
  return ref.provider === "openai-compatible" ? `openai-compatible:${ref.endpoint}` : ref.provider;
}

/**
 * The routing actually sent to OpenRouter: the configured routing plus the
 * one effective default — requireParameters: true for native structured
 * output, unless explicitly overridden. Null when there is nothing to send.
 */
export function effectiveOpenRouterRouting(ref: ModelRef): OpenRouterRouting | null {
  if (ref.provider !== "openrouter") return null;
  const routing: OpenRouterRouting = { ...(ref.routing ?? {}) };
  if (routing.requireParameters === undefined && ref.structuredOutput === "native") routing.requireParameters = true;
  return Object.keys(routing).length ? routing : null;
}

export const AgentConfigSchema = z.object({
  id: z
    .string()
    .regex(idPattern, "agent id must be a lowercase slug")
    .refine((id) => id !== "system", 'agent id "system" is reserved for the room\'s system voice'),
  /** Identity: the display name other participants and viewers see. */
  name: z.string().min(1),
  /** Operational role — part of the task definition. */
  role: z.string().min(1),
  model: ModelRefSchema,
  /** What this agent is responsible for achieving — part of the task definition. */
  objective: z.string().default(""),
  /**
   * Behavioral layer: personality, tendencies, interpersonal priors. Shapes
   * how the agent communicates, never what it knows — task facts belong in
   * privateContext / task. Not part of the task definition hash, but it does
   * change behavior, so runs differing only in persona are different conditions.
   */
  persona: z.string().default(""),
  /** Free-form extra instructions (behavioral layer, like persona). */
  systemPrompt: z.string().default(""),
  /** Visible only to this agent — never published to the room by the runtime. */
  privateContext: z.string().default(""),
  /** Reserved for tool integrations; no tools are implemented yet. */
  tools: z.array(z.string()).default([]),
});
export type AgentConfig = z.infer<typeof AgentConfigSchema>;

export const SchedulerConfigSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("round_robin"),
    startAgentId: z.string().optional(),
    /** The rotation: every agent id once. Omitted: config order. The rotation starts at startAgentId when one is set. */
    order: z.array(z.string()).optional(),
  }),
  z.object({
    type: z.literal("hybrid"),
    startAgentId: z.string().optional(),
    /** LLM used to pick the next speaker when no valid explicit target was given; null skips straight to the fallback. */
    classifier: ModelRefSchema.nullable().default(null),
    /** How many of the most recent room messages the classifier sees. */
    classifierWindow: z.number().int().positive().default(12),
  }),
]);
export type SchedulerConfig = z.infer<typeof SchedulerConfigSchema>;

/**
 * unanimity / majority: every agent votes on the frozen proposal. none: no
 * vote — the proposer's first valid proposal is the decision (committed and
 * judged at once); agents are told so.
 */
export const ConsensusConfigSchema = z.object({
  rule: z.enum(["unanimity", "majority", "none"]),
});
export type ConsensusConfig = z.infer<typeof ConsensusConfigSchema>;

export const DecisionConfigSchema = z.object({
  /** The agent asked to produce the formal proposal once discussion ends. */
  proposerId: z.string(),
  maxProposalAttempts: z.number().int().positive().default(2),
  /** Extra proposer activations, with the schema errors fed back, after a proposal fails schema validation. */
  maxProposalFormatRetries: z.number().int().min(0).default(1),
  /**
   * true: the proposer must submit a proposal — declining ("proposal": null) is
   * not offered, and is answered like a format error. Omitted or false: the
   * proposer may decline (the default). false is normalized away, so it hashes
   * like the default it is.
   */
  proposalRequired: z
    .boolean()
    .optional()
    .transform((v) => (v === true ? true : undefined)),
});
export type DecisionConfig = z.infer<typeof DecisionConfigSchema>;

/**
 * How long a discussion segment lasts. Omitted (the default): until every
 * agent has declared readiness that is still current, or the segment's turn
 * limit — with a re-check turn for any agent whose readiness went stale.
 * fixedRounds: exactly that many rounds of every agent (rounds × agents turns,
 * in round-robin order) in every segment; readiness is still asked and
 * recorded, but neither ends the discussion nor adds turns. So conditions that
 * reach agreement at different speeds still talk equally long.
 */
export const DiscussionConfigSchema = z
  .object({
    /** 0: no discussion at all — the proposer is asked straight away (e.g. a single agent deciding alone). */
    fixedRounds: z.number().int().min(0),
  })
  .strict();
export type DiscussionConfig = z.infer<typeof DiscussionConfigSchema>;

/**
 * Who hears whom in discussion (undirected). complete: everyone (the default);
 * ring: each agent's two neighbours in `order` (default: config order);
 * edges: the listed pairs. Proposal and vote notices follow the rules in
 * docs/configuration.md#communication-topology.
 */
export const TopologyConfigSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("complete") }).strict(),
  z.object({ type: z.literal("ring"), order: z.array(z.string()).optional() }).strict(),
  z.object({ type: z.literal("edges"), edges: z.array(z.tuple([z.string(), z.string()])).min(1) }).strict(),
]);
export type TopologyConfig = z.infer<typeof TopologyConfigSchema>;

/**
 * An explicit complete topology is the default it describes: normalized away,
 * so it hashes like a config without a communication block (every existing
 * configHash stays as it was).
 */
export const CommunicationConfigSchema = z
  .object({ topology: TopologyConfigSchema })
  .strict()
  .optional()
  .transform((v) => (v === undefined || v.topology.type === "complete" ? undefined : v));
export type CommunicationConfig = NonNullable<z.infer<typeof CommunicationConfigSchema>>;

/**
 * Draws the round-robin speaking order and the ring's arrangement from one
 * seed (src/experiment/topology.ts) — e.g. per task instance, so two
 * communication conditions with the same seed are paired: the same speaking
 * order, the same arrangement. The resolved orders are recorded with the run.
 */
export const RandomizationConfigSchema = z
  .object({
    seed: z.number().int().min(0),
    /** Draw the speaking order (and so its first speaker). */
    speakingOrder: z.boolean().default(true),
    /** Draw the ring's arrangement (ring topology only). */
    ring: z.boolean().default(true),
  })
  .strict();
export type RandomizationConfig = z.infer<typeof RandomizationConfigSchema>;

export const LimitsConfigSchema = z.object({
  /** Soft: reaching it moves DISCUSSION -> decision. Not a failure by itself. */
  discussionTurnLimit: z.number().int().positive().default(24),
  /** Soft, per return to DISCUSSION after a failed proposal attempt. */
  rediscussionTurnLimit: z.number().int().positive().default(8),
  /** Hard safety fuse over every agent activation in every phase. */
  globalTurnLimit: z.number().int().positive().default(80),
  /** Hard experimental budget for agent tokens (plus orchestration tokens if countOrchestrationTokens). null = unlimited. */
  agentTokenLimit: z.number().int().positive().nullable().default(null),
  countOrchestrationTokens: z.boolean().default(false),
  /** Hard absolute safety caps over agents + orchestration. null = unlimited. */
  totalTokenCap: z.number().int().positive().nullable().default(null),
  totalCostCapUsd: z.number().positive().nullable().default(null),
  /** Hard wall-clock limit, excluding time spent paused by the operator. null = unlimited. */
  timeLimitSeconds: z.number().positive().nullable().default(null),
});
export type LimitsConfig = z.infer<typeof LimitsConfigSchema>;

/**
 * What the runtime tells agents about the protocol's own state. Part of the
 * coordination protocol, not presentation: an agent that sees "21 of 24
 * turns used" hurries and agrees sooner. Off by default for baseline
 * research runs; the runtime and UI always know these numbers regardless.
 */
export const AgentVisibilityConfigSchema = z.object({
  /** Show agents the discussion turns used / limit and the proposal attempt number. */
  discussionBudget: z.boolean().default(false),
});
export type AgentVisibilityConfig = z.infer<typeof AgentVisibilityConfigSchema>;

export const RuntimeConfigSchema = z.object({
  /** Re-asks for the same activation when the response is not parseable JSON of the expected shape. */
  maxParseRetries: z.number().int().min(0).default(1),
  /** Retries of transient provider failures (rate limit, 5xx, network). */
  maxProviderRetries: z.number().int().min(0).default(2),
  providerRetryDelayMs: z.number().int().min(0).default(2000),
  callTimeoutSeconds: z.number().positive().default(120),
});
export type RuntimeConfig = z.infer<typeof RuntimeConfigSchema>;

/** A language code as models understand it, e.g. "en", "ru", "sr-Latn", "pt-BR". */
const LanguageCodeSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/, "expected a language code such as en, ru, sr-Latn");

/**
 * The language of everything participants and viewers read: room messages,
 * proposal rationale, vote reasons, moderator notices, narration. Distinct
 * from the UI locale and from the protocol (JSON field names, ids and enum
 * values are never translated). A run may override the scenario default
 * without editing the scenario (see applyRunOverrides).
 */
export const ConversationConfigSchema = z.object({
  language: LanguageCodeSchema.default("en"),
});
export type ConversationConfig = z.infer<typeof ConversationConfigSchema>;

/** One narration text, or a sequence revealed part by part (see PacingConfig.sequencePauseMs). */
const NarrationTextSchema = z.union([z.string(), z.array(z.string().min(1)).min(1)]);

/**
 * Viewer-facing strings for one language. Templates may reference
 * {{outcome}}, {{reason}}, {{derived.<name>}}, {{params.<name>}},
 * {{checks.<name>.detail}} — deterministic values from the runtime and the
 * evaluator, so endings stay grounded in what actually happened.
 */
export const PresentationStringsSchema = z.object({
  title: z.string().optional(),
  narratorName: z.string().optional(),
  opening: z.string().optional(),
  /** Ending per terminal outcome (SUCCESS, CONSENSUS_FAILURE, TIMEOUT, ...), plus optional "default". */
  outcomes: z.record(NarrationTextSchema).default({}),
  /** MISSION_FAILURE ending per primary violated evaluator check. */
  missionFailure: z.record(NarrationTextSchema).default({}),
  /** Observer-only narration beats during the run, by beat id (see PresentationConfig.beats). */
  beats: z.record(z.string()).optional(),
  /**
   * Display labels per agent id for viewers (name, role). Display only: agents,
   * their prompts and the protocol keep the config's names and roles.
   */
  agents: z.record(z.object({ name: z.string().optional(), role: z.string().optional() })).default({}),
  /**
   * Human-readable rendering of a submitted proposal for viewers. Placeholders:
   * {{proposal.<field>}}, {{rationale}}, {{proposer}}, {{attempt}}; `values`
   * maps raw values ("research_labs", "true") or field-qualified values
   * ("scram_reactor.true") to display text. The protocol notice agents read
   * is unchanged.
   */
  proposal: z.object({ template: z.string().min(1), values: z.record(z.string()).default({}) }).optional(),
  /**
   * Room notices of the human-interaction layer (spectators, debrief) —
   * overrides of its built-in defaults. Placeholders: {{name}} (the person
   * addressed), {{position}}, {{limit}}, {{agent}}.
   */
  interaction: z
    .object({
      spectatorNotice: z.string(),
      observeNotice: z.string(),
      debriefOpened: z.string(),
      debriefClosed: z.string(),
      debriefUnavailable: z.string(),
      questionQueued: z.string(),
      userLimit: z.string(),
      queueFull: z.string(),
      budgetReached: z.string(),
      answerFailed: z.string(),
    })
    .partial()
    .optional(),
});
export type PresentationStrings = z.infer<typeof PresentationStringsSchema>;

/**
 * Viewer pacing: before a visible message is published, wait until the
 * viewer has had time to read the previous one —
 *   gap = min(maxGapMs, minVisibleIntervalMs + previousMessageLength × perCharMs)
 * measured from when the previous message appeared, so a slow provider
 * reply needs little or no extra delay. The wait is recorded separately
 * (presentation_delay) and excluded from provider latency and from the
 * experiment's active time.
 */
export const PacingConfigSchema = z.object({
  minVisibleIntervalMs: z.number().int().min(0).default(0),
  perCharMs: z.number().min(0).default(0),
  maxGapMs: z.number().int().min(0).default(10000),
  /**
   * Minimum pause between the parts of a narration sequence (the ending
   * reveal); absent/0 = pacing alone. Optional so configs without it keep their hash.
   */
  sequencePauseMs: z.number().int().min(0).optional(),
});
export type PacingConfig = z.infer<typeof PacingConfigSchema>;

/**
 * How a run is presented to a human observer. Presentation never changes
 * protocol semantics: agents never see narration, and endings are rendered
 * from evaluator/runtime state, not generated.
 */
/**
 * When a narration beat is shown — reacting to protocol state the run already
 * has, never feeding anything back into it:
 *   discussionProgress  the first time a discussion round has used this
 *                       fraction of its turn limit (once per run);
 *   planRejected        after a vote that did not reach agreement (every time).
 * A beat appears before the next visible message after its trigger.
 */
export const NarrationBeatSchema = z.object({
  id: z.string().regex(idPattern, "beat id must be a lowercase slug"),
  when: z.union([
    z.object({ discussionProgress: z.number().gt(0).max(1) }).strict(),
    z.object({ planRejected: z.literal(true) }).strict(),
  ]),
});
export type NarrationBeat = z.infer<typeof NarrationBeatSchema>;

export const PresentationConfigSchema = z.object({
  /** Visible narrator posting the opening and the ending; null = no narration. */
  narrator: z.object({ displayName: z.string().min(1) }).nullable().default(null),
  /** Used for any string missing in the conversation language. */
  fallbackLanguage: LanguageCodeSchema.default("en"),
  strings: z.record(PresentationStringsSchema).default({}),
  /** Evaluator checks in narrative priority: the first violated one picks the MISSION_FAILURE ending. */
  missionFailurePriority: z.array(z.string()).default([]),
  pacing: PacingConfigSchema.default({}),
  /** Observer-only beats (texts in strings.<lang>.beats.<id>); optional so configs without them keep their hash. */
  beats: z.array(NarrationBeatSchema).optional(),
});
export type PresentationConfig = z.infer<typeof PresentationConfigSchema>;

/**
 * What people in the room may do around a run. Humans never take part in an
 * active experiment in the supported profiles:
 *   OBSERVE     humans are spectators, before and after the outcome;
 *   DEBRIEF     spectators during the mission; once the outcome is final, a
 *               separate debrief session lets them question the characters.
 * Future profiles — recognized, but refused by checkRunnable until they exist,
 * because they would change experiment semantics (and must then do so through
 * an explicit core interface, never by special-casing the runner):
 *   ADVISORY    authorized human messages become shared context in safe phases;
 *   TAKE_ROLE   a human supplies one participant's turns.
 *
 * Handled entirely outside the experiment core (src/interaction). Absent =
 * OBSERVE; optional so configs without it keep their configHash.
 */
export const HUMAN_INTERACTION_PROFILES = {
  OBSERVE: { supported: true },
  DEBRIEF: { supported: true },
  ADVISORY: { supported: false },
  TAKE_ROLE: { supported: false },
} as const;
export type HumanInteractionProfile = keyof typeof HUMAN_INTERACTION_PROFILES;

export function supportedProfiles(): HumanInteractionProfile[] {
  return (Object.keys(HUMAN_INTERACTION_PROFILES) as HumanInteractionProfile[]).filter((p) => HUMAN_INTERACTION_PROFILES[p].supported);
}

export const DebriefConfigSchema = z.object({
  /**
   * Model that picks who answers a question addressed to nobody in particular
   * (after replies, mentions and names). null = no model routing: the default
   * character answers. Independent of the experiment's own scheduler.
   * Absent (configs saved before this field existed): the scheduler's
   * classifier is used, as it was then — marked "legacy" in each routing decision.
   */
  router: ModelRefSchema.nullable().optional(),
  /** Who answers a question addressed to nobody in particular when routing is inconclusive. Default: the proposer. */
  defaultAgentId: z.string().optional(),
  /** Per-answer output cap; answers use each character's own mission model. */
  maxOutputTokens: z.number().int().positive().default(250),
  maxPendingPerUser: z.number().int().positive().default(3),
  maxPendingTotal: z.number().int().positive().default(20),
  /** Debrief spend cap per session (separate from every experiment limit); null = none. */
  costCapUsd: z.number().positive().nullable().default(null),
  idleTimeoutMinutes: z.number().positive().default(15),
  /**
   * false: characters learn the outcome as announced (status + the ending
   * narration). true: they also get the evaluator's check results — which can
   * reveal facts only another character knew.
   */
  revealEvaluation: z.boolean().default(false),
  /** Room-wide minimum gap between "the crew cannot answer now" notices. */
  spectatorNoticeCooldownSeconds: z.number().min(0).default(30),
});
export type DebriefConfig = z.infer<typeof DebriefConfigSchema>;

export const HumanInteractionConfigSchema = z.object({
  profile: z.enum(["OBSERVE", "DEBRIEF", "ADVISORY", "TAKE_ROLE"]).default("OBSERVE"),
  debrief: DebriefConfigSchema.default({}),
  /**
   * Per agent id: more names people may call that character by, matched as
   * whole words or phrases — nicknames, other spellings, inflected forms
   * (Виктору, Майей). The name and its localized labels count already.
   */
  aliases: z.record(z.array(z.string().min(1))).optional(),
});
export type HumanInteractionConfig = z.infer<typeof HumanInteractionConfigSchema>;

/** The experiment's internal room. External chat rooms are projections of it (src/rooms), not transports. */
export const TransportConfigSchema = z.discriminatedUnion("type", [z.object({ type: z.literal("local") })]);
export type TransportConfig = z.infer<typeof TransportConfigSchema>;

/**
 * A protocol adapter (src/experiment/protocolAdapter.ts) in place of the
 * testbed's own agent protocol: the named adapter renders every model input
 * and reads every answer, with its own parameters. The runner keeps the
 * lifecycle, which an adapter may rely on being fixed: fixed discussion
 * rounds, a required proposal in one attempt with no format retries, no vote
 * (checked below). `replicate` distinguishes repeated executions of one
 * condition that an adapter seeds differently; `control` asks the adapter for
 * a control call instead of the group's protocol (set by a batch's `$solo`).
 */
export const ProtocolConfigSchema = z
  .object({
    adapter: z.string().min(1),
    replicate: z.number().int().min(0).default(0),
    control: z.enum(["oracle", "public_only"]).optional(),
    /** Validated by the adapter's own schema. */
    params: z.record(z.unknown()).default({}),
  })
  .strict();
export type ProtocolConfig = z.infer<typeof ProtocolConfigSchema>;

export const ExperimentConfigSchema = z
  .object({
    schemaVersion: z.literal(1),
    name: z.string().min(1),
    description: z.string().default(""),
    task: z.object({
      description: z.string().min(1),
      /** Given to every agent. */
      sharedContext: z.string().default(""),
    }),
    /** One agent only to decide alone: no discussion (fixedRounds 0) and no vote (consensus "none"). */
    agents: z.array(AgentConfigSchema).min(1),
    scheduler: SchedulerConfigSchema,
    consensus: ConsensusConfigSchema,
    decision: DecisionConfigSchema,
    discussion: DiscussionConfigSchema.optional(),
    communication: CommunicationConfigSchema,
    randomization: RandomizationConfigSchema.optional(),
    limits: LimitsConfigSchema.default({}),
    agentVisibility: AgentVisibilityConfigSchema.default({}),
    conversation: ConversationConfigSchema.default({}),
    presentation: PresentationConfigSchema.default({}),
    runtime: RuntimeConfigSchema.default({}),
    evaluator: z.object({
      id: z.string().min(1),
      params: z.record(z.unknown()).default({}),
    }),
    transport: TransportConfigSchema.default({ type: "local" }),
    humanInteraction: HumanInteractionConfigSchema.optional(),
    protocol: ProtocolConfigSchema.optional(),
  })
  .superRefine((cfg, ctx) => {
    if (cfg.protocol) {
      // What every adapter may rely on: a fixed schedule of discussion turns and exactly one final call.
      const need = (ok: boolean, path: (string | number)[], message: string) => {
        if (!ok) ctx.addIssue({ code: "custom", path, message });
      };
      need(cfg.discussion !== undefined, ["discussion"], "a protocol adapter needs fixed discussion rounds (discussion.fixedRounds)");
      need(cfg.scheduler.type === "round_robin", ["scheduler", "type"], "a protocol adapter needs the round_robin scheduler");
      need(cfg.consensus.rule === "none", ["consensus", "rule"], 'a protocol adapter needs consensus.rule "none" (the adapter has no vote)');
      need(cfg.decision.proposalRequired === true, ["decision", "proposalRequired"], "a protocol adapter needs a required proposal");
      need(cfg.decision.maxProposalAttempts === 1, ["decision", "maxProposalAttempts"], "a protocol adapter makes exactly one final call: maxProposalAttempts must be 1");
      need(cfg.decision.maxProposalFormatRetries === 0, ["decision", "maxProposalFormatRetries"], "a protocol adapter makes exactly one final call: maxProposalFormatRetries must be 0");
      need(cfg.humanInteraction === undefined, ["humanInteraction"], "a protocol adapter does not support human interaction");
      need(cfg.randomization === undefined, ["randomization"], "a protocol adapter takes its orders from its own parameters, not from randomization");
    }
    const ids = new Set<string>();
    for (const [i, agent] of cfg.agents.entries()) {
      if (ids.has(agent.id)) ctx.addIssue({ code: "custom", path: ["agents", i, "id"], message: `duplicate agent id "${agent.id}"` });
      ids.add(agent.id);
    }
    if (!ids.has(cfg.decision.proposerId)) {
      ctx.addIssue({ code: "custom", path: ["decision", "proposerId"], message: `unknown agent "${cfg.decision.proposerId}"` });
    }
    if (cfg.agents.length === 1 && (cfg.discussion?.fixedRounds !== 0 || cfg.consensus.rule !== "none")) {
      ctx.addIssue({
        code: "custom",
        path: ["agents"],
        message: 'a single agent decides alone: it needs discussion.fixedRounds 0 (no one to discuss with) and consensus.rule "none" (no one to vote)',
      });
    }
    if (cfg.discussion) {
      if (cfg.scheduler.type !== "round_robin") {
        ctx.addIssue({ code: "custom", path: ["discussion", "fixedRounds"], message: "fixed rounds need the round_robin scheduler (a round is one turn of every agent, in order)" });
      }
      const discussionTurns = cfg.discussion.fixedRounds * cfg.agents.length;
      const voteTurns = cfg.consensus.rule === "none" ? 0 : cfg.agents.length;
      // The first attempt at least: the discussion, one proposal turn and every agent's vote (if any).
      if (discussionTurns + 1 + voteTurns > cfg.limits.globalTurnLimit) {
        ctx.addIssue({
          code: "custom",
          path: ["limits", "globalTurnLimit"],
          message: `${cfg.discussion.fixedRounds} rounds of ${cfg.agents.length} agents are ${discussionTurns} discussion turns: the global turn limit (${cfg.limits.globalTurnLimit}) leaves no room for the proposal${voteTurns ? " and the vote" : ""}`,
        });
      }
    }
    const start = cfg.scheduler.startAgentId;
    if (start !== undefined && !ids.has(start)) {
      ctx.addIssue({ code: "custom", path: ["scheduler", "startAgentId"], message: `unknown agent "${start}"` });
    }
    const permutation = (list: string[], path: (string | number)[], what: string) => {
      const problem = permutationProblem(list, [...ids]);
      if (problem) ctx.addIssue({ code: "custom", path, message: `${what} must list every agent id exactly once: ${problem}` });
    };
    if (cfg.scheduler.type === "round_robin" && cfg.scheduler.order) permutation(cfg.scheduler.order, ["scheduler", "order"], "the speaking order");

    const topology = cfg.communication?.topology;
    if (topology) {
      // A router that reads every message would coordinate across the graph; debriefs and human participants are not topology-aware yet.
      if (cfg.scheduler.type !== "round_robin") {
        ctx.addIssue({ code: "custom", path: ["communication", "topology"], message: "a communication topology needs the round_robin scheduler (content-blind turn order)" });
      }
      if (cfg.humanInteraction) {
        ctx.addIssue({ code: "custom", path: ["communication", "topology"], message: "human interaction (spectators, debrief) does not support a communication topology yet" });
      }
      if (topology.type === "ring") {
        if (cfg.agents.length < 3) ctx.addIssue({ code: "custom", path: ["communication", "topology"], message: "a ring needs at least 3 agents" });
        if (topology.order) permutation(topology.order, ["communication", "topology", "order"], "the ring order");
        if (topology.order && cfg.randomization?.ring) {
          ctx.addIssue({ code: "custom", path: ["communication", "topology", "order"], message: "either an explicit ring order or randomization.ring, not both" });
        }
      }
      if (topology.type === "edges") {
        const seen = new Set<string>();
        topology.edges.forEach(([a, b], i) => {
          for (const id of [a, b]) if (!ids.has(id)) ctx.addIssue({ code: "custom", path: ["communication", "topology", "edges", i], message: `unknown agent "${id}"` });
          if (a === b) ctx.addIssue({ code: "custom", path: ["communication", "topology", "edges", i], message: `an edge from "${a}" to itself` });
          const key = [a, b].sort().join("\u0000");
          if (seen.has(key)) ctx.addIssue({ code: "custom", path: ["communication", "topology", "edges", i], message: `duplicate edge ${a}–${b}` });
          seen.add(key);
        });
      }
    }
    if (cfg.randomization) {
      if (cfg.scheduler.type !== "round_robin") {
        ctx.addIssue({ code: "custom", path: ["randomization"], message: "randomization draws a round-robin speaking order: it needs the round_robin scheduler" });
      } else if (cfg.randomization.speakingOrder && (cfg.scheduler.order || cfg.scheduler.startAgentId !== undefined)) {
        ctx.addIssue({
          code: "custom",
          path: ["randomization", "speakingOrder"],
          message: "the speaking order is drawn from the seed: remove scheduler.order and scheduler.startAgentId, or set randomization.speakingOrder to false",
        });
      }
    }
    for (const id of Object.keys(cfg.humanInteraction?.aliases ?? {})) {
      if (!cfg.agents.some((a) => a.id === id)) ctx.addIssue({ code: "custom", path: ["humanInteraction", "aliases", id], message: `unknown agent "${id}"` });
    }
    const debriefDefault = cfg.humanInteraction?.debrief.defaultAgentId;
    if (debriefDefault !== undefined && !ids.has(debriefDefault)) {
      ctx.addIssue({ code: "custom", path: ["humanInteraction", "debrief", "defaultAgentId"], message: `unknown agent "${debriefDefault}"` });
    }
  });
export type ExperimentConfig = z.infer<typeof ExperimentConfigSchema>;

function permutationProblem(list: string[], ids: string[]): string | null {
  const unknown = list.filter((id) => !ids.includes(id));
  if (unknown.length) return `unknown ${unknown.map((id) => `"${id}"`).join(", ")}`;
  const duplicates = list.filter((id, i) => list.indexOf(id) !== i);
  if (duplicates.length) return `${[...new Set(duplicates)].map((id) => `"${id}"`).join(", ")} more than once`;
  const missing = ids.filter((id) => !list.includes(id));
  if (missing.length) return `missing ${missing.map((id) => `"${id}"`).join(", ")}`;
  return null;
}

export class ConfigValidationError extends Error {
  constructor(public readonly issues: z.ZodIssue[]) {
    super(`Invalid experiment config: ${issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}`);
    this.name = "ConfigValidationError";
  }
}

/** Parses and fills defaults; throws ConfigValidationError listing every problem. */
export function parseExperimentConfig(raw: unknown): ExperimentConfig {
  const result = ExperimentConfigSchema.safeParse(raw);
  if (!result.success) throw new ConfigValidationError(result.error.issues);
  return result.data;
}

/** JSON with object keys sorted recursively — the stable form hashes are computed over. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map((k) => [k, sortKeys((value as Record<string, unknown>)[k])])
    );
  }
  return value;
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Hash of the fully-resolved (defaults filled) config, so two configs that differ only in omitted defaults hash equal. */
export function configHash(config: ExperimentConfig): string {
  return sha256(canonicalJson(config));
}

/**
 * The part of a config that defines the underlying coordination task: shared
 * task facts, each agent's operational role, objective and private
 * information, the decision protocol, and the evaluator — its id, version and
 * environment parameters (two evaluator versions that judge one proposal
 * differently define two different tasks). Excludes identity (display names), persona and
 * free-form system prompts, models, language, presentation, scheduling,
 * limits and runtime settings.
 *
 * Two runs with equal taskDefinitionHash attempt the same problem. They are
 * NOT necessarily the same experimental condition — persona, models and
 * language change behavior; configHash identifies the exact configuration.
 */
export function taskDefinition(config: ExperimentConfig, evaluatorVersion: string | null): unknown {
  return {
    task: config.task,
    agents: [...config.agents]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((a) => ({ id: a.id, role: a.role, objective: a.objective, privateContext: a.privateContext })),
    decision: config.decision,
    consensus: config.consensus,
    evaluator: { ...config.evaluator, version: evaluatorVersion },
    // The adapter (how the task is put to the agents) and its parameters; not the replicate, which repeats one task.
    ...(config.protocol ? { protocol: { adapter: config.protocol.adapter, ...(config.protocol.control ? { control: config.protocol.control } : {}), params: config.protocol.params } } : {}),
  };
}

/** evaluatorVersion: the version of the evaluator registered under config.evaluator.id (null if none is). */
export function taskDefinitionHash(config: ExperimentConfig, evaluatorVersion: string | null): string {
  return sha256(canonicalJson(taskDefinition(config, evaluatorVersion)));
}

/** One model applied to many model references at once: provider, model and (optionally) the output mode — nothing else. */
export const ModelChoiceSchema = z
  .object({
    provider: z.enum(PROVIDER_KINDS),
    endpoint: EndpointNameSchema.optional(),
    model: z.string().min(1),
    structuredOutput: z.enum(["native", "prompt"]).optional(),
    /** Self-hosted endpoints only (see ModelRefSchema). */
    think: ThinkSchema.optional(),
    contextLength: z.number().int().positive().optional(),
  })
  .strict()
  .superRefine((choice, ctx) => {
    checkEndpoint(choice, ctx);
    checkServingOptions(choice, ctx);
  });
export type ModelChoice = z.infer<typeof ModelChoiceSchema>;

/**
 * A model reference with another provider and model (and endpoint). Temperature,
 * seed and the output cap belong to the scenario and stay; OpenRouter routing
 * (backend constraints for one specific model) is dropped. The serving options
 * of a self-hosted endpoint (think, contextLength) come from the choice, else
 * stay — and are dropped for any other provider.
 */
export function withModelChoice(ref: ModelRef, choice: ModelChoice): ModelRef {
  const { routing: _routing, endpoint: _endpoint, think, contextLength, sampling, keepAlive, ...rest } = ref;
  const selfHosted = choice.provider === "openai-compatible";
  const thinkNext = choice.think ?? think;
  const contextNext = choice.contextLength ?? contextLength;
  return {
    ...rest,
    provider: choice.provider,
    ...(selfHosted ? { endpoint: choice.endpoint } : {}),
    model: choice.model,
    structuredOutput: choice.structuredOutput ?? rest.structuredOutput,
    ...(selfHosted && thinkNext !== undefined ? { think: thinkNext } : {}),
    ...(selfHosted && contextNext !== undefined ? { contextLength: contextNext } : {}),
    // The scenario's sampling settings stay on a self-hosted endpoint (the kind that takes them) and on the stub.
    ...((selfHosted || choice.provider === "stub") && sampling !== undefined ? { sampling } : {}),
    ...((selfHosted || choice.provider === "stub") && keepAlive !== undefined ? { keepAlive } : {}),
  };
}

/** Per-run settings that override the saved scenario without editing or versioning it. */
export const RunOverridesSchema = z
  .object({
    /** Conversation language for this run only. */
    language: LanguageCodeSchema.optional(),
    /**
     * Models for this run only: `agents` for every agent; `orchestration` for
     * the router classifier and the debrief router — those the scenario has
     * (none is switched on that it does not use).
     */
    models: z
      .object({ agents: ModelChoiceSchema.optional(), orchestration: ModelChoiceSchema.optional() })
      .strict()
      .optional(),
  })
  .strict();
export type RunOverrides = z.infer<typeof RunOverridesSchema>;

/** Applies overrides to a copy of the config; the result is what the run snapshots and executes. */
export function applyRunOverrides(config: ExperimentConfig, overrides: RunOverrides | undefined): ExperimentConfig {
  if (!overrides || Object.keys(overrides).length === 0) return config;
  const next = structuredClone(config);
  if (overrides.language) next.conversation = { ...next.conversation, language: overrides.language };
  const agents = overrides.models?.agents;
  if (agents) next.agents = next.agents.map((a) => ({ ...a, model: withModelChoice(a.model, agents) }));
  const orchestration = overrides.models?.orchestration;
  if (orchestration) {
    if (next.scheduler.type === "hybrid" && next.scheduler.classifier) {
      next.scheduler = { ...next.scheduler, classifier: withModelChoice(next.scheduler.classifier, orchestration) };
    }
    const router = next.humanInteraction?.debrief.router;
    if (next.humanInteraction && router) {
      next.humanInteraction = { ...next.humanInteraction, debrief: { ...next.humanInteraction.debrief, router: withModelChoice(router, orchestration) } };
    }
  }
  return next;
}
