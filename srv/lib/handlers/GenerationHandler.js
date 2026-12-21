'use strict';
const { callGemini, callClaude, callGPT4o, callSAPGenAIHub, resolveClaudeModel } = require('../ai/llm-provider');
const { performValidation } = require('../abap/validation');
const { checkOnSapSystem } = require('../abap/sap-check');
const { buildPromptWithContext, buildRetryPrompt } = require('../utils/helpers');
const { getSystemInstruction } = require('../ai/prompt-registry');
const { MAX_RETRIES, CLAUDE_MODEL_SIMPLE, SAP_RELEASE_VERSION, ABAP_TARGET } = require('../utils/constants');
const { getStreamSink } = require('../ai/stream');
const { recordUsage, getUsageMeta } = require('../usage/usage');

/**
 * ABAP generation loop:
 *
 *   generate → [offline released-API + parser check] ∥ [compile on the connected SAP system]
 *            → clean?  return answer + verification footer
 *            → errors? feed the REAL messages back and regenerate (up to MAX_RETRIES attempts)
 *
 * The checks run in code, every time — they do not depend on the model deciding to call a tool.
 */

function logAttempt(sessionId, modelId, attempt, outcome, extra = {}) {
    console.log(`[GenerationHandler] attempt=${attempt + 1} modelId=${modelId} sessionId=${sessionId || 'none'} outcome=${outcome}` +
        (Object.keys(extra).length ? ` ${JSON.stringify(extra)}` : ''));
}

/** Markdown footer shown under every ABAP answer: what was verified, and how. */
function buildVerificationFooter(offline, sap, { exhausted }) {
    const lines = ['', '---', `**Verification**${exhausted ? ' — issues remained after all fix attempts' : ''}`];

    if (sap.status === 'passed')           lines.push(`- ✅ **Compiled on the connected SAP system:** ${sap.summary}`);
    else if (sap.status === 'failed')      lines.push(`- ❌ **SAP compiler:** ${sap.summary}`);
    else if (sap.status === 'unavailable') lines.push(`- ⚠️ **SAP compile check unavailable:** ${sap.summary}`);
    else                                   lines.push(`- ⚪ **Not compiled on SAP:** ${sap.summary}. Connect an SAP system to have the code compiled before you see it.`);

    const listName = `SAP released-API list (${SAP_RELEASE_VERSION})`;
    if (!offline.repoErrors.length) lines.push(`- ✅ **${ABAP_TARGET === 'cloud' ? 'ABAP Cloud' : 'API'} check:** no unreleased or deprecated objects found in the ${listName}`);
    else lines.push(`- ❌ **${listName}:** ${offline.repoErrors.map(e => e.obj).join(', ')}`);

    if (offline.syntaxErrors.length) lines.push(`- ❌ **Offline parser (abaplint):** ${offline.syntaxErrors.length} structural error(s)`);

    if (exhausted) {
        const details = [offline.internalFeedback, sap.feedback && `### SAP Compiler Errors\n${sap.feedback}`].filter(Boolean).join('\n\n');
        if (details) lines.push('', '**Remaining issues** (review before using this code)', '', details.replace(/^### /gm, '##### '));
    }
    return lines.join('\n');
}

/** One line for the progress trail: what the checks found. */
function describeChecks({ offline, sap }) {
    const parts = [];
    if (offline.repoErrors.length) parts.push(`not released: ${offline.repoErrors.map(e => e.obj).slice(0, 4).join(', ')}`);
    else parts.push('released APIs only');
    if (offline.syntaxErrors.length) parts.push(`${offline.syntaxErrors.length} parser error(s)`);
    if (sap.status === 'passed') parts.push('compiles on SAP');
    else if (sap.status === 'failed') parts.push('SAP compiler errors');
    else if (sap.status === 'unavailable') parts.push('SAP compile check unavailable');
    return parts.join('; ');
}

async function runChecks(sessionId, text) {
    const [offline, sap] = await Promise.all([
        performValidation(text),
        checkOnSapSystem(sessionId, text).catch(err => {
            console.warn('[GenerationHandler] SAP check failed:', err?.message);
            return { status: 'unavailable', objects: [], feedback: '', summary: err?.message || 'error' };
        })
    ]);
    return { offline, sap, clean: !offline.isInvalid && sap.status !== 'failed' };
}

async function generateInner(sessionId, modelId, prompt, history, category, functionalSpec, usage) {
    const normalizedModelId = (modelId || '').toLowerCase();
    const isGeneral = (category || '').toString().toLowerCase() === 'general';
    const claudeModel = resolveClaudeModel(category);
    const nonClaudeSystemInstruction = getSystemInstruction(category, normalizedModelId);
    let currentPrompt = normalizedModelId === 'claude' ? prompt : buildPromptWithContext(prompt, functionalSpec);
    const internalHistory = [...history];

    const callModel = async (p, h, useCheaperModel) => {
        usage.attempts++;
        usage.inputChars += (p?.length || 0) + JSON.stringify(h || []).length + (functionalSpec?.length || 0) + 4_000;
        const out = await callModelRaw(p, h, useCheaperModel);
        usage.outputChars += out?.length || 0;
        return out;
    };
    const callModelRaw = async (p, h, useCheaperModel) => {
        switch (normalizedModelId) {
            case 'gemini':
                return (await callGemini(sessionId, p, nonClaudeSystemInstruction, h)).content;
            case 'claude': {
                // Fix passes are refinements, not fresh complex generation — the cheaper model is usually enough.
                const modelForThisCall = useCheaperModel ? CLAUDE_MODEL_SIMPLE : claudeModel;
                return (await callClaude(sessionId, p, h, modelForThisCall, functionalSpec, category)).content;
            }
            case 'gpt4o':
                return (await callGPT4o(sessionId, p, nonClaudeSystemInstruction, h)).content;
            default:
                return (await callSAPGenAIHub(sessionId, p, nonClaudeSystemInstruction, h)).content;
        }
    };

    // 'general' is a conversational / tool-use flow — no ABAP verification loop.
    if (isGeneral) { usage.outcome = 'general'; return callModel(currentPrompt, internalHistory, false); }

    let last = null;
    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
        if (attempt > 0) getStreamSink()?.reset();   // a fix pass replaces the previous attempt on screen
        const generatedText = await callModel(currentPrompt, internalHistory, attempt > 0);
        const sink = getStreamSink();
        const verifyId = `verify-${attempt + 1}`;
        const hasCode = /```abap/i.test(generatedText);
        if (hasCode) sink?.step(verifyId, attempt === 0 ? 'Checking the code' : `Checking the fix (pass ${attempt + 1})`, 'running');
        const checks = await runChecks(sessionId, generatedText);
        if (hasCode) sink?.step(verifyId, attempt === 0 ? 'Checking the code' : `Checking the fix (pass ${attempt + 1})`,
            checks.clean ? 'done' : 'error', describeChecks(checks));
        last = { text: generatedText, ...checks };

        // A prose answer (explanation, design question) has nothing to compile.
        if (!checks.offline.hasAbap) {
            logAttempt(sessionId, normalizedModelId, attempt, 'no-abap');
            usage.outcome = 'no-abap';
            return generatedText;
        }
        usage.sapStatus = checks.sap.status;

        logAttempt(sessionId, normalizedModelId, attempt, checks.clean ? 'clean' : 'issues', {
            unreleased: checks.offline.repoErrors.length,
            parserErrors: checks.offline.syntaxErrors.length,
            sap: checks.sap.status
        });

        if (checks.clean) {
            usage.outcome = attempt === 0 ? 'clean' : 'fixed';
            return generatedText + buildVerificationFooter(checks.offline, checks.sap, { exhausted: false });
        }
        if (attempt === MAX_RETRIES - 1) break;
        const issueCount = checks.offline.repoErrors.length + checks.offline.syntaxErrors.length +
            (checks.sap.status === 'failed' ? checks.sap.objects.reduce((n, o) => n + (o.errors?.length || 0), 0) : 0);
        sink?.step(`fix-${attempt + 1}`, `Fixing ${issueCount} issue${issueCount === 1 ? '' : 's'}`, 'done');

        internalHistory.push({ role: 'user', content: currentPrompt });
        internalHistory.push({ role: 'assistant', content: generatedText });
        currentPrompt = buildRetryPrompt({
            offlineFeedback: checks.offline.internalFeedback,
            sapFeedback: checks.sap.status === 'failed' ? checks.sap.feedback : '',
            invalidObjects: checks.offline.invalidObjects,
            attempt: attempt + 1
        });
    }

    usage.outcome = 'issues';
    return last.text + buildVerificationFooter(last.offline, last.sap, { exhausted: true });
}

/** Generate with verification and record one usage row (estimated tokens, attempts, outcome). */
async function generateWithValidation(sessionId, modelId, prompt, history, category, functionalSpec) {
    const usage = { attempts: 0, inputChars: 0, outputChars: 0, outcome: null, sapStatus: null };
    const started = Date.now();
    try {
        return await generateInner(sessionId, modelId, prompt, history, category, functionalSpec, usage);
    } catch (err) {
        usage.outcome = 'error';
        throw err;
    } finally {
        try { getUsageMeta()?.onResult?.({ outcome: usage.outcome, attempts: Math.max(1, usage.attempts) }); } catch { /* observer only */ }
        recordUsage({
            modelId: String(modelId || '').toLowerCase(), category, latencyMs: Date.now() - started,
            attempts: Math.max(1, usage.attempts), inputChars: usage.inputChars, outputChars: usage.outputChars,
            outcome: usage.outcome, sapStatus: usage.sapStatus,
        });
    }
}

module.exports = { generateWithValidation, buildVerificationFooter, runChecks };
