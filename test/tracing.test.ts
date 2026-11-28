import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SpanStatusCode, trace } from "@opentelemetry/api";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider, type ReadableSpan } from "@opentelemetry/sdk-trace";
import { ApiError } from "../src/errors.js";
import { AnthropicUpstream } from "../src/proxy/upstream.js";
import { SelfHostedUpstream } from "../src/proxy/selfHosted.js";
import { authed, FakeUpstream, makeApp, readSse, signIn, textReply, turnBody } from "./helpers.js";

const exporter = new InMemorySpanExporter();

beforeAll(() => {
  trace.setGlobalTracerProvider(new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] }));
});
beforeEach(() => exporter.reset());

const turn = (app: ReturnType<typeof makeApp>["app"], token: string, body: unknown) =>
  app.request("/v1/agent/turn", { method: "POST", headers: authed(token), body: JSON.stringify(body) });

const spans = () => exporter.getFinishedSpans();
const agentSpan = () => spans().find((s) => s.attributes["openinference.span.kind"] === "AGENT")!;
const llmSpans = () => spans().filter((s) => s.attributes["openinference.span.kind"] === "LLM");
const parentId = (s: ReadableSpan) => s.parentSpanContext?.spanId;

describe("turn traces", () => {
  it("traces a Claude turn as an agent span with one model call under it", async () => {
    const { app } = makeApp();
    const s = await signIn(app);
    const body = turnBody();
    await readSse(await turn(app, s.accessToken, body));

    const root = agentSpan();
    expect(root.name).toBe("turn change");
    expect(root.attributes).toMatchObject({
      "session.id": body.runId,
      "gen_ai.conversation.id": "thread-1",
      "keel.task_type": "change",
      "keel.turn_index": 0,
      "keel.route.reason": "self_hosted_off",
      "keel.route.served_by": "anthropic",
      "keel.route.attempts": 1,
      "keel.tokens.output": 200,
    });
    // Tokens and cost only on the model call, so Phoenix doesn't count them twice.
    expect(root.attributes["llm.token_count.completion"]).toBeUndefined();
    expect(JSON.parse(String(root.attributes.metadata))).toMatchObject({ task_type: "change", route_reason: "self_hosted_off" });

    const [llm] = llmSpans();
    expect(llmSpans()).toHaveLength(1);
    expect(parentId(llm!)).toBe(root.spanContext().spanId);
    expect(llm!.spanContext().traceId).toBe(root.spanContext().traceId);
    expect(llm!.attributes).toMatchObject({
      "gen_ai.provider.name": "anthropic",
      "keel.attempt.outcome": "ok",
      "gen_ai.usage.output_tokens": 200,
    });
    expect(llm!.attributes["llm.cost.total"]).toBeGreaterThan(0);
  });

  it("shows a failed self-hosted attempt before the Claude one that served the turn", async () => {
    const selfHosted = new FakeUpstream();
    selfHosted.failWith = new ApiError(503, "upstream_unavailable", "down");
    const { app } = makeApp({ selfHosted });
    const s = await signIn(app);
    await readSse(await turn(app, s.accessToken, turnBody()));

    const [first, second] = llmSpans().sort((a, b) => Number(a.attributes["keel.attempt"]) - Number(b.attributes["keel.attempt"]));
    expect(first!.attributes).toMatchObject({ "gen_ai.provider.name": "vllm", "error.type": "upstream_unavailable", "keel.attempt.outcome": "error" });
    expect(first!.status.code).toBe(SpanStatusCode.ERROR);
    expect(second!.attributes).toMatchObject({ "gen_ai.provider.name": "anthropic", "keel.attempt.outcome": "ok" });
    expect(agentSpan().attributes).toMatchObject({ "keel.route.reason": "self_hosted_error", "keel.route.attempts": 2, "keel.route.served_by": "anthropic" });
    // Phoenix's Sessions view shows these as the turn's human and AI messages.
    expect(agentSpan().attributes["input.value"]).toBe("change, turn 0 · Qwen failed, Claude took over");
    expect(agentSpan().attributes["output.value"]).toMatch(/^claude-[a-z0-9-]+ · end_turn · \$\d+\.\d{4} · \d+\.\ds · 2 attempts$/);
  });

  it("records a self-hosted turn as served by vLLM", async () => {
    const selfHosted = new FakeUpstream();
    selfHosted.events = textReply("Hi", { input: 1000, output: 200 });
    const { app } = makeApp({ selfHosted });
    const s = await signIn(app);
    await readSse(await turn(app, s.accessToken, turnBody()));
    expect(agentSpan().attributes).toMatchObject({ "keel.route.reason": "self_hosted_first", "keel.route.served_by": "vllm" });
  });

  it("ends the span with the error code when a turn is refused", async () => {
    const { app } = makeApp();
    const s = await signIn(app);
    const res = await turn(app, s.accessToken, { ...turnBody(), taskType: "nope" });
    expect(res.status).toBe(400);
    const root = agentSpan();
    expect(root.attributes["error.type"]).toBe("invalid_request");
    expect(root.attributes["output.value"]).toBe("Not served: invalid_request");
    expect(root.status.code).toBe(SpanStatusCode.ERROR);
    expect(llmSpans()).toHaveLength(0);
  });

  it("never puts the prompt or the reply in a span", async () => {
    const { app } = makeApp();
    const s = await signIn(app);
    await readSse(await turn(app, s.accessToken, turnBody()));
    const text = JSON.stringify(spans().map((sp) => sp.attributes));
    expect(text).not.toContain("Add a 5mm fillet");
    expect(text).not.toContain("You are Keel");
    expect(text).not.toContain("Hello");
    expect(text).not.toContain("proj-1");
  });

  it("keeps the Anthropic SDK's own spans off, so tokens and cost aren't counted twice", () => {
    for (const u of [new AnthropicUpstream("sk-test"), new SelfHostedUpstream("https://vllm.example", "t")]) {
      const client = (u as unknown as { client: { _tracer: unknown } }).client;
      expect(client._tracer).toBeUndefined();
    }
  });
});
