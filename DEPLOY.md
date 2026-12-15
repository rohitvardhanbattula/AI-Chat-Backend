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
