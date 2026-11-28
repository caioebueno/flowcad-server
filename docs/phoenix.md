# Tracing agent turns with Arize Phoenix

Every agent turn is sent to a self-hosted [Arize Phoenix](https://github.com/Arize-ai/phoenix)
as an OpenTelemetry trace, so you can see which model served each turn, why the server
routed it there, what it cost and how long it took. Tracing is off until
`PHOENIX_COLLECTOR_ENDPOINT` is set, and the server works the same without it.

The `usage_ledger` table stays the record for billing. Traces are for looking into
single runs and spotting patterns; a dropped trace never changes what anyone is charged.

## What a trace shows

One trace per `/turn` (and per `/keepwarm` that writes Claude's cache):

```
turn change                       AGENT  route reason, tier, attempts, served model, cost, latency
├── chat self:Qwen/...            LLM    error.type = upstream_unavailable   (only when Qwen was tried)
└── chat claude-haiku-5-5         LLM    tokens, cache tokens, cost, finish reason, first_token event
```

Turns of one task share `session.id` = the run id, so Phoenix's **Sessions** tab shows a
whole task, turn by turn.

The fields to filter on:

| Attribute | Values |
|---|---|
| `keel.route.reason` | `self_hosted_first`, `self_hosted_error` (Qwen failed, Claude served it), `cooldown_skip` (Qwen failed recently), `self_hosted_off`, `self_hosted_not_live` (off for this plan or task type), `tier_mid`, `tier_top` |
| `keel.route.served_by` | `vllm` or `anthropic` |
| `keel.route.attempts` | `1`, or `2` when Qwen failed first |
| `keel.tier`, `keel.tier.requested`, `keel.tier.floor_raised` | the ladder rung, what the app asked for, and whether a floor raised it |
| `keel.escalated_from` | the tier a moved-up run came from |
| `keel.task_type`, `keel.run_id`, `keel.turn_index`, `keel.config_version` | |
| `keel.served_model` | the model that actually answered, including Anthropic's server-side fallback |
| `error.type` | the error code of a failed attempt or a refused turn (`credits_exhausted`, `rate_limited`, `invalid_request`, ...) |

The same keys are in each turn's `metadata`, which Phoenix filters with, for example,
`metadata['route_reason'] == 'self_hosted_error'`.

Spans follow OpenInference (what Phoenix reads) and the OpenTelemetry GenAI
conventions (`gen_ai.*`), so another OTLP backend such as Langfuse can read the same
traces by changing the endpoint.

Like the logs, traces never carry prompts, replies, tool inputs or the app's project id:
only ids, the project hash, models, counts, costs and timings.

## Deploying Phoenix on Railway

1. **Database.** In the Railway project's Postgres, create a database for Phoenix, so its
   tables stay apart from Keel's:
   ```sql
   create database phoenix;
   ```
2. **Service.** Add a service from the Docker image `arizephoenix/phoenix`, pinned to a
   version tag from Docker Hub rather than `latest`. Set its variables:
   - `PHOENIX_SQL_DATABASE_URL` = the Postgres URL with `/phoenix` as the database,
     for example `postgresql://${{Postgres.PGUSER}}:${{Postgres.PGPASSWORD}}@${{Postgres.RAILWAY_PRIVATE_DOMAIN}}:5432/phoenix`
   - `PHOENIX_ENABLE_AUTH` = `true`
   - `PHOENIX_SECRET` = a random string of at least 32 characters
   - `PHOENIX_TELEMETRY_ENABLED` = `false`
   - `PHOENIX_PORT` = `6006`
   - `PHOENIX_DEFAULT_RETENTION_POLICY_DAYS` = `30`, so old traces are deleted
3. **Networking.** Name the service `phoenix`, so flowcad-server reaches it at
   `phoenix.railway.internal`. Generate a public domain only for the web UI, behind
   Phoenix's login. If flowcad-server can't connect over the private network, set
   `PHOENIX_HOST` = `::` so Phoenix also listens on IPv6.
4. **API key.** Open Phoenix, sign in as `admin` (the first login asks you to change the
   password), and create a **System API key** under Settings.
5. **flowcad-server.** Set these variables and redeploy:
   - `PHOENIX_COLLECTOR_ENDPOINT` = `http://phoenix.railway.internal:6006`
   - `PHOENIX_API_KEY` = the system key
   - `PHOENIX_PROJECT_NAME` = `keel` (the default), or `keel-staging` for a staging server

The server logs `tracing` with the endpoint at boot, or `tracing_disabled` when the
endpoint isn't set. Spans are sent in batches about every 5 seconds and flushed when
Railway stops the instance for a deploy.

## Checking it works

Send one agent turn from Keel, then open Phoenix: the **keel** project should list a
`turn <task type>` trace within a few seconds. If nothing arrives, check flowcad-server's
logs for OTLP export errors and that `PHOENIX_API_KEY` is a system key.

## Running it locally

```sh
pip install arize-phoenix && phoenix serve      # or: docker run -p 6006:6006 arizephoenix/phoenix
PHOENIX_COLLECTOR_ENDPOINT=http://localhost:6006 npm run dev
```

## Keeping it small

Phoenix stores traces in its Postgres database. `PHOENIX_DEFAULT_RETENTION_POLICY_DAYS`
sets how many days it keeps them; without it, Phoenix keeps them forever. Each trace is a
few kilobytes, since no prompts or replies are stored.
