import { context, SpanStatusCode, trace, type Attributes, type Span } from "@opentelemetry/api";
import { BatchSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { SELF_HOSTED_PREFIX } from "../config/schema.js";
import type { PricedUsage } from "../proxy/usage.js";

/**
 * Traces of agent turns, for Arize Phoenix (or any OTLP backend: Langfuse
 * takes the same spans).
 *
 * One trace per turn: an AGENT span for the turn, with one LLM span for each
 * model the server tried (a self-hosted attempt that failed, then Claude).
 * Turns of one task share `session.id` (the run id), which Phoenix's
 * Sessions view groups on.
 *
 * Attributes follow OpenInference (what Phoenix renders) and the OpenTelemetry
 * GenAI conventions (`gen_ai.*`, portable to other backends), plus Keel's own
 * `keel.*` routing fields. Like the logger, spans carry ids, counts, models and
 * timings only: never prompts, replies, tool inputs or the app's project id.
 *
 * Without a provider registered (tracing off, or in tests that don't install
 * one) every call here is a no-op.
 */

const TRACER = "flowcad-server";
const tracer = () => trace.getTracer(TRACER);

export interface TracingOptions {
  /** Phoenix's base URL, e.g. http://phoenix.railway.internal:6006. Spans go to <url>/v1/traces. */
  endpoint: string;
  /** Phoenix's system API key, when its auth is on. */
  apiKey?: string;
  /** Phoenix project the spans land in. */
  projectName: string;
  environment: string;
}

/** Registers the global tracer provider. Returns it so shutdown can flush. */
export function startTracing(opts: TracingOptions): TracerProvider {
  const exporter = new OTLPTraceExporter({
    url: `${opts.endpoint.replace(/\/$/, "")}/v1/traces`,
    headers: opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {},
  });
  const provider = new TracerProvider({
    resource: resourceFromAttributes({
      "service.name": TRACER,
      "deployment.environment.name": opts.environment,
      // Phoenix files spans under this project.
      "openinference.project.name": opts.projectName,
    }),
    spanProcessors: [new BatchSpanProcessor({ exporter })],
  });
  trace.setGlobalTracerProvider(provider);
  return provider;
}

/** Why a turn went to the model it went to. */
export type RouteReason =
  /** Tiered routing sent it straight to the mid or top tier's Claude model. */
  | "tier_mid"
  | "tier_top"
  /** The self-hosted model was tried first. */
  | "self_hosted_first"
  /** The self-hosted model was tried and could not start the turn; Claude served it. */
  | "self_hosted_error"
  /** The self-hosted model failed recently and is in its cooldown. */
  | "cooldown_skip"
  /** No self-hosted model is configured on this server. */
  | "self_hosted_off"
  /** It is configured, but off for this plan or task type in the config. */
  | "self_hosted_not_live";

export interface TurnStart {
  accountId: string;
  runId: string;
  threadId: string;
  turnIndex: number;
  taskType: string;
  kind: "turn" | "keepwarm";
}

export interface RouteInfo {
  reason: RouteReason;
  tierRequested: string | null;
  tier: string | null;
  escalatedFrom: string | null;
  configVersion: number;
  projectHash: string;
}

export interface TurnEnd {
  model: string;
  priced: PricedUsage;
  stopReason: string | null;
  toolCalled: string | null;
  latencyMs: number;
  firstTokenMs: number | null;
  attempts: number;
}

const providerOf = (model: string) => (model.startsWith(SELF_HOSTED_PREFIX) ? "vllm" : "anthropic");
const usd = (micros: number) => micros / 1e6;

/** OpenInference and GenAI token attributes for a priced usage block. */
function usageAttributes(p: PricedUsage): Attributes {
  const cacheWrite = p.cacheWrite5mTokens + p.cacheWrite1hTokens;
  const prompt = p.inputTokens + cacheWrite + p.cacheReadTokens;
  return {
    "llm.token_count.prompt": prompt,
    "llm.token_count.completion": p.outputTokens,
    "llm.token_count.total": prompt + p.outputTokens,
    "llm.token_count.prompt_details.cache_read": p.cacheReadTokens,
    "llm.token_count.prompt_details.cache_write": cacheWrite,
    "llm.cost.total": usd(p.costMicros),
    "gen_ai.usage.input_tokens": prompt,
    "gen_ai.usage.output_tokens": p.outputTokens,
    "gen_ai.usage.cache_read.input_tokens": p.cacheReadTokens,
    "gen_ai.usage.cache_creation.input_tokens": cacheWrite,
  };
}

/** How each route reads in a turn's one-line summary. */
const ROUTE_TEXT: Record<RouteReason, string> = {
  tier_mid: "mid tier, straight to Claude",
  tier_top: "top tier, straight to Claude",
  self_hosted_first: "Qwen first",
  self_hosted_error: "Qwen failed, Claude took over",
  cooldown_skip: "Qwen cooling down, sent to Claude",
  self_hosted_off: "no Qwen configured, sent to Claude",
  self_hosted_not_live: "Qwen off for this task, sent to Claude",
};

/** One model call inside a turn. */
export class AttemptSpan {
  private ended = false;
  constructor(readonly span: Span) {}

  /** The model could not start the turn (or failed while streaming). */
  failed(code: string) {
    if (this.ended) return;
    this.ended = true;
    this.span.setAttributes({ "keel.attempt.outcome": "error", "error.type": code });
    this.span.setStatus({ code: SpanStatusCode.ERROR, message: code });
    this.span.end();
  }

  firstToken() {
    this.span.addEvent("first_token");
  }

  succeeded(end: Pick<TurnEnd, "priced" | "stopReason" | "toolCalled" | "model">) {
    if (this.ended) return;
    this.ended = true;
    const responseModel = end.priced.servedModel ?? end.model;
    this.span.setAttributes({
      ...usageAttributes(end.priced),
      "keel.attempt.outcome": "ok",
      "gen_ai.response.model": responseModel,
      // Anthropic's server-side fallback served this turn on another model.
      ...(end.priced.servedModel ? { "keel.served_model": end.priced.servedModel } : {}),
      ...(end.stopReason ? { "gen_ai.response.finish_reasons": [end.stopReason] } : {}),
      ...(end.toolCalled ? { "keel.tool_called": end.toolCalled } : {}),
    });
    this.span.end();
  }
}

/** The span of one agent turn, from admission to the last byte. */
export class TurnTrace {
  readonly span: Span;
  private attempts = 0;
  private ended = false;
  private meta: Record<string, string | number | boolean> = {};
  private taskType = "";
  private turnIndex = 0;
  private route: RouteInfo | null = null;

  constructor(kind: TurnStart["kind"]) {
    this.span = tracer().startSpan(kind, {
      attributes: {
        "openinference.span.kind": "AGENT",
        "gen_ai.operation.name": "invoke_agent",
        "gen_ai.agent.name": "keel",
        "keel.kind": kind,
      },
    });
  }

  /** Names the turn once its body has been read. */
  identify(start: TurnStart) {
    this.span.updateName(`${start.kind} ${start.taskType}`);
    this.span.setAttributes({
      "session.id": start.runId,
      "user.id": start.accountId,
      "gen_ai.conversation.id": start.threadId,
      "keel.task_type": start.taskType,
      "keel.run_id": start.runId,
      "keel.thread_id": start.threadId,
      "keel.turn_index": start.turnIndex,
    });
    this.addMeta({ task_type: start.taskType, run_id: start.runId, turn_index: start.turnIndex });
    this.taskType = start.taskType;
    this.turnIndex = start.turnIndex;
  }

  /**
   * Phoenix's Sessions view shows a turn's `input.value` and `output.value` as
   * the human and AI messages. Keel never sends prompts or replies, so these
   * are one-line summaries of what was asked for and what answered.
   */
  private summarize(key: "input" | "output", parts: (string | null | false)[]) {
    this.span.setAttributes({ [`${key}.value`]: parts.filter(Boolean).join(" · "), [`${key}.mime_type`]: "text/plain" });
  }

  private summarizeInput(route: RouteInfo) {
    const asked = route.tierRequested && route.tierRequested !== route.tier ? ` (asked for ${route.tierRequested})` : "";
    this.summarize("input", [
      `${this.taskType}, turn ${this.turnIndex}`,
      route.tier && `${route.tier} tier${asked}`,
      route.escalatedFrom && `moved up from ${route.escalatedFrom}`,
      ROUTE_TEXT[route.reason],
    ]);
  }

  /** Phoenix shows `metadata` as a column and filters on its keys (metadata['route_reason'] == 'cooldown_skip'). */
  private addMeta(fields: Record<string, string | number | boolean | null | undefined>) {
    for (const [k, v] of Object.entries(fields)) if (v !== null && v !== undefined) this.meta[k] = v;
    this.span.setAttribute("metadata", JSON.stringify(this.meta));
  }

  /** Records how the server routed the turn, once it knows. */
  routed(route: RouteInfo) {
    this.span.setAttributes({
      "keel.route.reason": route.reason,
      "keel.config_version": route.configVersion,
      "keel.project_hash": route.projectHash,
      ...(route.tierRequested ? { "keel.tier.requested": route.tierRequested } : {}),
      ...(route.tier ? { "keel.tier": route.tier } : {}),
      ...(route.tier && route.tierRequested && route.tier !== route.tierRequested ? { "keel.tier.floor_raised": true } : {}),
      ...(route.escalatedFrom ? { "keel.escalated_from": route.escalatedFrom } : {}),
    });
    this.addMeta({ route_reason: route.reason, tier: route.tier, escalated_from: route.escalatedFrom });
    this.route = route;
    this.summarizeInput(route);
  }

  /** Changes the route reason, e.g. when the self-hosted model fails and Claude takes over. */
  rerouted(reason: RouteReason) {
    this.span.setAttribute("keel.route.reason", reason);
    this.addMeta({ route_reason: reason });
    if (this.route) {
      this.route = { ...this.route, reason };
      this.summarizeInput(this.route);
    }
  }

  /** Starts the span of one model call, a child of this turn. */
  attempt(model: string, params: { maxOutputTokens?: number; effort?: string }): AttemptSpan {
    this.attempts += 1;
    const parent = trace.setSpan(context.active(), this.span);
    const provider = providerOf(model);
    const span = tracer().startSpan(
      `chat ${model}`,
      {
        attributes: {
          "openinference.span.kind": "LLM",
          "gen_ai.operation.name": "chat",
          "gen_ai.provider.name": provider,
          "gen_ai.request.model": model,
          "llm.provider": provider,
          "llm.system": provider === "vllm" ? "qwen" : "anthropic",
          "llm.model_name": model,
          "llm.invocation_parameters": JSON.stringify(params),
          "keel.attempt": this.attempts,
        },
      },
      parent,
    );
    return new AttemptSpan(span);
  }

  /** Ends the turn with what it served and cost. */
  finished(end: TurnEnd) {
    if (this.ended) return;
    this.ended = true;
    const responseModel = end.priced.servedModel ?? end.model;
    const p = end.priced;
    // Tokens and cost go on the model-call spans only: Phoenix adds them up
    // across a trace, so putting them here too would count them twice.
    this.span.setAttributes({
      "keel.served_model": responseModel,
      "keel.tokens.input": p.inputTokens,
      "keel.tokens.cache_read": p.cacheReadTokens,
      "keel.tokens.cache_write": p.cacheWrite5mTokens + p.cacheWrite1hTokens,
      "keel.tokens.output": p.outputTokens,
      "keel.route.served_by": providerOf(end.model),
      "keel.route.attempts": end.attempts,
      "keel.cost_micros": end.priced.costMicros,
      "keel.latency_ms": end.latencyMs,
      ...(end.firstTokenMs !== null ? { "keel.first_token_ms": end.firstTokenMs } : {}),
      ...(end.stopReason ? { "keel.stop_reason": end.stopReason } : {}),
      ...(end.toolCalled ? { "keel.tool_called": end.toolCalled } : {}),
    });
    this.addMeta({ served_model: responseModel, stop_reason: end.stopReason, cost_usd: usd(end.priced.costMicros) });
    this.summarize("output", [
      responseModel,
      end.toolCalled ? `called ${end.toolCalled}` : end.stopReason,
      "$" + usd(end.priced.costMicros).toFixed(4),
      `${(end.latencyMs / 1000).toFixed(1)}s`,
      end.attempts > 1 && `${end.attempts} attempts`,
    ]);
    if (end.stopReason === "upstream_error") this.span.setStatus({ code: SpanStatusCode.ERROR, message: "upstream_error" });
    this.span.end();
  }

  /** Ends the span without exporting anything worth reading (a keepwarm that had nothing to do). */
  drop() {
    if (this.ended) return;
    this.ended = true;
    this.span.setAttribute("keel.dropped", true);
    this.span.end();
  }

  /** Ends the turn when it was refused or failed before streaming (credits, rate limit, upstream down). */
  failed(err: unknown) {
    if (this.ended) return;
    this.ended = true;
    const code = typeof err === "object" && err && "code" in err && typeof err.code === "string" ? err.code : "internal_error";
    this.span.setAttributes({ "error.type": code });
    this.addMeta({ error: code });
    this.summarize("output", [`Not served: ${code}`]);
    this.span.setStatus({ code: SpanStatusCode.ERROR, message: code });
    this.span.end();
  }
}
