import type { ConfigDoc, TaskProfile } from "./schema.js";

const opus = (p: Pick<TaskProfile, "effort" | "maxOutputTokens" | "taskBudgetTokens">): TaskProfile => ({
  model: "claude-opus-5-5",
  thinkingUpdates: true,
  refusalFallback: true,
  mode: "live",
  ...p,
});

const sonnet = (p: Pick<TaskProfile, "effort" | "maxOutputTokens" | "taskBudgetTokens">): TaskProfile => ({
  model: "claude-sonnet-5-5",
  thinkingUpdates: true,
  refusalFallback: true,
  mode: "live",
  ...p,
});

/** Haiku 5.5 has no "updates" thinking display and no server-side refusal fallback. */
const haiku = (p: Pick<TaskProfile, "effort" | "maxOutputTokens" | "taskBudgetTokens">): TaskProfile => ({
  model: "claude-haiku-5-5",
  thinkingUpdates: false,
  refusalFallback: false,
  mode: "live",
  ...p,
});

/**
 * Qwen3.8-27B (FP8) on vLLM. Effort and budgets don't apply there; on a
 * self-hosted profile `thinkingUpdates` switches the model's thinking on.
 * Edits need it to follow propose_changes; chat is fast without it.
 */
const SELF_MODEL = "self:Qwen/Qwen3.8-27B-FP8";
const self = (maxOutputTokens: number, thinking: boolean): TaskProfile => ({
  model: SELF_MODEL,
  effort: "high",
  maxOutputTokens,
  taskBudgetTokens: null,
  thinkingUpdates: thinking,
  refusalFallback: false,
  mode: "live",
});

/**
 * Starting config from the spec's task profile table. The live config is the
 * newest row in `config_versions`; this is used only until one is published
 * (`npm run config -- publish`).
 */
export const DEFAULT_CONFIG: ConfigDoc = {
  taskProfiles: {
    ask: opus({ effort: "low", maxOutputTokens: 8_000, taskBudgetTokens: 20_000 }),
    explain_more: opus({ effort: "low", maxOutputTokens: 8_000, taskBudgetTokens: 20_000 }),
    change: opus({ effort: "medium", maxOutputTokens: 32_000, taskBudgetTokens: 60_000 }),
    review: opus({ effort: "medium", maxOutputTokens: 32_000, taskBudgetTokens: 60_000 }),
    fix: opus({ effort: "medium", maxOutputTokens: 32_000, taskBudgetTokens: 60_000 }),
    advise: opus({ effort: "high", maxOutputTokens: 64_000, taskBudgetTokens: 120_000 }),
    plan: opus({ effort: "high", maxOutputTokens: 64_000, taskBudgetTokens: 120_000 }),
    retry_high: opus({ effort: "high", maxOutputTokens: 32_000, taskBudgetTokens: 60_000 }),
    overnight_review: { ...opus({ effort: "high", maxOutputTokens: 64_000, taskBudgetTokens: null }), mode: "batch" },
    chore: {
      model: "claude-haiku-5-5",
      effort: "low",
      maxOutputTokens: 1_000,
      taskBudgetTokens: null,
      thinkingUpdates: false,
      refusalFallback: false, // Haiku has no server-side fallback
      mode: "live",
    },
    // Routing (Nov 28). Used only by app builds that send them; the Claude
    // profile here is what serves the cheap tier while the GPU is off.
    auto: haiku({ effort: "medium", maxOutputTokens: 32_000, taskBudgetTokens: 60_000 }),
    build: sonnet({ effort: "low", maxOutputTokens: 32_000, taskBudgetTokens: 60_000 }),
    // Summarizing a long chat into one structured note, like Claude Code's compaction.
    compact: haiku({ effort: "low", maxOutputTokens: 8_000, taskBudgetTokens: null }),
  },
  // USD per million tokens. Cache writes: 1.25x input (5 minute), 2x input (1 hour).
  // Fallback models are listed so a fallback-served turn is priced correctly.
  // Haiku 5.5 prices are its up-to-100K-token tier; check against Anthropic's pricing page.
  prices: {
    "claude-opus-5-5": { input: 4, output: 20, cacheWrite5m: 5, cacheWrite1h: 8, cacheRead: 0.2 },
    "claude-opus-5": { input: 5, output: 25, cacheWrite5m: 6.25, cacheWrite1h: 10, cacheRead: 0.5 },
    "claude-opus-4-8": { input: 5, output: 25, cacheWrite5m: 6.25, cacheWrite1h: 10, cacheRead: 0.5 },
    "claude-sonnet-5-5": { input: 2, output: 10, cacheWrite5m: 2.5, cacheWrite1h: 4, cacheRead: 0.1 },
    "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheWrite5m: 0.125, cacheWrite1h: 0.2, cacheRead: 0.01 },
    // Our own GPU, so not a per-token bill. Charged like Haiku to keep credits meaningful.
    [SELF_MODEL]: { input: 0.1, output: 0.5, cacheWrite5m: 0.1, cacheWrite1h: 0.1, cacheRead: 0.01 },
  },
  // AI spec > Spec 8 (Nov 1): Pro is $39 a month or $390 a year (prices live in
  // Stripe) with 2,000 credits. "beta" and "internal" are hand-assigned and
  // never changed by Stripe.
  plans: {
    free: { name: "Free", tier: "free", monthlyCredits: 0 },
    pro: { name: "Keel Pro", tier: "pro", monthlyCredits: 2_000 },
    beta: { name: "Private beta", tier: "pro", monthlyCredits: 2_000 },
    internal: { name: "Internal", tier: "pro", monthlyCredits: 150_000 },
  },
  toolAllowlist: {},
  limits: {
    // The app keeps a task to about 15 turns (reads, a checklist, a read-back);
    // the cost cap below still bounds a run.
    maxTurnsPerRun: 16,
    maxCostPerRunMicros: 1_000_000,
    maxCacheBreakpoints: 4,
    maxImages: 3,
    maxBodyBytes: 2 * 1024 * 1024,
    allowanceWarningRatio: 0.8,
    turnsPerMinute: 30,
    concurrentRuns: 3,
    signInsPerHourPerIp: 10,
  },
  // One credit is 1/150 of a dollar of model cost.
  credits: { perDollar: 150 },
  // 15-day trial with 1,000 credits (Pro prorated); packs of 1,000 for $10 that last 12 months.
  billing: { trialDays: 0, trialCredits: 1_000, starterCredits: 300, pack: { credits: 1_000, validMonths: 12 } },
  minAppVersion: "0.0.0",
  features: {},
  enforceToolAllowlist: false,
  // STEP models for standard and bought-in parts. GitHub and GitLab hold open
  // libraries (FreeCAD's parts library, KiCad's 3D models) whose files anyone
  // can fetch; the rest are catalogues that need a sign-in, so only their pages.
  stepSearch: {
    enabled: true,
    sites: [
      { host: "github.com", name: "GitHub", direct: true },
      { host: "raw.githubusercontent.com", name: "GitHub", direct: true },
      { host: "gitlab.com", name: "GitLab", direct: true },
      { host: "traceparts.com", name: "TraceParts", direct: false },
      { host: "grabcad.com", name: "GrabCAD", direct: false },
      { host: "3dcontentcentral.com", name: "3D ContentCentral", direct: false },
      { host: "mcmaster.com", name: "McMaster-Carr", direct: false },
      { host: "misumi-ec.com", name: "MISUMI", direct: false },
    ],
    searchesPerHour: 60,
  },
  // Primary model for every live task type once SELF_HOSTED_BASE_URL is set;
  // Claude (taskProfiles above) is the fallback. 64K context on the server.
  selfHosted: {
    enabled: true,
    taskProfiles: {
      ask: self(8_000, false),
      explain_more: self(8_000, false),
      // Edits, typed requests and part builds think before they act: with it
      // off, multi-part asks were done by half and replies claimed changes
      // the card didn't make. The output cap is raised so thinking can't
      // crowd out the tool call.
      change: self(24_000, true),
      review: self(16_000, true),
      fix: self(16_000, true),
      advise: self(16_000, true),
      plan: self(16_000, true),
      retry_high: self(16_000, true),
      chore: self(1_000, false),
      auto: self(24_000, true),
      build: self(24_000, true),
      compact: self(8_000, false),
    },
  },
  // Tiered routing (Keel AI Routing guide). Off until the app sends tiers and
  // a config with these switched on is published.
  routing: {
    tiers: false,
    ladder: false,
    cacheOrder: false,
    mid: { model: "claude-sonnet-5-5", effort: "medium" },
    top: { model: "claude-opus-5-5", effort: "high" },
    floors: {},
    selfHostedCooldownSeconds: 60,
  },
};
