'use strict';
const cds = require('@sap/cds');
const { executeHttpRequest } = require('@sap-cloud-sdk/http-client');
const mcpBridge = require('../abap/adt-mcp-bridge');
const { routeRelevantTools } = require('../../tool-router'); // Dynamic Tool Retrieval
const { DATASET_TOOLS, isDatasetTool, executeDatasetTool } = require('../data/tools');
const { getDatasetContext, getRequestContext } = require('../data/context');
const { WEB_SEARCH_TOOL, executeWebSearch } = require('./web-search');
const { RELEASED_API_TOOL, executeReleasedApiLookup } = require('../abap/released-api-tool');
const { describeTool, describeOutcome } = require('./step-labels');
const { getStreamSink, readAnthropicStream, readOpenAIStream, readAll } = require('./stream');
const {
    getCachedDestination, trimContext, truncateSpec, splitToolTurns, normaliseClaudeHistory,
    resolveClaudeModel,
    GENHUB_GEMINI_DEPLOYMENT, GENHUB_CLAUDE_DEPLOYMENT,
    CLAUDE_MAX_INPUT_TOKENS, GPT_MAX_INPUT_TOKENS,
    MAX_OUTPUT_TOKENS_CLAUDE, CLAUDE_MODEL_SIMPLE, GENHUB_GPT_DEPLOYMENT
} = require('../utils/helpers');

const {
    CHARS_PER_TOKEN, MAX_INPUT_TOKENS, CLAUDE_MAX_SPEC_CHARS, GENHUB_GPT_API_VERSION,
    GEMINI_MODEL, GPT_MODEL, MAX_OUTPUT_TOKENS_GPT, MAX_OUTPUT_TOKENS_GEMINI
} = require('../utils/constants');

// Re-export resolveClaudeModel so callers that import it from here continue to work
module.exports.resolveClaudeModel = resolveClaudeModel;

// ─── Resilience helpers ───────────────────────────────────────────────────────
const CLAUDE_TIMEOUT_MS      = 180_000;   // a hung upstream call must not hold the user's request open forever
const MAX_TOOL_RESULT_CHARS  = 30_000;    // one huge table read must not blow the model's context window
const TRANSIENT_STATUSES     = new Set([408, 425, 429, 500, 502, 503, 504, 529]); // 529 = Anthropic "overloaded"

const sleep = ms => new Promise(r => setTimeout(r, ms));

function errorStatus(err) {
    return err?.response?.status ?? err?.status ?? err?.cause?.response?.status;
}

/** One-line description of an upstream failure, including HTTP status and response body (for logs only). */
function describeError(err) {
    const status = errorStatus(err);
    const raw    = err?.response?.data ?? err?.body;
    const body   = raw === undefined ? '' : (typeof raw === 'string' ? raw : JSON.stringify(raw));
    return `${err?.message || err}${status ? ` [status=${status}]` : ''}${body ? ` [body=${body.slice(0, 500)}]` : ''}`;
}

function isTransient(err) {
    const status = errorStatus(err);
    if (status) return TRANSIENT_STATUSES.has(status);
    if (err?.code === 'ECONNABORTED' || err?.name === 'TimeoutError') return false;   // already waited the full timeout
    return /ECONNRESET|EAI_AGAIN|ETIMEDOUT|socket hang up|fetch failed|network/i.test(`${err?.code || ''} ${err?.message || ''}`);
}

/** Retry an upstream call on overload / rate-limit / network blips, with backoff. Anything else fails immediately. */
async function withTransientRetry(label, fn, { retries = 2, baseDelayMs = 1500 } = {}) {
    for (let attempt = 0; ; attempt++) {
        try {
            return await fn();
        } catch (err) {
            if (attempt >= retries || !isTransient(err)) throw err;
            const retryAfter = Number(err?.response?.headers?.['retry-after'] ?? err?.retryAfter) || 0;
            const delay = Math.min(10_000, retryAfter > 0 ? retryAfter * 1000 : baseDelayMs * (attempt + 1)) + Math.floor(Math.random() * 300);
            console.warn(`[${label}] transient failure, retry ${attempt + 1}/${retries} in ${delay}ms: ${describeError(err)}`);
            await sleep(delay);
        }
    }
}

function capToolResult(text) {
    if (typeof text !== 'string' || text.length <= MAX_TOOL_RESULT_CHARS) return text;
    return `${text.slice(0, MAX_TOOL_RESULT_CHARS)}\n[RESULT TRUNCATED — ${text.length - MAX_TOOL_RESULT_CHARS} more characters omitted. Ask for a narrower query if you need the rest.]`;
}

// ─── Attachments & streaming helpers ──────────────────────────────────────────
/** Images attached to the current request (see lib/data/context.js). */
const currentImages = () => getRequestContext()?.images || [];

/**
 * POST to GenAI Hub and return the response body as a stream. Error bodies of
 * stream requests arrive as streams too — read them so logs stay useful.
 */
async function postGenHubStream(url, data, timeout) {
    try {
        const res = await executeHttpRequest(
            { destinationName: 'GENERATIVE_AI_HUB' },
            { method: 'POST', url, headers: { 'Content-Type': 'application/json', 'AI-Resource-Group': 'default' }, data, timeout, responseType: 'stream' },
            { fetchCsrfToken: false }
        );
        return res.data;
    } catch (err) {
        if (err?.response?.data) err.response.data = await readAll(err.response.data).catch(() => undefined);
        throw err;
    }
}

/**
 * Stream when a sink is active. If streaming fails before any text reached the
 * user (e.g. the deployment has no streaming endpoint), fall back to the normal
 * request once; if it fails mid-answer, roll the partial text back and rethrow
 * so the caller's retry/fallback starts clean.
 */
/** One streaming attempt: on failure, take back whatever this attempt showed. */
async function attemptStream(sink, fn) {
    const mark = sink.mark();
    try {
        return await fn();
    } catch (err) {
        sink.rollbackTo(mark);
        throw err;
    }
}

async function streamOrPlain(label, streamFn, plainFn) {
    const sink = getStreamSink();
    if (!sink) return plainFn();
    const mark = sink.mark();
    try {
        return await streamFn(sink);
    } catch (err) {
        if (sink.mark() !== mark) { sink.rollbackTo(mark); throw err; }
        console.warn(`[${label}] streaming failed before output, using non-streaming request: ${describeError(err)}`);
        const res = await plainFn();
        sink.delta(res.content);
        return res;
    }
}

// ─── Agentic tool loop ────────────────────────────────────────────────────────
// providerCallFn(prompt, systemInstruction, history, tools) → { content, toolCalls }
// toolCalls: [{ id, name, arguments }] | null
// A tool result is considered a failure if it's JSON shaped like { error: ... }.
// This is the shape mcpBridge.executeTool() returns on any thrown error
// (including a 500 from the underlying SAP/ADT call).
function isToolErrorResult(resultText) {
    if (typeof resultText !== 'string') return false;
    try {
        const parsed = JSON.parse(resultText);
        return !!(parsed && typeof parsed === 'object' && 'error' in parsed);
    } catch {
        return false;
    }
}

function callSignature(call) {
    return `${call.name}::${JSON.stringify(call.arguments || {})}`;
}

async function agenticToolLoop(sessionId, prompt, systemInstruction, history, providerCallFn) {
    let currentHistory = [...history];
    let toolLoopCount = 0;
    const MAX_TOOL_LOOPS = 10;

    // Circuit breaker: how many times the *exact same* tool call (name + args)
    // is allowed to fail before we stop actually invoking it and instead tell
    // the model to stop retrying.
    const MAX_SAME_CALL_FAILURES = 2;
    const failureCounts = new Map(); // signature -> consecutive failure count

    // Accumulate every unique tool result across ALL loops for the final summary.
    // Key: tool name → {result, success}. Success overwrites failure so the
    // summary always shows the best outcome achieved for each tool.
    const allToolResults = new Map();

    // Hard ceiling on total tool executions per turn regardless of loop count,
    // to prevent runaway costs with large tool sets and many retries.
    const MAX_TOTAL_TOOL_CALLS = 20;
    let totalToolCalls = 0;

    // ── Dynamic Tool Retrieval ────────────────────────────────────────────────
    // Run the router ONCE before the while-loop begins. If the session has no
    // tools (no MCP connection) we skip routing entirely.
    // The router uses only the current prompt + last few history messages so it
    // stays fast; the main model still receives the full history below.
    let tools = [];
    if (sessionId) {
        const allTools = mcpBridge.getToolsForLLM(sessionId); // full catalog
        if (allTools.length > 0) {
            // If the catalog is small enough to fit comfortably, skip the router
            // overhead and inject directly (avoids an unnecessary LLM call).
            const ROUTER_THRESHOLD = 15;
            if (allTools.length <= ROUTER_THRESHOLD) {
                tools = allTools;
            } else {
                // Large catalog → route to a focused subset
                tools = await routeRelevantTools(prompt, sessionId, allTools, history);
                // Safety net: if the router returned nothing, fall back to a small
                // curated default set instead of dumping all 128 schemas into context.
                // These are the tools most likely to be useful for any SAP request.
                if (tools.length === 0) {
                    const DEFAULT_FALLBACK_TOOLS = new Set([
                        'healthcheck', 'searchObject', 'tableContents',
                        'runQuery', 'objectStructure', 'ddicElement'
                    ]);
                    tools = allTools.filter(t => DEFAULT_FALLBACK_TOOLS.has(t.name));
                    console.warn(`[agenticToolLoop] router returned 0 tools for session=${sessionId} — using ${tools.length} default fallback tools`);
                }
            }
        }
    }
    // tools is now the focused, hydrated subset for this turn.
    // It is captured here and reused across every iteration of the while-loop
    // so the router is never called more than once per user turn.

    // ── Spreadsheet dataset tools ─────────────────────────────────────────────
    // Independent of the SAP connection: whenever the request references an
    // uploaded dataset (see lib/data/context.js), every model can query all rows.
    const datasetCtx = getDatasetContext();
    if (datasetCtx) {
        tools = [...tools.filter(t => !isDatasetTool(t.name)), ...DATASET_TOOLS];
    }
    // ── Released-API lookup (grounding, no SAP connection needed) ─────────────
    tools = [...tools.filter(t => t.name !== RELEASED_API_TOOL.name), RELEASED_API_TOOL];
    // ── Web search (user switched it on for this message) ─────────────────────
    const requestCtx = getRequestContext();
    if (requestCtx?.webSearch) {
        tools = [...tools.filter(t => t.name !== WEB_SEARCH_TOOL.name), WEB_SEARCH_TOOL];
    }

    // When streaming, text written before a tool call ("Let me check the data…")
    // has already reached the user, so the stored answer keeps every step's text.
    const sink = getStreamSink();
    const streamedParts = [];

    while (toolLoopCount < MAX_TOOL_LOOPS) {
        if (sink && toolLoopCount > 0) sink.separate();
        const response = await providerCallFn(prompt, systemInstruction, currentHistory, tools);
        if (sink && response.content) streamedParts.push(response.content);

        if (!response.toolCalls || response.toolCalls.length === 0) {
            return sink ? streamedParts.join('\n\n') : response.content;
        }

        const toolResults = [];
        for (const call of response.toolCalls) {
            const signature = callSignature(call);
            const priorFailures = failureCounts.get(signature) || 0;

            // Hard stop: never exceed the total execution budget for this turn
            if (totalToolCalls >= MAX_TOTAL_TOOL_CALLS) {
                console.warn(`[agenticToolLoop] total tool call budget (${MAX_TOTAL_TOOL_CALLS}) exhausted — skipping remaining calls`);
                toolResults.push({
                    toolCallId: call.id,
                    name: call.name,
                    result: JSON.stringify({
                        error: `Total tool execution budget exhausted. Tell the user what you have found so far and stop making tool calls.`,
                        retryable: false
                    })
                });
                continue;
            }

            if (priorFailures >= MAX_SAME_CALL_FAILURES) {
                // Circuit open: this exact call has already failed enough times.
                console.warn(`[agenticToolLoop] circuit open for ${signature} after ${priorFailures} failures — skipping call`);
                toolResults.push({
                    toolCallId: call.id,
                    name: call.name,
                    result: JSON.stringify({
                        error: `Tool "${call.name}" has already failed ${priorFailures} times with these exact arguments and will not be called again. Do not retry it with the same arguments — try different arguments, a different tool, or tell the user the operation is currently unavailable.`,
                        retryable: false
                    })
                });
                continue;
            }

            totalToolCalls++;
            const stepId = `tool-${toolLoopCount}-${totalToolCalls}`;
            sink?.step(stepId, describeTool(call.name, call.arguments), 'running');
            const resultText = isDatasetTool(call.name)
                ? await executeDatasetTool(datasetCtx, call.name, call.arguments)
                : call.name === WEB_SEARCH_TOOL.name
                    ? await executeWebSearch(call.arguments)
                    : call.name === RELEASED_API_TOOL.name
                        ? executeReleasedApiLookup(call.arguments)
                        : await mcpBridge.executeTool(sessionId, call.name, call.arguments);

            if (isToolErrorResult(resultText)) {
                failureCounts.set(signature, priorFailures + 1);
            } else if (priorFailures > 0) {
                failureCounts.delete(signature); // succeeded — reset its failure streak
            }

            const isSuccess = !isToolErrorResult(resultText);
            sink?.step(stepId, describeTool(call.name, call.arguments), isSuccess ? 'done' : 'error', isSuccess ? undefined : describeOutcome(resultText));
            // Always keep the best result for this tool — success beats failure
            const existing = allToolResults.get(call.name);
            if (!existing || (!existing.success && isSuccess)) {
                allToolResults.set(call.name, { result: resultText, success: isSuccess });
            }
            toolResults.push({ toolCallId: call.id, name: call.name, result: capToolResult(resultText) });
        }

        currentHistory.push({ role: 'assistant', toolCalls: response.toolCalls, content: response.content || '' });
        currentHistory.push({ role: 'tool', results: toolResults });
        toolLoopCount++;
    }

    // Build a summary from ALL unique tool attempts across every loop,
    // not just the last one — so the user sees the full picture.
    const toolDigest = allToolResults.size > 0
        ? [...allToolResults.entries()]
            .map(([name, { result, success }]) => {
                let out = result;
                try { const p = JSON.parse(result); if (p?.error) out = p.error; } catch { /* raw */ }
                return `${success ? 'succeeded' : 'failed'} — ${name}: ${out}`;
            })
            .join('\n')
        : 'No tool results were recorded.';

    const summaryPrompt =
        `You attempted several operations on behalf of the user but reached the step limit before finishing. ` +
        `Summarise what was found or accomplished in clear, friendly prose — no bullet points, no headers. ` +
        `Here are the raw tool outcomes:\n\n${toolDigest}`;

    try {
        sink?.separate();
        const summaryResponse = await providerCallFn(summaryPrompt, systemInstruction, [], []);
        if (sink) return [...streamedParts, summaryResponse.content].filter(Boolean).join('\n\n');
        return summaryResponse.content || summaryPrompt;
    } catch {
        return `I ran out of steps before completing your request. Here is what I found:\n\n${toolDigest}`;
    }
}

// ─── GenAI Hub Orchestration (opt-in per model, see orchestration-provider.js) ─
/**
 * Run the turn through the Orchestration Service. Returns the answer text, or null if
 * orchestration is off for this model or failed (then the caller uses its direct path).
 */
async function tryOrchestration(modelId, sessionId, prompt, systemInstruction, history, opts = {}) {
    const orch = require('./orchestration-provider');
    if (!orch.isEnabled(modelId)) return null;
    const sink = getStreamSink();
    const mark = sink ? sink.mark() : 0;
    try {
        let providerFn = orch.orchestrationProvider(modelId, opts);
        if (opts.noTools) { const inner = providerFn; providerFn = (p, s, h) => inner(p, s, h, []); }
        const started = Date.now();
        const content = await agenticToolLoop(opts.noTools ? null : sessionId, prompt, systemInstruction, history, providerFn);
        console.log(`[orchestration:${modelId}] ok | model=${orch.modelNameFor(modelId, opts)} session=${sessionId || 'none'} ms=${Date.now() - started}`);
        return content;
    } catch (err) {
        if (orch.ORCHESTRATION_ONLY) throw err;
        console.warn(`[orchestration:${modelId}] failed, using direct deployment | session=${sessionId || 'none'} ${describeError(err)}`);
        sink?.rollbackTo(mark);
        return null;
    }
}

// ─── Gemini ───────────────────────────────────────────────────────────────────
async function callGeminiViaGenHub(prompt, systemInstruction, history = [], tools = []) {
    const { history: safeHistory, prompt: safePrompt } = trimContext(prompt, history);

    const contents = [
        ...safeHistory.map(m => {
            if (m.role === 'tool') {
                return {
                    role: 'function',
                    parts: m.results.map(r => ({
                        functionResponse: { name: r.name, response: { result: r.result } }
                    }))
                };
            }
            if (m.role === 'assistant' && m.toolCalls) {
                return {
                    role: 'model',
                    parts: m.toolCalls.map(tc => ({ functionCall: { name: tc.name, args: tc.arguments } }))
                };
            }
            return { role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content || '' }] };
        }),
        { role: 'user', parts: [{ text: safePrompt }, ...currentImages().map(img => ({ inlineData: { mimeType: img.mimeType, data: img.base64 } }))] }
    ];

    const response = await executeHttpRequest(
        { destinationName: 'GENERATIVE_AI_HUB' },
        {
            method: 'POST',
            url: `/inference/deployments/${GENHUB_GEMINI_DEPLOYMENT}/models/${GEMINI_MODEL}:generateContent`,
            headers: { 'Content-Type': 'application/json', 'AI-Resource-Group': 'default' },
            data: {
                system_instruction: { parts: [{ text: systemInstruction }] },
                contents,
                tools: tools.length > 0 ? [{ functionDeclarations: tools }] : undefined,
                generationConfig: { maxOutputTokens: MAX_OUTPUT_TOKENS_GEMINI, temperature: 0.3 }
            }
        },
        { fetchCsrfToken: false }
    );

    const parts = response.data?.candidates?.[0]?.content?.parts || [];
    // Thinking models can return several text parts; keep all non-thought text.
    const text = parts.filter(p => p.text && !p.thought).map(p => p.text).join('');
    // Unique ids: two calls to the same tool in one turn must not collide.
    const functionCalls = parts.filter(p => p.functionCall).map((p, i) => ({
        id: `${p.functionCall.name}_${i}`, name: p.functionCall.name, arguments: p.functionCall.args || {}
    }));

    getStreamSink()?.delta(text);
    return { content: text, toolCalls: functionCalls.length > 0 ? functionCalls : null };
}

async function callGeminiViaVertexAI(prompt, systemInstruction, history = []) {
    const { GoogleGenAI } = require('@google/genai');
    const { history: safeHistory, prompt: safePrompt } = trimContext(prompt, history);
    const dest = await getCachedDestination('geminivertex_api');
    const { project_id, client_email, private_key } = dest.originalProperties;

    const ai = new GoogleGenAI({
        vertexai: true,
        project: project_id,
        location: 'us-central1',
        googleAuthOptions: {
            credentials: { client_email, private_key: private_key.replace(/\\n/g, '\n') }
        }
    });

    const contents = [
        ...safeHistory.map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content || '' }] })),
        { role: 'user', parts: [{ text: safePrompt }] }
    ];

    const result = await ai.models.generateContent({
        model: 'gemini-2.5-flash',
        systemInstruction: { parts: [{ text: systemInstruction }] },
        contents
    });

    return result.text ?? result.candidates?.[0]?.content?.parts?.[0]?.text ?? '';
}

async function callGemini(sessionId, prompt, systemInstruction, history = []) {
    const start = Date.now();
    const viaOrch = await tryOrchestration('gemini', sessionId, prompt, systemInstruction, history);
    if (viaOrch !== null) return { modelId: 'gemini', content: viaOrch, latency: Date.now() - start, via: 'orchestration' };
    try {
        const content = await agenticToolLoop(sessionId, prompt, systemInstruction, history, callGeminiViaGenHub);
        return { modelId: 'gemini', content, latency: Date.now() - start };
    } catch (hubErr) {
        console.warn('callGemini: GenAI Hub failed, falling back to Vertex AI:', hubErr?.message);
        try {
            getStreamSink()?.reset();
            const content = await callGeminiViaVertexAI(prompt, systemInstruction, history);
            getStreamSink()?.delta(content);
            return { modelId: 'gemini', content, latency: Date.now() - start };
        } catch (fallbackErr) {
            console.error('callGemini: Vertex AI fallback also failed:', fallbackErr?.message);
            throw fallbackErr;
        }
    }
}

// ─── Claude ───────────────────────────────────────────────────────────────────
function sanitiseHistoryForClaude(history) {
    const messages = [];

    for (const m of history) {
        if (m.role === 'assistant' && m.toolCalls) {
            messages.push({
                role: 'assistant',
                content: m.toolCalls.map(tc => ({
                    type: 'tool_use',
                    id: tc.id,
                    name: tc.name,
                    input: tc.arguments
                }))
            });
        } else if (m.role === 'tool') {
            messages.push({
                role: 'user',
                content: m.results.map(r => ({
                    type: 'tool_result',
                    tool_use_id: r.toolCallId,
                    content: typeof r.result === 'string'
                        ? r.result
                        : JSON.stringify(r.result)
                }))
            });
        } else if (m.role === 'user' || m.role === 'assistant') {
            messages.push({
                role: m.role,
                content: m.content || ''
            });
        }
    }

    return messages;
}
function applyCacheBreakpoint(history) {
    if (!history.length) return history;

    return history.map((m, idx) => {
        if (idx !== history.length - 1) return m;

        // Already structured content (tool_use/tool_result)
        if (Array.isArray(m.content)) {
            return {
                ...m,
                content: m.content.map((block, i) => {
                    // Only cache text blocks
                    if (block.type === 'text') {
                        return {
                            ...block,
                            cache_control: i === m.content.length - 1
                                ? { type: 'ephemeral' }
                                : undefined
                        };
                    }
                    return block;
                })
            };
        }

        // Plain text message
        return {
            role: m.role,
            content: [
                {
                    type: 'text',
                    text: m.content || '',
                    cache_control: { type: 'ephemeral' }
                }
            ]
        };
    });
}

/**
 * Build a valid Anthropic `messages` array:
 *
 *   [ chat history… , the user's prompt , this turn's tool_use / tool_result pairs… ]
 *
 * The prompt must come BEFORE the tool turns. Putting it last (as the old code did)
 * left a first-turn conversation starting with an assistant tool_use, and the
 * 6-message history window could slice away the user turn or split a
 * tool_use/tool_result pair — both rejected by the API with HTTP 400, which showed
 * up as Claude "sometimes failing" once a request needed 1+ tool calls.
 */
function buildClaudeMessages(prompt, history, maxTokens) {
    const { base, toolTurns } = splitToolTurns(history);

    // Keep this turn's tool pairs whole; if they alone are too large drop the OLDEST pairs.
    const cost = turns => Math.ceil(JSON.stringify(turns).length / CHARS_PER_TOKEN);
    const keptTools = [...toolTurns];
    while (keptTools.length > 2 && cost(keptTools) > maxTokens * 0.6) keptTools.splice(0, 2);

    const { history: trimmed, prompt: safePrompt } = trimContext(
        prompt, normaliseClaudeHistory(base), Math.max(1_000, maxTokens - cost(keptTools))
    );
    const chat   = normaliseClaudeHistory([...trimmed, { role: 'user', content: safePrompt }]);
    let prompt_ = chat[chat.length - 1];
    const images = currentImages();
    if (images.length) {
        prompt_ = {
            role: 'user',
            content: [
                ...images.map(img => ({ type: 'image', source: { type: 'base64', media_type: img.mimeType, data: img.base64 } })),
                { type: 'text', text: prompt_.content }
            ]
        };
    }

    return [...applyCacheBreakpoint(chat.slice(0, -1)), prompt_, ...sanitiseHistoryForClaude(keptTools)];
}

// Converts MCP tools to Anthropic tool format
function mcpToolsToClaudeFormat(tools) {
    const uniqueTools = [
        ...new Map(tools.map(tool => [tool.name, tool])).values()
    ];

    return uniqueTools.map(t => ({
        name: t.name,
        description: t.description || '',
        input_schema: t.parameters || { type: 'object', properties: {} }
    }));
}

// Inner provider fn used by agenticToolLoop for Claude via GenAI Hub.
// Unlike callClaudeViaApiKeyInner, this does NOT take a `model` argument —
// GENHUB_CLAUDE_DEPLOYMENT is a single fixed deployment in SAP AI Core, so
// there is no "simple vs complex" model to pick here (mirrors callGPT4oInner,
// which also always targets one fixed GENHUB_GPT_DEPLOYMENT).
async function callClaudeViaGenHubInner(functionalSpec) {
    return async function (prompt, systemInstruction, history, tools) {
        const systemText = functionalSpec
            ? `${systemInstruction}\n\nFunctional Specification Context:\n${truncateSpec(functionalSpec, 2000, CLAUDE_MAX_SPEC_CHARS)}` // large spreadsheets/documents must not exceed the context window
            : systemInstruction;
        const messages = buildClaudeMessages(prompt, history, MAX_INPUT_TOKENS);

        const body = {
            anthropic_version: 'bedrock-2023-05-31',
            system: systemText,
            max_tokens: MAX_OUTPUT_TOKENS_CLAUDE,
            messages
        };
        if (tools.length > 0) {
            body.tools = mcpToolsToClaudeFormat(tools);
        }

        const plain = async () => {
            const response = await withTransientRetry('callClaude:genhub', () => executeHttpRequest(
                { destinationName: 'GENERATIVE_AI_HUB' },
                {
                    method: 'POST',
                    url: `/inference/deployments/${GENHUB_CLAUDE_DEPLOYMENT}/invoke`,
                    headers: { 'Content-Type': 'application/json', 'AI-Resource-Group': 'default' },
                    data: body,
                    timeout: CLAUDE_TIMEOUT_MS
                },
                { fetchCsrfToken: false }
            ));
            return parseClaudeResponse(response.data, 'genhub');
        };
        const streamed = sink => withTransientRetry('callClaude:genhub:stream', () => attemptStream(sink, async () => {
            const res = await readAnthropicStream(
                await postGenHubStream(`/inference/deployments/${GENHUB_CLAUDE_DEPLOYMENT}/invoke-with-response-stream`, body, CLAUDE_TIMEOUT_MS),
                sink
            );
            if (res.stopReason === 'max_tokens') console.warn(`[callClaude:genhub] output hit max_tokens (${MAX_OUTPUT_TOKENS_CLAUDE})`);
            if (!res.content && !res.toolCalls) throw new Error('Empty response from Claude via GenAI Hub');
            return res;
        }), { retries: 1 });
        return streamOrPlain('callClaude:genhub', streamed, plain);
    };
}

/** Non-streaming Anthropic response → { content, toolCalls }. */
function parseClaudeResponse(data, via) {
    if (data?.stop_reason === 'max_tokens') {
        console.warn(`[callClaude:${via}] output hit max_tokens (${MAX_OUTPUT_TOKENS_CLAUDE}) — response may be cut off`);
    }
    const contentBlocks = data?.content || [];
    const text = contentBlocks.filter(b => b.type === 'text').map(b => b.text).join('');
    const toolUses = contentBlocks.filter(b => b.type === 'tool_use');
    const toolCalls = toolUses.length > 0
        ? toolUses.map(b => ({ id: b.id, name: b.name, arguments: b.input }))
        : null;
    if (!text && !toolCalls) throw new Error(`Empty response from Claude (${via})`);
    return { content: text, toolCalls };
}

// Inner provider fn used by agenticToolLoop for Claude via direct API key
async function callClaudeViaApiKeyInner(model, functionalSpec, apikey, category) {
    return async function (prompt, systemInstruction, history, tools) {
        const messages = buildClaudeMessages(prompt, history, CLAUDE_MAX_INPUT_TOKENS);
        const systemBlocks = require('../utils/helpers').buildClaudeSystemBlocks(functionalSpec, category);

        const body = { model, max_tokens: MAX_OUTPUT_TOKENS_CLAUDE, system: systemBlocks, messages };
        if (tools.length > 0) {
            body.tools = mcpToolsToClaudeFormat(tools);
        }

        const callApi = async (stream) => {
            const response = await fetch('https://api.anthropic.com/v1/messages', {
                method: 'POST',
                headers: {
                    'x-api-key': apikey,
                    'anthropic-version': '2023-06-01',
                    'anthropic-beta': 'prompt-caching-2024-07-31',
                    'content-type': 'application/json'
                },
                body: JSON.stringify(stream ? { ...body, stream: true } : body),
                signal: AbortSignal.timeout(CLAUDE_TIMEOUT_MS)
            });

            if (!response.ok) {
                const errBody = await response.text().catch(() => '');
                throw Object.assign(new Error(`Claude API returned ${response.status}: ${errBody.slice(0, 500)}`), {
                    status: response.status,
                    retryAfter: Number(response.headers.get('retry-after')) || 0
                });
            }
            return stream ? response.body : response.json();
        };
        const plainApi = async () => parseClaudeResponse(await withTransientRetry('callClaude:api', () => callApi(false)), 'api');
        const streamedApi = sink => withTransientRetry('callClaude:api:stream', () => attemptStream(sink, async () => {
            const res = await readAnthropicStream(await callApi(true), sink);
            if (!res.content && !res.toolCalls) throw new Error('Empty response from Claude API');
            return res;
        }), { retries: 1 });
        return streamOrPlain('callClaude:api', streamedApi, plainApi);
    };
}


async function callClaude(sessionId, prompt, history = [], model = CLAUDE_MODEL_SIMPLE, functionalSpec = null, category = null) {
    const start = Date.now();
    const systemInstruction = require('./prompt-registry').getSystemInstruction(category, 'claude');

    // NOTE: GenHub always calls one fixed deployment (GENHUB_CLAUDE_DEPLOYMENT),
    // so `model` (simple vs complex) has no effect here — it only matters for
    // the direct API-key fallback below, where the model id is sent explicitly.
    const orchSystem = functionalSpec
        ? `${systemInstruction}\n\nFunctional Specification Context:\n${truncateSpec(functionalSpec, 2000, CLAUDE_MAX_SPEC_CHARS)}`
        : systemInstruction;
    const viaOrch = await tryOrchestration('claude', sessionId, prompt, orchSystem, history,
        { complex: model === require('../utils/constants').CLAUDE_MODEL_COMPLEX, systemInstruction: orchSystem });
    if (viaOrch !== null) return { modelId: 'claude', content: viaOrch, latency: Date.now() - start, model: 'orchestration', via: 'orchestration' };

    const sink = getStreamSink();
    const mark = sink ? sink.mark() : 0;
    try {
        const providerFn = await callClaudeViaGenHubInner(functionalSpec);
        const content = await agenticToolLoop(sessionId, prompt, systemInstruction, history, providerFn);
        return { modelId: 'claude', content, latency: Date.now() - start, model: 'genhub-fixed-deployment' };
    } catch (hubErr) {
        console.warn(`callClaude: GenAI Hub failed, falling back to API key | session=${sessionId || 'none'} ${describeError(hubErr)}`);
        sink?.rollbackTo(mark);
        try {
            const dest = await getCachedDestination('claude_api');
            const apikey = dest.originalProperties?.apikey;
            if (!apikey) throw new Error('Claude API key destination is not configured correctly.');

            const providerFn = await callClaudeViaApiKeyInner(model, functionalSpec, apikey, category);
            const content = await agenticToolLoop(sessionId, prompt, systemInstruction, history, providerFn);
            return { modelId: 'claude', content, latency: Date.now() - start, model };
        } catch (fallbackErr) {
            console.error(`callClaude: fallback also failed | session=${sessionId || 'none'} ${describeError(fallbackErr)} | original GenAI Hub error: ${describeError(hubErr)}`);
            throw fallbackErr;
        }
    }
}

// ─── GPT-4o ───────────────────────────────────────────────────────────────────

function mcpToolsToGPTFormat(tools) {
    const uniqueTools = [
        ...new Map(tools.map(tool => [tool.name, tool])).values()
    ];

    return uniqueTools.map(t => ({
        type: 'function',
        function: {
            name: t.name,
            description: t.description || '',
            parameters: t.parameters || { type: 'object', properties: {} }
        }
    }));
}

// Serialises agentic history into the flat OpenAI messages array format.
// tool-call turns become an assistant message with tool_calls + individual
// tool messages for each result.
function buildGPTMessages(systemInstruction, history, prompt) {
    const messages = [{ role: 'system', content: systemInstruction }];

    for (const m of history) {
        if (m.role === 'assistant' && m.toolCalls) {
            messages.push({
                role: 'assistant',
                content: m.content || null,
                tool_calls: m.toolCalls.map(tc => ({
                    id: tc.id,
                    type: 'function',
                    function: { name: tc.name, arguments: JSON.stringify(tc.arguments) }
                }))
            });
        } else if (m.role === 'tool') {
            for (const r of m.results) {
                messages.push({
                    role: 'tool',
                    tool_call_id: r.toolCallId,
                    content: r.result
                });
            }
        } else if (m.role === 'user' || m.role === 'assistant') {
            messages.push({ role: m.role, content: m.content || '' });
        }
    }

    const images = currentImages();
    messages.push(images.length
        ? { role: 'user', content: [{ type: 'text', text: prompt }, ...images.map(img => ({ type: 'image_url', image_url: { url: `data:${img.mimeType};base64,${img.base64}` } }))] }
        : { role: 'user', content: prompt });
    return messages;
}

// Inner provider fn used by agenticToolLoop for GPT-4o
function callGPT4oInner(systemInstruction) {
    return async function (prompt, _sysInstr, history, tools) {
        const { history: safeHistory, prompt: safePrompt } = trimContext(prompt, history, GPT_MAX_INPUT_TOKENS);
        const messages = buildGPTMessages(systemInstruction, safeHistory, safePrompt);

        // GPT-5 / o-series reasoning models reject custom temperature and use max_completion_tokens.
        const isReasoningModel = require('./orchestration-provider').isReasoningModel(GPT_MODEL);
        const body = isReasoningModel
            ? { model: GPT_MODEL, messages, max_completion_tokens: MAX_OUTPUT_TOKENS_GPT }
            : { model: GPT_MODEL, temperature: 0.3, messages, max_tokens: MAX_OUTPUT_TOKENS_GPT };
        if (tools.length > 0) {
            body.tools = mcpToolsToGPTFormat(tools);
            body.tool_choice = 'auto';
        }

        const url = `/inference/deployments/${GENHUB_GPT_DEPLOYMENT}/chat/completions?api-version=${GENHUB_GPT_API_VERSION}`;
        const streamed = sink => withTransientRetry('callGPT:stream', () => attemptStream(sink, async () => {
            const res = await readOpenAIStream(await postGenHubStream(url, { ...body, stream: true }, CLAUDE_TIMEOUT_MS), sink);
            if (!res.content && !res.toolCalls) throw new Error('Empty response from GPT');
            return res;
        }), { retries: 1 });
        return streamOrPlain('callGPT', streamed, () => plainGPT(url, body));
    };
}

async function plainGPT(url, body) {
    {
        const response = await withTransientRetry('callGPT', () => executeHttpRequest(
            { destinationName: 'GENERATIVE_AI_HUB' },
            {
                method: 'POST',
                url,
                headers: { 'Content-Type': 'application/json', 'AI-Resource-Group': 'default' },
                data: body,
                timeout: CLAUDE_TIMEOUT_MS
            },
            { fetchCsrfToken: false }
        ));

        const choice = response.data?.choices?.[0];
        const message = choice?.message || {};
        const text = message.content || '';
        const rawCalls = message.tool_calls || [];
        const toolCalls = rawCalls.length > 0
            ? rawCalls.map(tc => ({
                id: tc.id,
                name: tc.function.name,
                arguments: JSON.parse(tc.function.arguments || '{}')
            }))
            : null;

        if (!text && !toolCalls) throw new Error('Empty response from GPT-4o');
        return { content: text, toolCalls };
    }
}

async function callGPT4o(sessionId, prompt, systemInstruction, history = []) {
    const start = Date.now();
    const viaOrch = await tryOrchestration('gpt4o', sessionId, prompt, systemInstruction, history);
    if (viaOrch !== null) return { modelId: 'gpt4o', content: viaOrch, latency: Date.now() - start, via: 'orchestration' };
    try {
        const providerFn = callGPT4oInner(systemInstruction);
        const content = await agenticToolLoop(sessionId, prompt, systemInstruction, history, providerFn);
        return { modelId: 'gpt4o', content, latency: Date.now() - start };
    } catch (err) {
        console.error('callGPT4o error:', err?.message);
        throw err;
    }
}

// ─── Perplexity / SAP GenAI Hub (Sonar) ───────────────────────────────────────
async function callSAPGenAIHub(sessionId, prompt, systemInstruction, history = []) {
    const start = Date.now();
    // Sonar has no function calling — run it through orchestration without tools.
    const viaOrch = await tryOrchestration('perplexity', sessionId, prompt, systemInstruction, history, { noTools: true });
    if (viaOrch !== null) return { modelId: 'perplexity', content: viaOrch, latency: Date.now() - start, via: 'orchestration' };
    try {
        const openai = await cds.connect.to('perplexity');
        const messages = [
            { role: 'system', content: systemInstruction },
            ...history,
            { role: 'user', content: prompt }
        ];
        const response = await openai.send({
            query: 'POST /chat/completions?api-version=2024-02-15-preview',
            data: { model: 'sonar', max_tokens: 2000, temperature: 0.5, messages },
            headers: { 'AI-Resource-Group': 'default', 'Content-Type': 'application/json' }
        });

        const content = response.choices?.[0]?.message?.content;
        if (!content) throw new Error('Empty response from Perplexity');
        getStreamSink()?.delta(content);
        return { modelId: 'perplexity', content, latency: Date.now() - start };
    } catch (err) {
        console.error('callSAPGenAIHub error:', err?.message);
        throw err;
    }
}

module.exports = { callGemini, callClaude, callGPT4o, callSAPGenAIHub, resolveClaudeModel, buildClaudeMessages, withTransientRetry };