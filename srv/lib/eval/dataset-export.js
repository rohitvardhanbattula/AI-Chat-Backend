'use strict';
/**
 * Builds evaluation / Prompt Optimizer datasets from real chats.
 *
 * A (prompt, answer) pair is a "golden" example when the answer was
 *   - rated 4–5 stars by the user (Ratings.messageId), or
 *   - compiled cleanly on an SAP system on the first or a later attempt
 *     (verification footer "✅ Compiled on the connected SAP system" and no remaining issues),
 * and was not rated 1–2 stars.
 *
 * Output formats:
 *   optimizer — SAP AI Core Prompt Optimization: [{ "fields": { "input": … }, "answer": "…" }]
 *               (use a template whose user message is "{{?input}}")
 *   jsonl     — one JSON object per line with metadata, for your own evaluation scripts
 */
const { redactExcept } = require('../files/pii');

const RE_FOOTER        = /\n---\n\*\*Verification\*\*[\s\S]*$/;
const RE_SAP_VERIFIED  = /✅ \*\*Compiled on the connected SAP system/;
const RE_EXHAUSTED     = /issues remained after all fix attempts/;
const RE_HAS_ABAP      = /```abap/i;
const MAX_INPUT_CHARS  = 20_000;
const MAX_ANSWER_CHARS = 40_000;

const stripFooter = t => String(t || '').replace(RE_FOOTER, '').trim();
const redact = t => redactExcept(t, new Set(), { tabular: false });

/** Deterministic split so the same example always lands in the same set. */
function bucket(id, testShare) {
    let h = 0;
    for (const ch of String(id)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return (h % 1000) / 1000 < testShare ? 'test' : 'train';
}

/**
 * @param {Array<{ID, session_ID, role, content, modelId, createdAt}>} messages  all messages, any order
 * @param {Array<{messageId, rating}>} ratings
 * @param {{ kind?: 'abap'|'general'|'all', model?: string, minRating?: number, testShare?: number, redactPii?: boolean }} opts
 */
function buildExamples(messages, ratings, opts = {}) {
    const { kind = 'all', model = null, minRating = 4, testShare = 0.2, redactPii = true } = opts;

    const ratingByMsg = new Map();
    for (const r of ratings) {
        if (!r.messageId) continue;
        // Keep the lowest rating if an answer was rated several times — be conservative.
        const prev = ratingByMsg.get(r.messageId);
        ratingByMsg.set(r.messageId, prev === undefined ? r.rating : Math.min(prev, r.rating));
    }

    const bySession = new Map();
    for (const m of messages) {
        if (!bySession.has(m.session_ID)) bySession.set(m.session_ID, []);
        bySession.get(m.session_ID).push(m);
    }

    const examples = [];
    for (const list of bySession.values()) {
        list.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
        for (let i = 1; i < list.length; i++) {
            const ans = list[i], q = list[i - 1];
            if (ans.role !== 'assistant' || q.role !== 'user') continue;
            if (model && ans.modelId !== model) continue;

            const rating = ratingByMsg.get(ans.ID);
            const sapVerified = RE_SAP_VERIFIED.test(ans.content || '') && !RE_EXHAUSTED.test(ans.content || '');
            const goodRating = rating !== undefined && rating >= minRating;
            if (rating !== undefined && rating <= 2) continue;
            if (!goodRating && !sapVerified) continue;

            const answer = stripFooter(ans.content);
            const exKind = RE_HAS_ABAP.test(answer) ? 'abap' : 'general';
            if (kind !== 'all' && exKind !== kind) continue;
            const input = String(q.content || '').trim();
            if (!input || !answer || input.length > MAX_INPUT_CHARS || answer.length > MAX_ANSWER_CHARS) continue;

            examples.push({
                id: ans.ID,
                kind: exKind,
                modelId: ans.modelId || null,
                source: [goodRating && `rating:${rating}`, sapVerified && 'sap-verified'].filter(Boolean).join(','),
                split: bucket(ans.ID, testShare),
                input: redactPii ? redact(input) : input,
                answer: redactPii ? redact(answer) : answer
            });
        }
    }
    return examples;
}

function toOptimizerFormat(examples) {
    return JSON.stringify(examples.map(e => ({ fields: { input: e.input }, answer: e.answer })), null, 2);
}

function toJsonl(examples) {
    return examples.map(e => JSON.stringify(e)).join('\n') + (examples.length ? '\n' : '');
}

/** Read everything needed from the DB (CAP) and build the examples. */
async function loadExamples(opts = {}) {
    const messages = await SELECT.from('sap.aigateway.ChatMessages')
        .columns('ID', 'session_ID', 'role', 'content', 'modelId', 'createdAt')
        .where({ role: { in: ['user', 'assistant'] } });
    const ratings = await SELECT.from('sap.aigateway.Ratings').columns('messageId', 'rating').where('messageId is not null');
    return buildExamples(messages, ratings, opts);
}

module.exports = { buildExamples, toOptimizerFormat, toJsonl, loadExamples, stripFooter };
