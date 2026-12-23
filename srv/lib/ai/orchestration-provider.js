'use strict';
/**
 * GenAI Hub Orchestration Service as a model provider (one API for every model).
 *
 * Opt-in per model, with automatic fallback to the existing direct path if orchestration fails:
 *   USE_ORCHESTRATION=gpt4o,gemini          (or "all"; empty = off)
 *   ORCHESTRATION_ONLY=true                 do not fall back to the direct path
 *   ORCHESTRATION_DEPLOYMENT_ID=…           optional; otherwise resolved from the resource group
 *
 * Model names (as listed in the GenAI Hub model library):
 *   ORCH_MODEL_CLAUDE=anthropic--claude-4.6-sonnet   ORCH_MODEL_CLAUDE_COMPLEX=anthropic--claude-4.6-opus
 *   ORCH_MODEL_GPT4O=gpt-5.2   ORCH_MODEL_GEMINI=gemini-2.5-pro   ORCH_MODEL_PERPLEXITY=sonar
 *
 * Module features (all optional):
 *   ORCH_FALLBACK_MODELS=gpt-5.2,gemini-2.5-pro    tried in order by the service if the primary fails
 *   ORCH_MASKING=on                                 SAP Data Privacy Integration, pseudonymization
 *   ORCH_MASKING_ENTITIES=profile-email,profile-phone,…
 *   ORCH_FILTERING=on                               Azure Content Safety on input and output
 */
const { getStreamSink } = require('./stream');
const { trimContext, splitToolTurns } = require('../utils/helpers');
const { getRequestContext } = require('../data/context');

const MODEL_KEYS = ['claude', 'gpt4o', 'gemini', 'perplexity'];
const enabledFor = new Set(
    String(process.env.USE_ORCHESTRATION || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean)
        .flatMap(s => (s === 'all' ? MODEL_KEYS : [s]))
);
const ORCHESTRATION_ONLY = String(process.env.ORCHESTRATION_ONLY || '').toLowerCase() === 'true';
const DESTINATION = { destinationName: process.env.GENAI_HUB_DESTINATION || 'GENERATIVE_AI_HUB' };
const RESOURCE_GROUP = process.env.AI_RESOURCE_GROUP || 'default';
const TIMEOUT_MS = Number(process.env.ORCH_TIMEOUT_MS) || 180_000;
const MAX_OUTPUT_TOKENS = Number(process.env.ORCH_MAX_OUTPUT_TOKENS) || 16_000;
const MAX_INPUT_TOKENS = Number(process.env.ORCH_MAX_INPUT_TOKENS) || 100_000;

const DEFAULT_MODELS = {
    claude: 'anthropic--claude-4.6-sonnet',
    claudeComplex: 'anthropic--claude-4.6-opus',
    gpt4o: 'gpt-5.2',
    gemini: 'gemini-2.5-pro',
    perplexity: 'sonar'
};
const DEFAULT_MASKING_ENTITIES = [
    'profile-email', 'profile-phone', 'profile-iban', 'profile-credit-card-number',
    'profile-nationalid', 'profile-ssn', 'profile-passport', 'profile-username-password', 'profile-address'
];

const isEnabled = modelId => enabledFor.has(String(modelId || '').toLowerCase());

function modelNameFor(modelId, { complex = false } = {}) {
    const id = String(modelId || '').toLowerCase();
    const fromPortal = require('../admin/config').modelName(id === 'claude' && complex ? 'claudeComplex' : id);
    if (fromPortal) return fromPortal;
    if (id === 'claude' && complex) return process.env.ORCH_MODEL_CLAUDE_COMPLEX || DEFAULT_MODELS.claudeComplex;
    return process.env[`ORCH_MODEL_${id.toUpperCase()}`] || DEFAULT_MODELS[id] || DEFAULT_MODELS.gpt4o;
}

/**
 * GPT-5 and later (gpt-5.x, gpt-6.x …) and o-series are reasoning models: they reject custom
 * temperature / max_tokens. Override with ORCH_REASONING_MODELS=regex if a new family appears.
 */
const RE_REASONING = new RegExp(process.env.ORCH_REASONING_MODELS || '^(gpt-([5-9]|\\d{2,})|o\\d)', 'i');
const isReasoningModel = name => RE_REASONING.test(String(name || ''));

function modelParams(name) {
    if (isReasoningModel(name)) return {};
    return { max_tokens: MAX_OUTPUT_TOKENS, temperature: 0.3 };
}

function buildModules() {
    const mods = {};
    if (String(process.env.ORCH_MASKING || '').toLowerCase() === 'on') {
        const { buildDpiMaskingProvider } = require('@sap-ai-sdk/orchestration');
        const entities = String(process.env.ORCH_MASKING_ENTITIES || '').split(',').map(s => s.trim()).filter(Boolean);
        mods.masking = {
            masking_providers: [buildDpiMaskingProvider({
                method: 'pseudonymization',
                entities: (entities.length ? entities : DEFAULT_MASKING_ENTITIES).map(type => ({ type }))
            })]
        };
    }
    if (String(process.env.ORCH_FILTERING || '').toLowerCase() === 'on') {
        const { buildAzureContentSafetyFilter } = require('@sap-ai-sdk/orchestration');
        mods.filtering = {
            input:  { filters: [buildAzureContentSafetyFilter('input')] },
            output: { filters: [buildAzureContentSafetyFilter('output')] }
        };
    }
    return mods;
}

function toolsToOrchestration(tools) {
    const unique = [...new Map((tools || []).map(t => [t.name, t])).values()];
    return unique.map(t => ({
        type: 'function',
        function: { name: t.name, description: t.description || '', parameters: t.parameters || { type: 'object', properties: {} } }
    }));
}

/** "{{" starts a template placeholder in the orchestration service; break it up in templated text. */
const escapeTemplate = s => (typeof s === 'string' ? s.replace(/\{\{/g, '{ {') : s);

/**
 * Orchestration (OpenAI-style) messages:
 *   [system, ...chat history, user prompt, ...this turn's tool calls/results]
 * The prompt is placed BEFORE this turn's tool turns (same fix as for Claude).
 */
function buildMessages(systemInstruction, prompt, history, images) {
    const { base, toolTurns } = splitToolTurns(history);
    const out = [{ role: 'system', content: systemInstruction }];
    for (const m of base) {
        if ((m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim()) {
            out.push({ role: m.role, content: m.content });
        }
    }
    out.push(images.length
        ? { role: 'user', content: [{ type: 'text', text: prompt }, ...images.map(img => ({ type: 'image_url', image_url: { url: `data:${img.mimeType};base64,${img.base64}` } }))] }
        : { role: 'user', content: prompt });
    for (const m of toolTurns) {
        if (m.role === 'assistant' && m.toolCalls) {
            out.push({
                role: 'assistant',
                content: m.content || '',
                tool_calls: m.toolCalls.map(tc => ({ id: tc.id, type: 'function', function: { name: tc.name, arguments: JSON.stringify(tc.arguments || {}) } }))
            });
        } else if (m.role === 'tool') {
            for (const r of m.results) out.push({ role: 'tool', tool_call_id: r.toolCallId, content: typeof r.result === 'string' ? r.result : JSON.stringify(r.result) });
        }
    }
    return out;
}

/**
 * The SDK templates `messages`; `messagesHistory` is sent as-is. Only the final message is
 * templated (with "{{" escaped), so user code containing braces is never misread as a placeholder.
 */
function splitForRequest(messages) {
    const last = { ...messages[messages.length - 1] };
    if (typeof last.content === 'string') last.content = escapeTemplate(last.content);
    else if (Array.isArray(last.content)) last.content = last.content.map(p => (p.type === 'text' ? { ...p, text: escapeTemplate(p.text) } : p));
    return { messagesHistory: messages.slice(0, -1), messages: [last] };
}

function buildConfig(primaryModel, tools) {
    const fallbacks = String(process.env.ORCH_FALLBACK_MODELS || '').split(',').map(s => s.trim()).filter(Boolean).filter(n => n !== primaryModel);
    const modules = buildModules();
    const orchTools = toolsToOrchestration(tools);
    const one = name => ({
        promptTemplating: {
            model: { name, params: modelParams(name) },
            ...(orchTools.length ? { prompt: { template: [], tools: orchTools } } : {})
        },
        ...modules
    });
    return fallbacks.length ? [one(primaryModel), ...fallbacks.map(one)] : one(primaryModel);
}

function parseToolCalls(raw) {
    if (!raw?.length) return null;
    return raw.map(tc => {
        let args;
        try { args = typeof tc.function?.arguments === 'string' ? JSON.parse(tc.function.arguments || '{}') : (tc.function?.arguments || {}); } catch { args = {}; }
        return { id: tc.id, name: tc.function?.name, arguments: args };
    });
}

/**
 * Provider fn for agenticToolLoop: (prompt, systemInstruction, history, tools) → { content, toolCalls }.
 * @param {string} modelId  claude | gpt4o | gemini | perplexity
 * @param {{ complex?: boolean, systemInstruction?: string }} [opts]
 */
function orchestrationProvider(modelId, opts = {}) {
    const primary = modelNameFor(modelId, opts);
    return async function (prompt, systemInstruction, history, tools) {
        const { OrchestrationClient } = require('@sap-ai-sdk/orchestration');
        const sys = opts.systemInstruction || systemInstruction;
        const { history: safeHistory, prompt: safePrompt } = trimContext(prompt, history, MAX_INPUT_TOKENS);
        const images = getRequestContext()?.images || [];
        const request = splitForRequest(buildMessages(sys, safePrompt, safeHistory, images));

        const deploymentConfig = process.env.ORCHESTRATION_DEPLOYMENT_ID
            ? { deploymentId: process.env.ORCHESTRATION_DEPLOYMENT_ID, resourceGroup: RESOURCE_GROUP }
            : { resourceGroup: RESOURCE_GROUP };
        const client = new OrchestrationClient(buildConfig(primary, tools), deploymentConfig, DESTINATION);

        const sink = getStreamSink();
        if (sink) {
            const mark = sink.mark();
            try {
                const ac = new AbortController();
                const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
                try {
                    const res = await client.stream(request, ac.signal);
                    for await (const chunk of res.stream) {
                        const delta = chunk.getDeltaContent?.();
                        if (delta) sink.delta(delta);
                    }
                    const content = res.getContent?.() || '';
                    const toolCalls = parseToolCalls(res.getToolCalls?.());
                    if (!content && !toolCalls) throw new Error(`Empty response from orchestration (${primary})`);
                    return { content, toolCalls };
                } finally {
                    clearTimeout(timer);
                }
            } catch (err) {
                if (sink.mark() !== mark) { sink.rollbackTo(mark); throw err; }
                console.warn(`[orchestration:${primary}] streaming failed before output, using non-streaming request: ${err?.message}`);
            }
        }

        const res = await client.chatCompletion(request, { timeout: TIMEOUT_MS });
        const content = res.getContent() || '';
        const toolCalls = parseToolCalls(res.getToolCalls());
        if (!content && !toolCalls) throw new Error(`Empty response from orchestration (${primary})`);
        sink?.delta(content);
        return { content, toolCalls };
    };
}

function status() {
    return { enabledFor: [...enabledFor], orchestrationOnly: ORCHESTRATION_ONLY, models: Object.fromEntries(MODEL_KEYS.map(k => [k, modelNameFor(k)])) };
}

module.exports = { orchestrationProvider, isEnabled, isReasoningModel, ORCHESTRATION_ONLY, modelNameFor, buildMessages, splitForRequest, buildConfig, toolsToOrchestration, status };
