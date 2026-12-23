# Deploying `feat/sap-verified-generation`

Backend only. The frontend (ai-chat-bot) is unchanged: the verification result is a
markdown footer under each ABAP answer, which the chat already renders.

## What changed

| Area | Change |
|---|---|
| SAP compile check (new, `srv/lib/abap/sap-check.js`) | Every ABAP answer is compiled on the connected SAP system through the ADT check run (`syntaxCheckCode`). **Read-only**: source is sent in the request; nothing is saved, locked or activated. Compiler errors are fed back to the model for a fix pass. |
| Released-API data (`cloudification-sync.js`) | Classic-API file name fixed (`objectClassifications_SAP.json`; the old name 404'd). `notToBeReleased` / `notToBeReleasedStable` / `noAPI` are no longer treated as released. Release is configurable, default `PCELatest`. |
| Validator (`validation.js`, `constants.js`) | Names of 4 letters or fewer (MARA, VBAK, EKKO, KNA1, BKPF …) were silently skipped; now checked. MARA/VBAK/EKKO/KNA1 etc. were removed from the always-valid list. `CL_*`/`IF_*`/`CX_*`/`I_*` names that aren't in SAP's list are flagged (unreleased or invented). abaplint parser errors are now actually used. |
| Generation loop (`GenerationHandler.js`) | Up to 3 attempts. Real compiler and released-API messages go into each fix pass. Each answer ends with a **Verification** footer. Prose answers are no longer forced into code. |
| Grounding tool (`released-api-tool.js`) | `released_api_lookup` is available to every model, with or without an SAP connection, so models look up I_* successors instead of guessing. |
| Prompts | New ABAP and general system prompts (target language version, look before writing, explanation + full objects + assumptions). Overridable with `ABAP_SYSTEM_PROMPT` / `GENERAL_SYSTEM_PROMPT`. |
| Budgets / config | Input budgets raised from 10k (GPT) / 15k (Claude API) / 60k to 100k–120k tokens; output budgets to 16k. Deployment IDs, model names, API version and limits now come from env vars. |
| Provider fixes | GPT-5: no custom `temperature`, `max_completion_tokens`, newer API version. Gemini: unique tool-call ids, all text parts kept, model from env. Router: optional small deployment, lookup tools always included. |

Tests: `npm test`. 26 pass, including 10 new ones in `test/verification.test.js`.

## 1. One-time setup on each SAP system (≈5 minutes, in ADT/Eclipse)

The check compiles generated code *as* two scratch objects. Create them empty in `$TMP`:

1. **Class `ZCL_AI_SYNTAX_SCRATCH`** (package `$TMP`, description "AI syntax check scratch – do not use").
   - For ABAP Cloud checking: in the class's *Properties → General*, set **ABAP Language Version = "ABAP for Cloud Development"**. The SAP compiler then rejects every unreleased API by itself, which is the strongest check available.
   - Activate it (empty is fine).
2. **Program `ZAI_SYNTAX_SCRATCH`** (executable program, `$TMP`). Activate.

The ABAP user that people connect with needs only display + syntax-check authorization (S_DEVELOP ACTVT 03 for these objects). No write authorization is used.

If you choose other names, set `SAP_CHECK_SCRATCH_CLASS` / `SAP_CHECK_SCRATCH_PROGRAM`.
If the objects are missing, answers still work and the footer says "SAP compile check unavailable".

## 2. Apply the patch

```bash
cd AI-Chat-Backend
git checkout -b feat/sap-verified-generation
git am < 0001-sap-verified-generation.patch      # or: git apply ai-chat-backend.diff
npm ci
npm test
```

## 3. Check the deployment IDs, then deploy

Open `mta.yaml` and check the new properties. **GenAI Hub IDs:** `package.json` (`cds.requires.gemini`) uses deployment `d740b392f05b27cf`, while the code uses `da91e1d34210e9fb`. Check in AI Launchpad which one is running and set `GENHUB_GEMINI_DEPLOYMENT` if it isn't `da91e1d34210e9fb`. Likewise check `GENHUB_CLAUDE_DEPLOYMENT` (`dacd7fd5faf9cdb9`) and `GENHUB_GPT_DEPLOYMENT` (`d905723f4f0b8b08`).

Optional: set `GENHUB_ROUTER_DEPLOYMENT` to a Claude Haiku deployment for faster, cheaper tool routing. It must be a Claude deployment, because the router uses the Bedrock invoke format.

```bash
cf login -a <api-endpoint>          # your BTP CF region
cf target -o <org> -s <space>
mbt build
cf deploy mta_archives/ai-chat-backend_1.0.0.mtar
```

Env-only changes later (no rebuild needed): `cf set-env ai-chatbackend-srv GPT_MODEL gpt-5.2 && cf restage ai-chatbackend-srv`.

## 4. Smoke test (5 minutes)

1. `cf logs ai-chatbackend-srv --recent | grep syncCloudificationData`. Expect `loaded ~53000 entries {... "CLASSIC_API":8080 ...}`.
2. In the chat, category **abap-simple**, with **no** SAP connection:
   *"Write a class that lists 10 materials with their type from MARA."*
   Expect code using `I_PRODUCT`, and a footer with "✅ ABAP Cloud check" and "⚪ Not compiled on SAP".
3. Connect an SAP system and send the same prompt. Expect "✅ Compiled on the connected SAP system: ZCL_…: compiles".
   `cf logs` shows `[GenerationHandler] attempt=… outcome=clean|issues {"sap":"passed"}`.
4. If the GPT model still errors, check the logs for `unsupported_value` / `api-version` and adjust `GPT_API_VERSION`.

## Rollback

`cf deploy` the previous mtar, or set `SAP_CHECK=off` and restage to turn off only the SAP compile step.

## Not in this release (next steps)

- **Scale-out:** SAP sessions are still child processes held in memory on each instance (max 25). Keep `instances: 1` until they are moved out (a separate MCP app with HTTP transport, or abap-adt-api in-process with sessions in Redis).
- **ATC run:** needs saved source, and the MCP server is read-only by design. The cloud-version scratch class covers released-API rules at compile time.
- **GenAI Hub Orchestration + Prompt Registry + Prompt Optimizer:** prompts are now env-overridable, so a registry/optimizer version can be dropped in. The full move to `@sap-ai-sdk/orchestration` is a separate change.
- **Usage limits:** `MAX_CHATS_PER_USER` / `MAX_PROMPTS_PER_SESSION` are now env vars (defaults unchanged, 10 / 20).

---

# Patch 2: generative AI hub (Prompt Registry, Orchestration, eval dataset, rating links)

Apply **after** patch 1. Also apply the **frontend** patch (`ai-chat-bot-rating-link.patch`). Without it, new ratings simply aren't linked to answers.

Everything new is **off by default**, so deploying changes nothing until you set the switches below.
Each feature can be turned on separately with `cf set-env` + `cf restage`.

## What's included

| Feature | Files | Switch |
|---|---|---|
| Ratings linked to the rated answer | `db/schema.cds` (`Ratings.messageId`), `AuthService.submitRating`, frontend `RatingPopup`/`ActiveChat`/`api.ts` | always on (new column, HDI deploy adds it) |
| Eval / Prompt Optimizer dataset export | `srv/lib/eval/dataset-export.js`, route in `server.js` | `ADMIN_USERS` |
| System prompts from the Prompt Registry | `srv/lib/ai/prompt-registry.js`, `scripts/push-prompts-to-registry.js` | `PROMPT_REGISTRY=on` |
| Orchestration Service as model provider (fallback models, masking, filtering) | `srv/lib/ai/orchestration-provider.js`, hooks in `llm-provider.js` | `USE_ORCHESTRATION=…` |

Tests: `npm test`. 30 pass, including 4 new ones in `test/genai-hub.test.js`; the orchestration test runs a full tool-calling loop through a fake orchestration client.

## A. Orchestration (start with one model)

Prerequisite: an **orchestration deployment** in AI Core (AI Launchpad → ML Operations → Deployments → scenario `orchestration`) in resource group `default`. The app uses your existing `GENERATIVE_AI_HUB` destination.

```bash
cf set-env ai-chatbackend-srv USE_ORCHESTRATION gpt4o
cf set-env ai-chatbackend-srv ORCH_FALLBACK_MODELS gemini-2.5-pro     # optional
cf restage ai-chatbackend-srv
```

Check: ask a GPT question in the chat; `cf logs ai-chatbackend-srv --recent` must **not** show `[orchestration:gpt4o] failed, using direct deployment`. If it fails, the request still succeeds on the old direct path; the log line says why.

Then widen the switch: `gpt4o,gemini` → `all`. Model names are set with `ORCH_MODEL_CLAUDE`, `ORCH_MODEL_CLAUDE_COMPLEX`, `ORCH_MODEL_GPT4O`, `ORCH_MODEL_GEMINI` and `ORCH_MODEL_PERPLEXITY` (defaults: anthropic--claude-4.6-sonnet / -opus, gpt-5.2, gemini-2.5-pro, sonar). Use names from your AI Launchpad model library.
Once all models are stable, set `ORCHESTRATION_ONLY=true` to stop using the direct paths. That also retires the Vertex AI and Claude API-key fallbacks.

**Masking** (`ORCH_MASKING=on`): SAP Data Privacy Integration, pseudonymization of emails, phones, IBAN, card numbers, IDs, addresses and passwords. Names of people are *not* masked by default, because SAP user names in tool calls would break; add `profile-person` to `ORCH_MASKING_ENTITIES` if you need it. Test with an SAP connection after switching it on.
**Filtering** (`ORCH_FILTERING=on`): Azure Content Safety on input and output.

## B. Prompt Registry

```bash
# locally, with the AI Core service key (one line of JSON):
export AICORE_SERVICE_KEY='{"clientid":"…","clientsecret":"…","url":"…","serviceurls":{"AI_API_URL":"…"}}'
node scripts/push-prompts-to-registry.js --version 1.0.0          # --dry-run to preview
cf set-env ai-chatbackend-srv PROMPT_REGISTRY on
cf restage ai-chatbackend-srv
```

The logs then show `[PromptRegistry] loaded 2 template(s) … abap-system@1.0.0, general-system@1.0.0`.
To change a prompt, add a new version in AI Launchpad (Generative AI hub → Prompt Management). The app picks up the version head within 5 minutes, with no deploy. Pin a version with `PROMPT_REGISTRY_VERSION=1.0.0`.
A model-specific template (`abap-system-claude`, `abap-system-gpt4o`, `abap-system-gemini`) overrides the generic one for that model. Optimizer results go there.

## C. Prompt Optimizer workflow

1. Collect data. Every 4–5★ rated answer and every answer that compiled cleanly on SAP counts. Aim for 50+ ABAP examples.
2. Set `ADMIN_USERS=you@answerthink.com`, restage, and download using your normal login token:
   ```bash
   curl -H "Authorization: Bearer <access token>" \
     "https://<backend-url>/odata/admin/eval-dataset?kind=abap&split=train&format=optimizer" -o abap-train.json
   curl … "&split=test" -o abap-test.json
   ```
   The format is SAP's optimizer format, `[{"fields":{"input":…},"answer":…}]`, with PII masked. `format=jsonl` adds metadata (model, source, split) for your own analysis. The train/test split is fixed per answer.
3. The base prompt is `genai-optimizations/abap-optimizer-base` (pushed in step B), with system prompt plus user `{{?input}}`.
4. In AI Launchpad → Prompt Optimization: dataset = `abap-train.json`, base prompt = `abap-optimizer-base`, metric = a custom rubric metric (for example: uses only released APIs, complete objects, no placeholders, matches the reference behaviour). Run once per target model (Claude, GPT, Gemini).
5. **Don't publish on the optimizer's score alone.** Save the best candidate as `abap-system-<model>` in scenario `ai-chat` with a new version. Compare it on the held-out `abap-test.json` prompts with an SAP system connected, and keep it only if the "✅ compiled" rate goes up. If it doesn't, add a new version holding the previous text.

## Rollback

Unset the switch (`cf unset-env …`) and restage. The `Ratings.messageId` column is additive and harmless.

---

# Workbench release (UI + SAP features + admin dashboard)

Pull requests: backend `feat/workbench-ui`, frontend `feat/workbench-ui`. **Merge and deploy the security fix (`fix/lock-down-odata-entities`) first.**

## What's new

- New look (navy and amber, IBM Plex), new start screen, chat title in the top bar. The comparison screen flow is unchanged.
- Live progress trail while answers are produced; verification shown as chips.
- Code panel beside the chat: tabs per object, compare with the previous answer, copy and download, source zip and abapGit zip, save to snippet library.
- Slash commands (`/explain /review /test /optimize /document /migrate /rap /impact /dump`), quick follow-ups under ABAP answers, and the Ctrl+K palette.
- SAP connected: `@ZCL_X` autocomplete; the object's current source is read and given to the model. "Short dumps" picker (ST22). Impact analysis via where-used.
- Comparison: optional blind mode, and every kept answer counts for the model leaderboard.
- Snippet library (private or shared with the team), and a spec-to-code wizard.
- Admin dashboard at `/admin` (role collection), with usage per day, model quality, the test set, top users and recent problems.
- New tables: `Preferences`, `Snippets`, `UsageEvents`, `EvalRuns`. The HDI deployer creates them.

## Deploy order

1. **Backend** first (`mbt build`, then `cf deploy`). It creates the "AI Chat Admin" role collection and grants the Admin scope to the UI app.
2. **Frontend** second. Its XSUAA config references the backend's Admin scope, and that only works once the backend's XSUAA is updated.

## One-time setup for the admin dashboard (BTP Cockpit, about 10 minutes)

1. **AiChatDestination** (Subaccount → Connectivity → Destinations → Edit): set **Authentication** to `NoAuthentication` and add the property `forwardAuthToken` = `true`. The approuter then passes the admin's BTP login to the backend. Client credentials would replace it with a technical token without the admin's role (403). The chat's own requests carry no BTP login and are unaffected; `jwt_secret` and the other properties stay as they are.
2. **Role collection.** Subaccount → Security → Role Collections → **AI Chat Admin** (created by the deploy) → Edit → Users: add the admins by e-mail (identity provider: your default IdP).
   If it isn't there, create it and add role **Admin** from application **ai-chatbackend**.
3. **Open** `https://<your UI url>/admin`. You sign in with your BTP / company login, which is separate from the app's own login.
   - Without the role collection you'll see "Your user does not have the AI Chat Admin role collection".
   - After the first successful visit, "Admin dashboard" appears in the avatar menu.

Normal users are not affected. The chat keeps its own login.

## Optional settings (`mta.yaml`, or `cf set-env` + restage; remember that deploy resets them to the `mta.yaml` values)

| Setting | Default | What it does |
|---|---|---|
| `DAILY_TOKEN_QUOTA` | `0` (off) | Estimated tokens per user per day. Above it, users get "You've used today's AI quota". |
| `PRICE_PER_1M_TOKENS` | empty | JSON price per million tokens per model, for cost estimates on the dashboard. |
| `EVAL_DAILY_AT` | empty | UTC time for a daily test-set run, e.g. `02:30`. Empty means only the "Run test set now" button. |
| `EVAL_MODELS` | `claude,gpt4o` | Models included in the test-set run. |

The test set lives in `srv/lib/eval/abap-testset.json` (12 requests); add your own typical requests there. A run costs about 12 answers per model.
Token numbers are estimates from text length, because the providers don't all report usage the same way.

## Admin portal release

**Database:** 6 new columns on `Users` (`maxChats`, `maxMessages`, `plan`, `limitsUntil`, `blocked`, `blockedNote`) and one new table `AdminData` (settings, prompt versions and the audit log). Deploy the **whole** backend archive so the HANA deployer runs:

```
mbt build
cf deploy mta_archives/<backend>.mtar
```

Then deploy the frontend. Nothing to set up in the BTP Cockpit beyond the existing "AI Chat Admin" role collection.

**What the portal controls (no redeploy):** default limits (10 chats, 20 messages per chat until you change them), limit plans, per-user limits with an optional end date, block/unblock, sign-out, model on/off switches and exact model names, announcement banner, maintenance mode, daily token cap, prices, all prompts (with versions, compare, try on the test set, roll back), and the test set.

**Precedence:** a value saved in the portal wins over `mta.yaml` / `cf set-env`; "Reset" in the portal goes back to them. Changes apply within 30 seconds on every instance (`ADMIN_CONFIG_REFRESH_MS`).

**Privacy:** the portal shows counts, dates and check results only. Chat titles and messages are never sent to it.
