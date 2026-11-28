import { serve } from "@hono/node-server";
import { loadEnv } from "./env.js";
import { connect, migrate } from "./db/index.js";
import { createApp } from "./app.js";
import { appleVerifier } from "./auth/apple.js";
import { attestationDisabled, attestationNotImplemented } from "./auth/attest.js";
import { AccessTokens } from "./auth/tokens.js";
import { ConfigStore } from "./config/store.js";
import { AnthropicUpstream } from "./proxy/upstream.js";
import { SelfHostedUpstream } from "./proxy/selfHosted.js";
import { ConfigPlanProvider } from "./billing/plans.js";
import { log } from "./logger.js";
import { EmailCodes } from "./auth/emailCodes.js";
import { consoleMailer, disabledMailer, ResendMailer } from "./auth/mailer.js";
import { StripeGateway } from "./billing/stripe.js";
import { BraveSearch, CombinedSearch, GitHubStepSearch, SearxngSearch, type SearchProvider } from "./search/provider.js";

import { PostgresBlobStore, S3BlobStore } from "./storage/blobStore.js";

import { WorkOSProvider } from "./auth/sso.js";
import { startTracing } from "./telemetry/tracing.js";


const env = loadEnv();
const tracing = env.PHOENIX_COLLECTOR_ENDPOINT
  ? startTracing({
      endpoint: env.PHOENIX_COLLECTOR_ENDPOINT,
      apiKey: env.PHOENIX_API_KEY,
      projectName: env.PHOENIX_PROJECT_NAME,
      environment: env.NODE_ENV,
    })
  : null;
if (tracing) log.info("tracing", { endpoint: env.PHOENIX_COLLECTOR_ENDPOINT, project: env.PHOENIX_PROJECT_NAME });
else log.warn("tracing_disabled", { reason: "PHOENIX_COLLECTOR_ENDPOINT not set" });
const sql = connect(env.DATABASE_URL);

// Migrate on boot so the schema never depends on the host running a
// pre-deploy step. A failure stops the process, so the deploy fails visibly.
try {
  const ran = await migrate(sql);
  log.info("migrations", { applied: ran.join(",") || "none" });
} catch (err) {
  log.error("migration_failed", { err: (err as Error).message });
  process.exit(1);
}

const billing =
  env.STRIPE_SECRET_KEY && env.STRIPE_WEBHOOK_SECRET
    ? new StripeGateway({
        secretKey: env.STRIPE_SECRET_KEY,
        webhookSecret: env.STRIPE_WEBHOOK_SECRET,
        prices: { month: env.STRIPE_PRICE_MONTH, year: env.STRIPE_PRICE_YEAR },
        packPrice: env.STRIPE_PRICE_PACK ?? null,
        automaticTax: env.STRIPE_AUTOMATIC_TAX === "true",
      })
    : null;
if (!env.WORKOS_API_KEY || !env.WORKOS_CLIENT_ID) log.warn("sso_disabled", { reason: "WORKOS_API_KEY or WORKOS_CLIENT_ID not set" });
if (!billing) log.warn("billing_disabled", { reason: "STRIPE_SECRET_KEY or STRIPE_WEBHOOK_SECRET not set" });

const app = createApp({
  sql,
  apple: appleVerifier(env.APPLE_CLIENT_ID),
  attestation: env.APP_ATTEST_MODE === "enforce" ? attestationNotImplemented : attestationDisabled,
  accessTokens: new AccessTokens(env.ACCESS_TOKEN_SECRET),
  config: new ConfigStore(sql, undefined, {
    routingTiers: env.ROUTING_TIERS === undefined ? undefined : env.ROUTING_TIERS === "true",
  }),
  upstream: new AnthropicUpstream(env.ANTHROPIC_API_KEY),
  selfHosted: env.SELF_HOSTED_BASE_URL ? new SelfHostedUpstream(env.SELF_HOSTED_BASE_URL, env.SELF_HOSTED_TOKEN) : null,
  plans: new ConfigPlanProvider(sql),
  projectHashSalt: env.PROJECT_HASH_SALT,
  emailCodes: new EmailCodes(sql, env.ACCESS_TOKEN_SECRET),
  mailer: env.RESEND_API_KEY
    ? new ResendMailer(env.RESEND_API_KEY, env.EMAIL_FROM)
    : env.NODE_ENV === "production"
      ? disabledMailer
      : consoleMailer,
  billing,
  sso: env.WORKOS_API_KEY && env.WORKOS_CLIENT_ID ? new WorkOSProvider(env.WORKOS_API_KEY, env.WORKOS_CLIENT_ID) : null,
  ssoAppCallback: env.SSO_APP_CALLBACK,
  publicBaseUrl: env.PUBLIC_BASE_URL.replace(/\/$/, ""),
  search: searchProvider(),
  blobs: env.S3_BUCKET
    ? new S3BlobStore({
        bucket: env.S3_BUCKET,
        region: env.S3_REGION,
        endpoint: env.S3_ENDPOINT,
        accessKeyId: env.S3_ACCESS_KEY_ID!,
        secretAccessKey: env.S3_SECRET_ACCESS_KEY!,
      })
    : new PostgresBlobStore(sql),
  storage: { quotaBytes: env.STORAGE_QUOTA_BYTES, maxBlobBytes: env.BLOB_MAX_BYTES },
});

function searchProvider(): SearchProvider | null {
  const web = env.SEARXNG_URL ? new SearxngSearch(env.SEARXNG_URL) : env.BRAVE_SEARCH_API_KEY ? new BraveSearch(env.BRAVE_SEARCH_API_KEY) : null;
  // GitHub first: its hits are files Keel can import straight away.
  const providers = [env.GITHUB_SEARCH_TOKEN ? new GitHubStepSearch(env.GITHUB_SEARCH_TOKEN) : null, web].filter((p) => p !== null);
  if (providers.length === 0) {
    log.warn("search_disabled", { reason: "SEARXNG_URL, BRAVE_SEARCH_API_KEY and GITHUB_SEARCH_TOKEN not set" });
    return null;
  }
  return providers.length === 1 ? providers[0]! : new CombinedSearch(providers);
}

const server = serve({ fetch: app.fetch, port: env.PORT, hostname: "0.0.0.0" }, (info) =>
  log.info("listening", { port: info.port }),
);

// Railway sends SIGTERM when a deploy replaces this instance. Stop taking new
// connections and give streams in flight time to finish (railway.json sets
// drainingSeconds to 300).
let closing = false;
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    if (closing) return;
    closing = true;
    log.info("shutting_down", { signal: sig });
    server.close(async () => {
      // Sends the spans still queued, so the last turns before a deploy aren't lost.
      await tracing?.shutdown().catch(() => {});
      await sql.end({ timeout: 5 });
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 290_000).unref();
  });
}
