'use strict';
const { getDestination } = require('@sap-cloud-sdk/connectivity');
const {
    MAX_INPUT_TOKENS, CHARS_PER_TOKEN, MAX_HISTORY_MESSAGES,
    CLAUDE_MODEL_COMPLEX, CLAUDE_MODEL_SIMPLE, GLOBAL_SYSTEM_INSTRUCTION, GENERAL_SYSTEM_INSTRUCTION,
    GENHUB_GEMINI_DEPLOYMENT, GENHUB_CLAUDE_DEPLOYMENT,
    CLAUDE_MAX_INPUT_TOKENS, GPT_MAX_INPUT_TOKENS, MAX_OUTPUT_TOKENS_CLAUDE, CLAUDE_MAX_SPEC_CHARS, GENHUB_GPT_DEPLOYMENT
} = require('./constants');

// ─── Destination cache ────────────────────────────────────────────────────────
const DEST_CACHE     = new Map();
const DEST_CACHE_TTL = 5 * 60 * 1000; // 5 minutes

async function getCachedDestination(name) {
    const now    = Date.now();
    const cached = DEST_CACHE.get(name);
    if (cached && cached.expiresAt > now) return cached.dest;

    const dest = await getDestination({ destinationName: name });
    DEST_CACHE.set(name, { dest, expiresAt: now + DEST_CACHE_TTL });
    return dest;
}

// ─── Context trimming ─────────────────────────────────────────────────────────
/**
 * Trim conversation history + prompt to stay within token budget.
 * Removes oldest messages first (always keeps user's current prompt).
 */
function trimContext(prompt, history, maxTokens = MAX_INPUT_TOKENS) {
    let trimmed = history.slice(-MAX_HISTORY_MESSAGES);

    // Correctly estimate token cost for ALL message shapes:
    //   - Plain text messages:               { role, content: string }
    //   - Agentic assistant turns:           { role: 'assistant', toolCalls: [...], content: '' }
    //   - Agentic tool result turns:         { role: 'tool', results: [...] }
    //   - Claude-sanitised tool_use turns:   { role: 'assistant', content: [{type:'tool_use',...}] }
    //   - Claude-sanitised tool_result turns:{ role: 'user',      content: [{type:'tool_result',...}] }
    function messageTokens(m) {
        if (typeof m.content === 'string') {
            // Also account for toolCalls on assistant turns
            const tcCost = m.toolCalls ? JSON.stringify(m.toolCalls).length : 0;
            return Math.ceil((m.content.length + tcCost) / CHARS_PER_TOKEN);
        }
        if (Array.isArray(m.content)) {
            // Claude structured content blocks
            return Math.ceil(JSON.stringify(m.content).length / CHARS_PER_TOKEN);
        }
        if (m.results) {
            // Tool result turns { role: 'tool', results: [...] }
            return Math.ceil(JSON.stringify(m.results).length / CHARS_PER_TOKEN);
        }
        return 0;
    }

    const promptTokens = Math.ceil(prompt.length / CHARS_PER_TOKEN);
    let historyTokens  = trimmed.reduce((acc, m) => acc + messageTokens(m), 0);

    // Remove oldest messages until we fit within budget.
    // IMPORTANT: always remove in pairs when an assistant tool-call turn is
    // followed by its tool-result turn — orphaning either side causes provider errors.
    while (trimmed.length > 0 && (promptTokens + historyTokens) > maxTokens) {
        // Find the oldest tool-call pair or plain message to drop
        const firstIsToolCall = trimmed[0]?.toolCalls || (Array.isArray(trimmed[0]?.content) && trimmed[0]?.content?.some(b => b.type === 'tool_use'));
        const secondIsToolResult = trimmed[1]?.role === 'tool' || (Array.isArray(trimmed[1]?.content) && trimmed[1]?.content?.some(b => b.type === 'tool_result'));

        if (firstIsToolCall && secondIsToolResult && trimmed.length >= 2) {
            // Drop the pair together to keep history consistent
            historyTokens -= messageTokens(trimmed[0]) + messageTokens(trimmed[1]);
            trimmed.splice(0, 2);
        } else {
            historyTokens -= messageTokens(trimmed[0]);
            trimmed.shift();
        }
    }

    let finalPrompt = prompt;
    if (promptTokens > maxTokens) {
        const maxChars = maxTokens * CHARS_PER_TOKEN;
        finalPrompt    = prompt.slice(0, maxChars) + '\n\n[PROMPT TRUNCATED — PLEASE BREAK INTO SMALLER PARTS]';
        console.warn(`trimContext: prompt truncated to ${maxChars} chars`);
    }

    return { history: trimmed, prompt: finalPrompt };
}

// ─── Claude conversation shaping ──────────────────────────────────────────────
/**
 * Split an agentic history into the plain chat history and the tool turns of the
 * CURRENT request. Stored (DB) history never contains tool turns, so the first
 * assistant-toolCalls / tool message marks where this turn's tool loop begins.
 */
function splitToolTurns(history) {
    const idx = history.findIndex(m => m.toolCalls || m.role === 'tool');
    return idx === -1
        ? { base: history, toolTurns: [] }
        : { base: history.slice(0, idx), toolTurns: history.slice(idx) };
}

/**
 * Make plain chat history acceptable to the Anthropic Messages API:
 *   - no blank messages (blank text blocks are rejected, esp. with cache_control)
 *   - consecutive same-role messages are merged (a failed turn can leave two user messages in a row)
 *   - the first message must be a user message (a trimmed window can start with an assistant reply)
 */
function normaliseClaudeHistory(history) {
    const merged = [];
    for (const m of history) {
        if ((m.role !== 'user' && m.role !== 'assistant') || typeof m.content !== 'string' || !m.content.trim()) continue;
        const last = merged[merged.length - 1];
        if (last && last.role === m.role) last.content = `${last.content}\n\n${m.content}`;
        else merged.push({ role: m.role, content: m.content });
    }
    while (merged.length && merged[0].role !== 'user') merged.shift();
    return merged;
}

// ─── Spec truncation ──────────────────────────────────────────────────────────
function truncateSpec(spec, reserve = 1000, maxChars = MAX_INPUT_TOKENS * CHARS_PER_TOKEN) {
    const limit = maxChars - reserve;
    return spec.length > limit
        ? spec.slice(0, limit) + '\n\n[DOCUMENT TRUNCATED DUE TO LENGTH]'
        : spec;
}

// ─── Prompt building ──────────────────────────────────────────────────────────
function buildPromptWithContext(prompt, functionalSpec) {
    if (!functionalSpec) return prompt;
    return `${prompt}\n\nFunctional Specification Context:\n${truncateSpec(functionalSpec, prompt.length + 1000)}`;
}

function buildClaudeSystemBlocks(functionalSpec, category) {
    const isGeneral = (category || '').toString().toLowerCase() === 'general';
    const systemText = isGeneral ? GENERAL_SYSTEM_INSTRUCTION : GLOBAL_SYSTEM_INSTRUCTION;
    const blocks = [{ type: 'text', text: systemText, cache_control: { type: 'ephemeral' } }];
    if (functionalSpec) {
        blocks.push({
            type:          'text',
            text:          `Functional Specification Context:\n${truncateSpec(functionalSpec, 2000, CLAUDE_MAX_SPEC_CHARS)}`,
            cache_control: { type: 'ephemeral' }
        });
    }
    return blocks;
}

// ─── Model resolution ─────────────────────────────────────────────────────────
function resolveClaudeModel(category) {
    return (category || '').toString().toLowerCase().includes('complex')
        ? CLAUDE_MODEL_COMPLEX
        : CLAUDE_MODEL_SIMPLE;
}

// ─── Retry prompt construction ────────────────────────────────────────────────
/**
 * Fix-pass prompt built from REAL check results: SAP compiler messages (when a system is
 * connected) and the released-API / parser findings.
 */
function buildRetryPrompt({ offlineFeedback = '', sapFeedback = '', invalidObjects = [], attempt = 1 }) {
    const toReplace     = invalidObjects.filter(obj => obj.successor);
    const noSuccessor   = invalidObjects.filter(obj => !obj.successor);

    const replacementLines = toReplace.map(obj => `- Replace '${obj.name}' with the released successor '${obj.successor}' (adapt field names to the successor's fields).`);
    const blockedLines     = noSuccessor.map(obj => `- '${obj.name}' (${obj.reason}) must not be used. Use a released object with the same purpose; if a lookup tool is available, use it.`);

    return [
        `Your previous answer did not pass verification (fix pass ${attempt}).`,
        sapFeedback ? 'The code was compiled on the connected SAP system and the compiler reported errors. These messages are authoritative.' : '',
        'Fix EVERY issue below. Keep all requested functionality — never delete logic to make an error disappear.',
        'Return the complete corrected answer in the same format as before (short description, every object in full in its own ```abap block, assumptions). Do not mention this verification step.',
        '',
        sapFeedback ? `### SAP Compiler Errors\n${sapFeedback}` : '',
        offlineFeedback ? `### Released-API / Parser Findings\n${offlineFeedback}` : '',
        replacementLines.length ? '\n### Required Replacements\n' + replacementLines.join('\n') : '',
        blockedLines.length     ? '\n### Objects That Must Be Removed\n' + blockedLines.join('\n') : ''
    ].filter(Boolean).join('\n');
}

function buildFinalReport(generatedText, feedback) {
    return [
        generatedText,
        '',
        '---',
        '### ⚠️ Validation Report (All Retry Attempts Exhausted)',
        '',
        feedback
    ].join('\n');
}

module.exports = {
    getCachedDestination, trimContext, truncateSpec, buildPromptWithContext, splitToolTurns, normaliseClaudeHistory,
    buildClaudeSystemBlocks, resolveClaudeModel, buildRetryPrompt, buildFinalReport,
    GLOBAL_SYSTEM_INSTRUCTION, GENERAL_SYSTEM_INSTRUCTION,
    GENHUB_GEMINI_DEPLOYMENT, GENHUB_CLAUDE_DEPLOYMENT,
    CLAUDE_MAX_INPUT_TOKENS, GPT_MAX_INPUT_TOKENS, MAX_OUTPUT_TOKENS_CLAUDE,
    CLAUDE_MODEL_SIMPLE, CLAUDE_MODEL_COMPLEX,GENHUB_GPT_DEPLOYMENT
};