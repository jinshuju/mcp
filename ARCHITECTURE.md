# Architecture

How `@jinshuju/mcp` fits together, and why. The README says what it does and [DEVELOPMENT.md](DEVELOPMENT.md) how to build and run it; this says how it works, for the next person who changes it.

## Principles

- **OpenAPI first.** `spec/openapi.yaml` is the single source of truth. Tool names, arguments, descriptions and result shapes all come from it;
  this repository only decides how to project it (`mcp.overlay.yaml`) and hand-writes no tool.
- **Generated at build time, not at run time.** `npm run generate` turns the YAML into `src/generated/*.json`, which is committed.
  Nothing parses YAML or resolves `$ref` at run time; a Workers cold start is as fast as a Node process, and a PR shows the tool diff directly.
- **Stateless.** One `McpServer` per HTTP request, remembering nothing. This is the MCP 2026-07-28 model, and it is why the service scales out freely
  without Durable Objects / sticky sessions. Clients on the 2025 legacy handshake are served statelessly by the SDK's fallback.
  The one thing kept across requests is the token verification cache (see step 2 below), and losing it costs only API requests.
- **Resource Server only.** Tokens are issued by account.jinshuju.net and checked by API v1; this service issues none.
- **The server owns the vocabulary.** Field types, scenes and operators belong to the API; this service validates shapes (JSON Schema) and passes the words through unchanged.

## Modules

```
spec/openapi.yaml        Copy of the live https://jinshuju.net/api/v1/openapi.yaml (updated daily by the spec-sync workflow)
mcp.overlay.yaml         Projection rules: exclude / pointerSchemas / bodyParam / per-tool overrides
scripts/generate.ts      YAML + overlay -> src/generated/{operations,tools,schemas,meta}.json (the only place that knows OpenAPI)
scripts/fetch-spec.mjs   Fetches the live YAML
scripts/sync-summary.mjs Titles and describes a spec sync from the src/generated diff
scripts/spec-sync.mjs    Commits a spec sync, lands it on main or opens its PR

src/
  types.ts        Shapes of the generated output (OperationSpec / ToolSpec / BodySpec)
  api.ts          JinshujuApi: sends one request per OperationSpec (URL, query, JSON / multipart, Bearer, Jinshuju-Version, timeout, one refresh on 401)
  result.ts       Turns an ApiResponse into a CallToolResult (truncation, structuredContent, error details)
  tools.ts        Registers ToolSpecs as MCP tools; get_schema
  composites.ts   Orchestration of composite tools: create / edit exam and evaluation forms (two requests), count_entries for one / several forms
  server.ts       buildServer: McpServer + tools + resources + instructions
  credential.ts   Credential interface + Bearer string credential (no Node dependencies; the only one in the Worker bundle)
  cli-credential.ts  Local credential for stdio: ~/.jinshuju/config.json (shared with @jinshuju/cli, with refresh)
  auth.ts         HTTP authentication: Bearer extraction, verification cached by token hash in memory and an optional shared KV (GET /me), 401 challenge, AS metadata
  analytics.ts    PostHog MCP analytics (@posthog/mcp): instruments the McpServer per request, decides what is and is not reported
  app.ts          Hono app: /, /healthz, /.well-known/*, /mcp
  node.ts         Node entry (official deployment: Docker)
  worker.ts       Cloudflare Workers entry (optional)
  stdio.ts        Local stdio entry (npm bin: jinshuju-mcp)
  config.ts       Environment variables -> Config
  version.ts      Version number (scripts/release.mjs writes it: a release sets it with package.json, a deploy moves its patch alone)
  *.test.ts       node:test; no network, every fetch is injected
```

Dependency direction: `app` / `stdio` → `server` → `tools` → `composites` → `result` → `api` → `credential`; `types`, `config` and `version` depend on nothing.
`analytics` is used only by `app` / `node` (stdio does not report), and depends on `auth` (token hash), `tools` (the full set of argument names) and `validation` (the `context` argument name).

The overlay's `include` decides the tool set: 59 tools map one to one onto operations,
`edit_field_rules` is a projection of `field_rules` in the `updateForm` request body, and the 4 exam / evaluation create and edit tools and `count_entries` are composite tools.
`operations.json` holds every operation in openapi.yaml, so composite tools can call operations that are not exposed on their own (such as `updateExamSetting`).

## One tool call

1. The client sends `POST /mcp`. `app.ts` takes the Bearer token; without one it answers `401` + `WWW-Authenticate: Bearer resource_metadata=…`,
   from which the client finds account.jinshuju.net through `/.well-known/oauth-protected-resource/mcp` and runs OAuth.
2. `TokenVerifier` looks the token's SHA-256 up in its cache; on a miss it calls `GET /me`. Only `401` means invalid (`403` means insufficient scope; the token itself is valid).
   When `GET /me` does not answer `200` (an OAuth token without the `users` scope gets `403`), the user id comes from the authorization server's `GET /oauth/token/info`
   (`resource_owner_id`, the same id; no name), which answers for any scope; personal and account tokens get `401` there and stay anonymous.
   The result is cached at two levels, both keyed by the token's SHA-256: the isolate's own memory (5 minutes), and, when the Workers entry has the KV binding
   `TOKEN_CACHE`, a namespace every isolate shares (1 hour; the value holds the user id and an end time, never the token or the name).
   A platform spreads one client's requests over many isolates, so the memory level alone misses nearly every time; the shared level is what lets a handshake
   (initialize, the initialized notification, tools/list) and the calls after it spend one `GET /me` between them. One hour because OAuth access tokens live
   about two: a longer entry would mostly outlive its token. Only valid tokens are cached. When the API answers a tool call with `401`, both levels forget the token (step 5).
   A shared cache that fails or times out is treated as a miss.
3. `createMcpHandler` uses a factory to build an `McpServer` for this request (`buildServer`); the token is closed over in every tool handler.
   With `POSTHOG_API_KEY` set, the factory also runs `analytics.instrument(server, authInfo)`: the user id and the session id derived from the token are closed over in this one request.
   Requests on the 2025 legacy handshake (`isLegacyRequest`) do not take the SDK's own stateless fallback; they get their own `enableJsonResponse` transport:
   SSE sends the response headers before the handler runs, so the `Mcp-Session-Id` the PostHog SDK mints at `initialize` (carrying the client name and version, which the client
   replays on every later request) would never reach the response headers, and tool-call events would land after the response and before the flush.
4. The SDK validates arguments against `inputSchema` (`fromJsonSchema`: AJV on Node, @cfworker/json-schema on workerd).
   Invalid arguments return `isError` without sending a request: argument problems are stopped before they reach the API.
5. `JinshujuApi.call` builds the URL: path parameters are `encodeURIComponent`ed, empty query values are left out, arrays are sent as `name[]=` (how the server reads arrays),
   and a parameter declared with `content: application/json` (`filters` / `sort` / `metrics` / `dimensions` / `checks`) is sent as one value holding the JSON text, whether the model passed the array or the text;
   the request body = the arguments left after removing path / query parameters (flatten), or the `bodyParam` key; JSON / multipart (the base64 triple becomes a file again).
   Every request carries `Jinshuju-Version` (`API_VERSION`), the version openapi.yaml describes, so a field reads in the shape of its `<Type>Input` and can be written back as it is;
   without the header the API would answer in the undocumented 2013-07-03 shapes, which no tool schema describes. `generate.ts` records the version the spec names in `meta.json`, and a test keeps the two equal.
   When the API answers `401`, the credential refreshes once and retries (only stdio OAuth sessions can). In HTTP mode it cannot renew the client's token, so it has the verifier forget it instead:
   the refusal reaches the client as an `isError` result inside a `200`, and its next request gets the `401` challenge that has it re-authorize. For composite tools, `composites.ts` decides which request goes first
   and what to say on failure (creating an exam form: the form first, then the settings, and a rejected setting says plainly "The form was created"; editing an exam form: the settings first, and if they are rejected none of the other changes are sent).
6. `toToolResult`: 2xx → compact JSON text (truncated past `maxResultChars` with a hint to use fields / limit / next);
   tools with an `outputSchema` also get `structuredContent`; non-2xx → `isError`, with the HTTP status, `error_description`,
   each `errors[]` item (pointer / message / code) and one line on what to do; `X-API-Input-Warnings` is always appended at the end.

`outputSchema` only tells the model what comes back; it never rejects a response (it is bound to a validator that always passes):
when openapi.yaml and the live implementation disagree now and then, a successful API call should not turn into a tool error.

## Usage analytics (analytics.ts)

What is collected:

- Only `$mcp_initialize` and `$mcp_tool_call` are kept; every other event (`$mcp_tools_list`, `$mcp_resources_*`, `$identify`, `$exception`) is dropped in `beforeSend`;
  `$mcp_parameters` / `$mcp_response` / `$mcp_tool_description`, which the SDK adds by default, are removed too — only argument names are recorded (`$mcp_input_keys`), not values or results.
  The SDK cannot read the declarations in what `fromJsonSchema` produces, so the full set of argument names comes from `tools.json`; key names the model makes up are recorded as `[redacted]`.
- Failures: the SDK types only thrown exceptions, and our tools return `isError` results, so `beforeSend` buckets `$mcp_error_type` from the error text, whose shapes are all ours
  (`HTTP <status>:` from `result.ts`, the transport reasons from `api.ts`, the MCP SDK's `Input validation error:` prefix on a `validation.ts` failure):
  `validation` / `permission` (a 403 whose API error names the scope) / `rate_limited` (429) / `api_4xx` / `api_5xx` / `timeout` / `internal`, the buckets PostHog's own MCP dashboards use;
  an API failure also carries `$mcp_error_status`. `mcp_caller_type` is `jiri` for the Python MCP SDK defaults Jiri's remaining path runs on (client name `mcp`, `python-httpx` user agent), `external` otherwise.
- Intent: the SDK injects `context` into every tool's inputSchema, and `tools/call` strips it before validation and before the handler;
  `context` still arrives when collection is off or the client uses a cached tool list, so `validation.ts` always accepts and discards it, and it never reaches the API.
  The SDK's other injections (`llm_model`, `conversation_id`, `get_more_tools`, `send_feedback`) are all off.
- Identity and sessions: every event is anonymous (`$process_person_profile: false`, the SDK's `identify` is off), so nothing creates or updates a person profile and the events are billed as anonymous ones.
  `distinct_id` is `mcp:` + the user id from `GET /me` (or from the token info, see step 2 above), or the session id when no user was identified. The prefix is what keeps the events anonymous:
  PostHog counts an event as identified whenever its distinct id already belongs to a person, whatever the event says, and the bare user id may belong to one. To read the user id, strip the prefix.
  `$session_id` is not the one the SDK opens per request but `ses_…` derived from the token's SHA-256
  (one session per token), so even clients on 2026-07-28 with no handshake have their calls grouped together.
  `initialize` is reported once a day (Asia/Shanghai) per user and client, whichever token or instance it arrives on: the mark (key `mcp-handshake:` + the SHA-256 of user, client and day)
  is kept in memory and in `TOKEN_CACHE`, and `beforeSend` holds a posthog pending promise open over the lookup so the flush still waits for the event.
  A failing store or two instances racing on one mark cost a duplicate, never a lost event.
- Sending: posthog-node batches. On Workers, `flush()` goes into `executionCtx.waitUntil` at the end of each request; on Node a timer does it, with `shutdown()` on SIGTERM.
  Tools send no mid-call notifications, and both legs assemble the response only after the handler finishes, so events are always queued before the flush.

## Generation rules (scripts/generate.ts)

| Input                                                                                        | Output                                                                                                                                                                                                                                                                          |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `operationId` (camelCase)                                                                    | Tool name in snake_case; the overlay can rename it                                                                                                                                                                                                                              |
| `summary` + `description`                                                                    | `title` + `description`; the `OAuth scope: …` line goes into `scopes` and is removed from the description                                                                                                                                                                       |
| path / query parameters                                                                      | Top-level keys of `inputSchema.properties`; path parameters are required                                                                                                                                                                                                        |
| query parameter with `content: application/json`                                             | The content schema itself (an array of typed items, e.g. `ScopeCondition`), `type: [array, string]` so the JSON text is accepted too, and the example as a real array; the openapi sentence telling HTTP callers to `JSON.stringify` it is dropped, since the runtime does that |
| query parameter whose schema is an array (`fields` / `form_tokens`)                          | `type: [array, string]`: the array is sent as `name[]=`, and the comma-separated string openapi.yaml also documents is passed through as is                                                                                                                                     |
| `requestBody`                                                                                | Flattened by default: body properties are lifted to the top level of the input (split back by name at run time); the entry data itself (`entry`) and bodies that are a pointer are nested under one key (`bodyParam`)                                                           |
| `projections`                                                                                | A tool = one sub-key of an operation's request body, with its properties lifted to the top level and wrapped back as `{ sub-key: … }` when sent                                                                                                                                 |
| `composites`                                                                                 | Input built from the schemas of the main operation + the scene settings operation; orchestrated in `composites.ts`                                                                                                                                                              |
| `fieldSchema` (on a tool or composite)                                                       | The form tool's `fields` (create) / `fields.add` (edit) point at that one field schema, though the API takes every scene's; create_form's `scene` leaves out the scenes that have their own create tool                                                                         |
| `file` in `multipart/form-data`                                                              | `file_base64` + `file_name` + `content_type`                                                                                                                                                                                                                                    |
| HTTP method                                                                                  | annotations: GET read-only and idempotent; DELETE destructive and idempotent; PUT/PATCH idempotent; POST none of these                                                                                                                                                          |
| 2xx response schema                                                                          | Ships with tools/list only when, minified, it is ≤ `outputSchemaMaxChars`; otherwise the description gets one line, `Returns schema "X"`                                                                                                                                        |
| `$ref` to a schema in `pointerSchemas`                                                       | Not inlined; replaced by one line pointing to `get_schema` / `jinshuju://schemas/{name}` (`Shape: schema "X"; …`)                                                                                                                                                               |
| `$ref` to a schema in `omitSchemas`                                                          | Removed entirely (if/then combined constraints used only for server-side validation tell the model nothing)                                                                                                                                                                     |
| Inlined `oneOf` / `anyOf` whose branches all have a `title`, ≥ `collapseVariantsMinBranches` | Collapsed: only the common properties stay, and the branch names go into the description (11 kinds of table column drop from 12k characters to a few hundred)                                                                                                                   |
| Any other `$ref`                                                                             | Inlined (cycle-safe); `discriminator` / `xml` / `nullable` removed, `example` becomes `examples`                                                                                                                                                                                |
| All of `components.schemas`                                                                  | The `schemas.json` catalog; schemas that branch on type carry `x-variants` (type → branch schema name)                                                                                                                                                                          |

Pointers are what keep the token count down: inlined into create_form / update_form, a field schema such as `FieldInput` (a union of dozens of field types) costs
over ten thousand tokens; as one line plus a `get_schema` tool, the model reads only the one or two types it needs, and only when it really creates a form.

## Authentication and deployment

- **HTTP.** Any client that can send a Bearer token works: OAuth (the client goes to account.jinshuju.net on its own, with dynamic registration + PKCE + refresh)
  or a personal / account access token pasted in. This service does not tell them apart; all go to the API.
- **stdio.** `JINSHUJU_ACCESS_TOKEN` first, then `~/.jinshuju/config.json` (written by `jinshuju auth login`).
  An OAuth session close to expiry, or one that meets a 401, is refreshed with its refresh_token and written back atomically (mode 600). The cli and mcp share one sign-in.
- **Node (official).** `Dockerfile` runs one process listening on `PORT`, with `/healthz` for health checks. Stateless; add replicas freely.
  The public URL can be set with `JINSHUJU_MCP_PUBLIC_URL` (it may carry a path prefix, e.g. `https://host/jinshuju-mcp`; a comma-separated list is chosen by the request's Host,
  falling back to the first), otherwise the reverse proxy's `X-Forwarded-Proto/Host/Prefix` are trusted. Under a prefix, `resource_metadata` in the 401 challenge points to the well-known document under this service's own path,
  not the domain root (the root does not belong to this service); RFC 9728 lets clients fetch the URL the challenge gives.
- **Workers (optional).** `worker.ts` exports the Hono app; `wrangler.jsonc`'s one binding is the KV namespace `TOKEN_CACHE` for the shared token cache and handshake marks
  (WDL creates it on first use; on Cloudflare, create one and put its id there, or drop the entry and keep the per-isolate cache). Platforms like WDL forward in plain text after TLS termination,
  with `X-Forwarded-Proto` set to http and no `X-Forwarded-Prefix`, so inferring from the request gives the wrong URL. `JINSHUJU_MCP_PUBLIC_URL` is therefore required there,
  listing both the custom domain and the platform's default prefixed URL; the service picks one by Host.

## Tests

`npm test` builds, then runs `node --test dist/*.test.js`. Every `fetch` is injected; tests touch no network and do not read the user's credential file:

- `generated.test.ts` guards invariants of the generated output: no `$ref`, required path parameters, flatten / nesting, input shapes of projections and composites, pointers, annotations, and that the requested API version is the one the spec describes;
- `api.test.ts` guards URL (including JSON-text query parameters) / body / multipart / the version header / refresh on 401 / transport errors;
- `server.test.ts` runs the full tools/list, tools/call, composite request order and failure messages, and resources through `InMemoryTransport` + `@modelcontextprotocol/client`;
- `app.test.ts` runs the 401 challenge, PRM, caching and the legacy handshake through Hono's `app.request`;
- `analytics.test.ts` injects a fake PostHog ingest and guards what is collected: which events, argument names without values, `context` never reaching the API, one session across both protocol versions, the error buckets and caller type, and behaviour when turned off or not configured.

## Evals (evals/)

`evals/` is not published; it is a regression test for how well models get on with the tools: fixed tasks run by several models against this repository's MCP (in-process `buildServer`, or a deployment over Streamable HTTP),
scored by assertions. The referee (fixture setup, state checks, writing results) goes straight to the open API (reusing `src/api.ts` and the operation table),
never through an MCP under test. Design, task format and metrics are in [evals/README.md](evals/README.md); CI's `evals` job runs them after every push to `main`, and on demand.

## Release and sync

- CI checks that `npm run generate` leaves no diff in `src/generated`, so the output never drifts.
- `spec-sync.yml` fetches the live openapi.yaml daily and, when it changed, regenerates the tools. `scripts/sync-summary.mjs` titles the commit from that diff (added / removed tools, new fields, updated tools), since the title is the CHANGELOG line. A synced spec that names a newer API version fails the version test until `API_VERSION` is moved on purpose, with the overlay and evals checked against the new shapes.
- A sync reaches production with nobody watching, in that one run (`scripts/spec-sync.mjs`): the sync and a deploy's version bump are committed to a candidate branch, `ci.yml`'s tests and evals run on it, main is fast-forwarded to it, and `deploy.yml` deploys it. Nothing untested lands, since a main that has moved on refuses the push. It opens a PR for a person instead, with the sync alone, when the sync removes a tool or a parameter, when main has commits waiting for a deploy, or when the checks fail. It is one run because the job token does the writing, and the events that raises start no workflow: the other two are called, not triggered, and a sync's PR has no CI of its own but links the run that tested it.
- CI's `pre-release` job runs `scripts/release.mjs` once the tests pass on a push to main: the conventional commits since the last tag keep the release PR (`chore(main): release X.Y.0`; a release moves the minor, or the major past 1.0.0) current, and merging it tags the version and writes the Gitea release.
- The same job keeps the deploy PR (`chore(main): deploy X.Y.Z`) current from the commits since `src/version.ts` last changed: it moves only the patch in that file, so merging it deploys main under a version of its own and tags or publishes nothing. `package.json` keeps the version on npm. The two PRs change the same line; merging one leaves the other in conflict until that push rebuilds it.
- `.github/workflows/release.yml`, the one workflow left on GitHub, publishes the mirrored tag to npm through OIDC trusted publishing, which only GitHub Actions can do.
- `deploy.yml` deploys the release or deploy commit to WDL (and main again on demand, under the version it has): it triggers on `src/version.ts` changing on main, because the tag and the release are made by the actions user, whose events start no workflow. Every deploy so has a version of its own in Sentry's release and PostHog's `$mcp_server_version`.
