'use strict';
/**
 * Long-conversation memory.
 *
 * The models see the last RECENT_MESSAGES messages word-for-word. Everything
 * older is folded into a running summary stored on the session
 * (ChatSessions.memorySummary), updated in the background after each answer,
 * so long chats keep their requirements, decisions and object names without
 * blowing the context window.
 */
const { completeText } = require('../ai/simple-llm');
const { MEMORY } = require('../utils/constants');

const SESSIONS = 'sap.aigateway.ChatSessions';
const MESSAGES = 'sap.aigateway.ChatMessages';
const running = new Set();

const SUMMARY_SYSTEM =
    'You maintain the memory of a long chat between a user and an AI assistant for SAP / ABAP work. ' +
    'Merge the previous summary with the new messages into ONE updated summary. Keep: the user\'s goals and requirements, ' +
    'decisions and agreed approaches, names of SAP objects/tables/classes/programs, key numbers and findings, open questions, ' +
    'and the user\'s preferences. Drop greetings and repetition. Do not include full code — name what was written and its purpose. ' +
    `Plain text, at most ${MEMORY.SUMMARY_MAX_WORDS} words.`;

/** The verification footer is for the user; the model doesn't need it in its history. */
const RE_VERIFICATION_FOOTER = /\n---\n\*\*Verification\*\*[\s\S]*$/;
function stripVerificationFooter(role, content) {
    return role === 'assistant' && typeof content === 'string' ? content.replace(RE_VERIFICATION_FOOTER, '') : content;
}

/**
 * History to send to the model: [summary pair] + messages not covered by the summary.
 * @param {{ memorySummary?: string, summarizedCount?: number }} session
 * @param {Array<{role, content}>} messages  all stored messages, oldest first
 */
function buildHistory(session, messages) {
    const covered = Math.min(session?.summarizedCount || 0, messages.length);
    const tail = messages.slice(covered).map(m => ({ role: m.role, content: stripVerificationFooter(m.role, m.content) }));
    if (!session?.memorySummary || covered === 0) return tail;
    return [
        { role: 'user', content: `[Summary of our earlier conversation, for context]\n${session.memorySummary}` },
        { role: 'assistant', content: 'Understood — I have the context of our earlier conversation.' },
        ...tail
    ];
}

/** Update the summary when enough messages have fallen out of the verbatim window. Fire-and-forget. */
async function maybeSummarize(sessionId) {
    if (!sessionId || running.has(sessionId)) return;
    running.add(sessionId);
    try {
        const session = await SELECT.one.from(SESSIONS).columns('ID', 'memorySummary', 'summarizedCount').where({ ID: sessionId });
        if (!session) return;
        const messages = await SELECT.from(MESSAGES).columns('role', 'content').where({ session_ID: sessionId }).orderBy('createdAt asc');
        const done = session.summarizedCount || 0;
        const cutoff = messages.length - MEMORY.RECENT_MESSAGES;
        if (cutoff - done < MEMORY.MIN_BATCH) return;

        let budget = MEMORY.MAX_INPUT_CHARS;
        const lines = [];
        for (const m of messages.slice(done, cutoff)) {
            const text = String(m.content || '').slice(0, MEMORY.MAX_CHARS_PER_MESSAGE);
            if (budget - text.length < 0) break;
            budget -= text.length;
            lines.push(`${m.role === 'user' ? 'USER' : 'ASSISTANT'}: ${text}`);
        }
        const started = Date.now();
        const summary = (await completeText(
            SUMMARY_SYSTEM,
            `PREVIOUS SUMMARY:\n${session.memorySummary || '(none yet)'}\n\nNEW MESSAGES:\n${lines.join('\n\n')}`,
            { maxTokens: 1_500 }
        )).trim();
        if (!summary) return;

        // Only write if nobody changed the window meanwhile (edit / regenerate reset it).
        const now = await SELECT.one.from(SESSIONS).columns('summarizedCount').where({ ID: sessionId });
        if (!now || (now.summarizedCount || 0) !== done) return;
        await UPDATE(SESSIONS).set({ memorySummary: summary, summarizedCount: cutoff }).where({ ID: sessionId });
        console.log(`[Memory] summary updated | session=${sessionId} covered=${cutoff} words=${summary.split(/\s+/).length} ms=${Date.now() - started}`);
    } catch (err) {
        console.warn(`[Memory] summarize failed | session=${sessionId} error="${err?.message}"`);
    } finally {
        running.delete(sessionId);
    }
}

/** After messages were deleted (edit / regenerate): drop a summary that covers deleted messages. */
async function invalidateIfNeeded(tx, sessionId, remainingCount, session) {
    if ((session?.summarizedCount || 0) > remainingCount) {
        await tx.run(UPDATE(SESSIONS).set({ memorySummary: null, summarizedCount: 0 }).where({ ID: sessionId }));
    }
}

module.exports = { buildHistory, maybeSummarize, invalidateIfNeeded };
