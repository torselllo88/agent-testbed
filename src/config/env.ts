import path from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadDotenv } from "dotenv";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

// Vitest sets process.env.VITEST = "true" for every test run — skip loading
// the real .env entirely under test, so the suite stays hermetic (no real
// provider is ever configured, whatever a developer's own .env contains).
if (!process.env.VITEST) {
  loadDotenv({ path: path.join(projectRoot, ".env"), quiet: true });
}

/**
 * Where the operator listener binds and which host names it serves.
 * - `GUI_HOST` (or the common `HOST`) wins when set.
 * - On Railway (detected by its own `RAILWAY_*` variables) the default is
 *   `0.0.0.0` — loopback is unreachable for the platform's proxy — and the
 *   generated `RAILWAY_PUBLIC_DOMAIN` is served without being listed.
 * - Anywhere else: loopback, so a plain local start is never on the network.
 */
export function resolveListener(vars: Record<string, string | undefined>): {
  host: string;
  hostExplicit: boolean;
  platform: "railway" | null;
  publicDomain: string | null;
  allowedHosts: string[];
} {
  const platform = vars.RAILWAY_ENVIRONMENT || vars.RAILWAY_ENVIRONMENT_NAME || vars.RAILWAY_PROJECT_ID ? "railway" : null;
  const explicit = vars.GUI_HOST || vars.HOST || "";
  const publicDomain = vars.RAILWAY_PUBLIC_DOMAIN || null;
  const listed = (vars.GUI_ALLOWED_HOSTS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return {
    host: explicit || (platform ? "0.0.0.0" : "127.0.0.1"),
    hostExplicit: Boolean(explicit),
    platform,
    publicDomain,
    allowedHosts: publicDomain && !listed.includes(publicDomain) ? [...listed, publicDomain] : listed,
  };
}

const listener = resolveListener(process.env);

export interface OpenAiCompatibleEndpointEnv {
  name: string;
  /** Unset: declared but not usable — reported as not configured. */
  baseUrl?: string;
  apiKey?: string;
  /** Per-endpoint request limit (default: LLM_MAX_CONCURRENT_REQUESTS). */
  maxConcurrent?: number;
  /** Which API the server speaks: the OpenAI chat-completions API (default) or Ollama's own. */
  api: "openai" | "ollama";
  /** _API was set to something else: the endpoint is reported as not configured. */
  invalidApi?: string;
}

/**
 * Self-hosted OpenAI-compatible model servers: OPENAI_COMPATIBLE_ENDPOINTS=lab-vllm,lab-tgi
 * and, per name (upper-cased, "-" → "_"), OPENAI_COMPATIBLE_<NAME>_BASE_URL, _API_KEY
 * (optional), _MAX_CONCURRENT (optional) and _API (optional: "openai", the default, or
 * "ollama" for Ollama's own API). Experiment configs name only the endpoint.
 */
export function resolveOpenAiCompatibleEndpoints(vars: Record<string, string | undefined>): OpenAiCompatibleEndpointEnv[] {
  const names = [...new Set((vars.OPENAI_COMPATIBLE_ENDPOINTS ?? "").split(",").map((s) => s.trim()).filter(Boolean))];
  return names.map((name) => {
    const key = `OPENAI_COMPATIBLE_${name.toUpperCase().replace(/-/g, "_")}`;
    const limit = vars[`${key}_MAX_CONCURRENT`] ? Number.parseInt(vars[`${key}_MAX_CONCURRENT`]!, 10) : NaN;
    const api = (vars[`${key}_API`] ?? "").trim().toLowerCase() || "openai";
    return {
      name,
      ...(vars[`${key}_BASE_URL`] ? { baseUrl: vars[`${key}_BASE_URL`] } : {}),
      ...(vars[`${key}_API_KEY`] ? { apiKey: vars[`${key}_API_KEY`] } : {}),
      ...(Number.isFinite(limit) && limit > 0 ? { maxConcurrent: limit } : {}),
      api: api === "ollama" ? "ollama" : "openai",
      ...(api !== "openai" && api !== "ollama" ? { invalidApi: api } : {}),
    };
  });
}

function parseIntEnv(value: string | undefined, fallback: number): number {
  const parsed = value ? Number.parseInt(value, 10) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * The only place process.env is read. Credentials live here and in the
 * provider instances built from it — never in scenario/experiment configs,
 * the database, or the event trace (see llm/registry.ts's secretValues()).
 */
export const env = {
  projectRoot,
  dataDir: process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(projectRoot, "data"),
  /**
   * The internal workbench (TESTBED_WORKBENCH=1): the G7 annotation page and the other pages that
   * read and write a pilot logs directory on this machine. For a laptop (or a tunnel to the node),
   * never for the public demo — it serves files from PILOT_LOGS_DIR.
   */
  workbench: ["1", "true", "yes"].includes((process.env.TESTBED_WORKBENCH ?? "").trim().toLowerCase()),
  /** The pilot logs directory the workbench reads (draws under <dir>/g7/, run logs, detector output). Default: ../pilot-logs-2 beside the project. */
  pilotLogsDir: process.env.PILOT_LOGS_DIR ? path.resolve(process.env.PILOT_LOGS_DIR) : path.resolve(projectRoot, "..", "pilot-logs-2"),
  openRouter: {
    apiKey: process.env.OPENROUTER_API_KEY || undefined,
    baseUrl: process.env.OPENROUTER_BASE_URL || "https://openrouter.ai/api/v1",
    siteUrl: process.env.OPENROUTER_SITE_URL || undefined,
    siteName: process.env.OPENROUTER_SITE_NAME || undefined,
  },
  azureOpenAi: {
    apiKey: process.env.AZURE_OPENAI_API_KEY || undefined,
    endpoint: process.env.AZURE_OPENAI_ENDPOINT || undefined,
    apiVersion: process.env.AZURE_OPENAI_API_VERSION || undefined,
  },
  /** Self-hosted OpenAI-compatible model servers (see resolveOpenAiCompatibleEndpoints). */
  openAiCompatible: resolveOpenAiCompatibleEndpoints(process.env),
  /**
   * Artificial latency per stub-provider call in the web server, so a stub
   * run can be watched live. The CLI and batch runs always use 0.
   */
  stubLatencyMs: (() => {
    const parsed = Number.parseInt(process.env.STUB_LATENCY_MS ?? "", 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 300;
  })(),
  /**
   * SQLite durability. NORMAL (default) in WAL mode survives process crashes
   * and restarts; only an OS crash / power loss can drop the latest commits.
   * FULL fsyncs every write (~25x slower per trace event on a typical disk).
   */
  sqliteSynchronous: (() => {
    const value = (process.env.SQLITE_SYNCHRONOUS || "NORMAL").toUpperCase();
    if (!["OFF", "NORMAL", "FULL", "EXTRA"].includes(value)) {
      throw new Error(`SQLITE_SYNCHRONOUS must be OFF, NORMAL, FULL or EXTRA (got "${process.env.SQLITE_SYNCHRONOUS}")`);
    }
    return value as "OFF" | "NORMAL" | "FULL" | "EXTRA";
  })(),
  /**
   * Maximum simultaneous in-flight requests per real LLM provider, across
   * every experiment and batch in this process. Independent of batch
   * concurrency: one experiment's voting step alone issues one request per agent.
   */
  llmMaxConcurrentRequests: parseIntEnv(process.env.LLM_MAX_CONCURRENT_REQUESTS, 8),
  /**
   * The post-run debrief's own request slots per real provider — separate from
   * the experiments' slots, so people asking questions never delay a running
   * experiment (and so add to the provider's total concurrency).
   */
  llmMaxConcurrentDebriefRequests: parseIntEnv(process.env.LLM_MAX_CONCURRENT_DEBRIEF_REQUESTS, 2),
  /** PORT is what most PaaS platforms inject; GUI_PORT is the local-dev override. */
  port: parseIntEnv(process.env.PORT ?? process.env.GUI_PORT, 3939),
  /** Loopback by default — a plain `npm start` should never be reachable from the network (see resolveListener). */
  host: listener.host,
  /** GUI_HOST / HOST was set (not a default). */
  hostExplicit: listener.hostExplicit,
  /** The hosting platform, when detected. */
  platform: listener.platform,
  /** The platform's generated public domain (Railway), if any. */
  publicDomain: listener.publicDomain,
  /**
   * Host names the operator UI answers to besides loopback (DNS-rebinding guard):
   * GUI_ALLOWED_HOSTS, plus the platform's generated public domain.
   */
  allowedHosts: listener.allowedHosts,
  /**
   * When set, the operator UI and API require it (HTTP Basic auth: any user
   * name, this as the password; or "Authorization: Bearer <token>"). Unset =
   * no authentication — fine on loopback, never on a public host.
   */
  operatorToken: process.env.OPERATOR_TOKEN || undefined,
  /**
   * External Room API (docs/external-room-api.md): a separate listener that
   * serves only /api/external/*, so the operator UI can stay on loopback.
   * Disabled unless a token is set. The token is plain bearer auth: put TLS
   * (a reverse proxy) or a private network in front of it for remote consumers.
   */
  externalApi: {
    token: process.env.EXTERNAL_API_TOKEN || undefined,
    port: parseIntEnv(process.env.EXTERNAL_API_PORT, 3940),
    host: process.env.EXTERNAL_API_HOST || "127.0.0.1",
    /**
     * "separate" (default): its own listener (port/host above). "main": served on the
     * operator listener under /api/external/* instead — for platforms that expose one
     * port per service. Its own bearer token applies either way; the operator token does not.
     */
    listener: process.env.EXTERNAL_API_LISTENER === "main" ? ("main" as const) : ("separate" as const),
    /** Default-deny: only these scenarios (built-in ids or library scenario ids) can be started externally. */
    scenarios: (process.env.EXTERNAL_SCENARIOS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  },
};
