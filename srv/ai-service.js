'use strict';
const cds = require('@sap/cds');
const { validateAbapSyntax } = require('./lib/abap/validation');
const { generateWithValidation } = require('./lib/handlers/GenerationHandler');
const AuthService = require('./lib/handlers/AuthService');
const {
    MAX_PROMPT_CHARS, MAX_SPEC_CHARS, MAX_TITLE_CHARS,
    MAX_SEED_MESSAGES, ALLOWED_MODEL_IDS
} = require('./lib/utils/constants');
const { AppError, toClientMessage } = require('./lib/utils/errors');
const { isSessionOwner, SESSION_PUBLIC_COLUMNS } = require('./lib/utils/session-access');
const { callGemini, callGPT4o, callSAPGenAIHub, callClaude, resolveClaudeModel } = require('./lib/ai/llm-provider');
const { buildPromptWithContext } = require('./lib/utils/helpers');
const { getSystemInstruction } = require('./lib/ai/prompt-registry');
const { verifyAccessToken, purgeExpiredTokens, ConfigError } = require('./lib/auth/jwt');
const { executeHttpRequest } = require('@sap-cloud-sdk/http-client');
const { runWithRequestContext } = require('./lib/data/context');
const { StreamSink, runWithStream, finishStream } = require('./lib/ai/stream');
const { enrichPrompt } = require('./lib/abap/sap-features');
const { runWithUsage } = require('./lib/usage/usage');
const Memory = require('./lib/handlers/MemoryService');
const { isUuid } = require('./lib/utils/validation');

const MODEL_IDS = ['gemini', 'gpt4o', 'perplexity', 'claude'];

// ── Input sanitisation ────────────────────────────────────────────────────────
function sanitise(val, maxLen = 500_000) {
    if (typeof val !== 'string') return '';
    return val.slice(0, maxLen);
}

// ── Usage tracking ────────────────────────────────────────────────────────────
// Increments Users.promptCount by 1 every time a user submits a prompt.
// Fire-and-forget with logging so a tracking failure never breaks the chat flow.
async function incrementPromptCount(userId) {
    if (!userId) return;
    try {
        await UPDATE('sap.aigateway.Users')
            .set('promptCount = promptCount + 1')
            .where({ ID: userId });
    } catch (err) {
        console.error('[incrementPromptCount] failed for userId=' + userId, err?.message);
    }
}

const adminConfig = require('./lib/admin/config');
const { BLOCKED_MESSAGE, limitReachedMessage } = require('./lib/admin/messages');

// ── JWT guard for CDS actions that need authentication ─────────────────────────
async function requireJwt(req) {
    const headers = req._.req?.headers;
    const token = headers?.['x-custom-auth'] ||
        (headers?.authorization || '').replace('Bearer ', '') ||
        null;

    if (!token) return req.reject(401, 'Authentication required.');

    try {
        const payload = await verifyAccessToken(token);
        if (adminConfig.isBlocked(payload?.userId)) return req.reject(403, BLOCKED_MESSAGE);
        req.user = payload;
    } catch (err) {
        if (err instanceof ConfigError) {
            console.error('[Auth] Server misconfiguration:', err.message);
            return req.reject(500, 'Server authentication is misconfigured. Contact an administrator.');
        }
        return req.reject(401, err.message || 'Invalid token.');
    }
}

// ── Periodic housekeeping ─────────────────────────────────────────────────────
setInterval(() => {
    purgeExpiredTokens().catch(err =>
        console.error('[Auth] purgeExpiredTokens failed:', err?.message)
    );
}, 60 * 60 * 1000);

// ── Service implementation ────────────────────────────────────────────────────
module.exports = cds.service.impl(async function () {
    // ── Security: no direct entity access ─────────────────────────────────
    // The entities are defined only as return types of the actions below. The
    // approuter forwards /odata/* without authentication and CAP auth is "mocked",
    // so without this every chat, user and rating could be read, created, changed
    // or deleted anonymously through the generic OData handlers. All access goes
    // through the JWT-checked actions instead.
    const LOCKED_ENTITIES = ['ChatSessions', 'ChatMessages', 'Users', 'Ratings', 'Destinations'];
    this.before(['READ', 'CREATE', 'UPDATE', 'UPSERT', 'DELETE'], LOCKED_ENTITIES, req => {
        console.warn(`[Security] blocked direct ${req.event} on ${req.target?.name || req.entity}`);
        return req.reject(403, 'Not available.');
    });




    this.on('getChatSessions', async (req) => {
        await requireJwt(req);
        const { userId } = req.user;
        // Explicit columns: never ship the (large) functionalspec to the browser.
        return await SELECT.from('sap.aigateway.ChatSessions')
            .columns(SESSION_PUBLIC_COLUMNS)
            .where({ userId })
            .orderBy('createdAt desc');
    });

    this.on('getChatMessages', async (req) => {
        await requireJwt(req);
        const { sessionId } = req.data;
        if (!(await isSessionOwner(sessionId, req.user.userId))) return req.reject(404, 'Session not found.');
        return await SELECT.from('sap.aigateway.ChatMessages')
            .where({ session_ID: sessionId })
            .orderBy('createdAt asc');
    });

    // ── Destinations dropdown source ────────────────────────────────────────
    this.on('getDestinations', async (req) => {
        await requireJwt(req);
        return await SELECT.from('sap.aigateway.Destinations')
            .where({ isActive: true })
            .orderBy('name asc');
    });

    this.on('deleteSession', async (req) => {
        await requireJwt(req);
        const { sessionId } = req.data;
        const { userId } = req.user;
        if (!(await isSessionOwner(sessionId, userId))) return req.reject(404, 'Session not found.');
        // ChatMessages has no FK/composition to ChatSessions, so remove the
        // messages explicitly — otherwise deleted chats would live on in the DB.
        await DELETE.from('sap.aigateway.ChatMessages').where({ session_ID: sessionId });
        await DELETE.from('sap.aigateway.ChatSessions').where({ ID: sessionId, userId });
        console.log(`[AIService] deleteSession | sessionId=${sessionId} userId=${userId}`);
        return 'deleted';
    });

    this.on('createSession', async (req) => {
        await requireJwt(req);
        const { userId } = req.user;
        const { messages } = req.data;
        const title          = sanitise(req.data.title, MAX_TITLE_CHARS).trim() || 'New chat';
        const selectedModel  = sanitise(req.data.selectedModel, 50).toLowerCase();
        const functionalspec = sanitise(req.data.functionalspec, MAX_SPEC_CHARS) || null;

        if (!ALLOWED_MODEL_IDS.includes(selectedModel)) return req.reject(400, 'Unsupported selectedModel.');
        if (messages != null) {
            if (!Array.isArray(messages) || messages.length > MAX_SEED_MESSAGES) {
                return req.reject(400, `messages must be a list of at most ${MAX_SEED_MESSAGES} items.`);
            }
            const bad = messages.find(m =>
                !['user', 'assistant'].includes(m?.role) ||
                typeof m.content !== 'string' || m.content.length === 0 || m.content.length > MAX_SPEC_CHARS);
            if (bad) return req.reject(400, 'Each message needs a role (user/assistant) and non-empty text content.');
        }

        // Lock this user's row for the rest of the transaction. Two concurrent
        // createSession calls for the same user will now serialize here instead
        // of both reading the same pre-insert count and both slipping past the
        // limit — the second call blocks until the first commits (releasing the
        // lock), by which point its own count query sees the first call's insert.
        // No-op on sqlite (dev); enforced as a real row lock on HANA (prod).
        const owner = await SELECT.one.from('sap.aigateway.Users').where({ ID: userId }).forUpdate();

        const [{ count }] = await SELECT
            .from('sap.aigateway.ChatSessions')
            .columns('count(*) as count')
            .where({ userId });

        const { maxChats } = adminConfig.limitsFor(owner);
        if (maxChats && Number(count) >= maxChats) {
            return req.reject(403, limitReachedMessage('chats', maxChats));
        }

        const crypto = require('crypto');
        const now = new Date().toISOString();
        const ID = crypto.randomUUID();

        await INSERT.into('sap.aigateway.ChatSessions').entries({
            ID, userId,
            title,
            selectedModel,
            functionalspec,
            createdAt: now, createdBy: userId,
            modifiedAt: now, modifiedBy: userId
        });

        if (messages && messages.length > 0) {
            const messageEntries = messages.map((m, i) => ({
                ID: crypto.randomUUID(),
                session_ID: ID,
                role: m.role,
                content: m.content,
                modelId: ALLOWED_MODEL_IDS.includes(m.modelId) ? m.modelId : selectedModel,
                createdAt: new Date(Date.now() + i).toISOString(),
                createdBy: userId,
                modifiedAt: now,
                modifiedBy: userId
            }));
            await INSERT.into('sap.aigateway.ChatMessages').entries(messageEntries);
        }

        const session = await SELECT.one.from('sap.aigateway.ChatSessions')
            .columns(SESSION_PUBLIC_COLUMNS)
            .where({ ID });
        session.messages = (messages && messages.length > 0)
            ? await SELECT.from('sap.aigateway.ChatMessages').where({ session_ID: ID }).orderBy('createdAt asc')
            : [];
        console.log(`[AIService] createSession | sessionId=${ID} userId=${userId} model=${selectedModel} ` +
            `seedMessages=${session.messages.length} specChars=${functionalspec?.length || 0}`);
        return session;
    });

    this.on('renameSession', async (req) => {
        await requireJwt(req);
        const { sessionId } = req.data;
        const { userId } = req.user;
        const title = sanitise(req.data.title, MAX_TITLE_CHARS).trim();
        if (!title) return req.reject(400, 'title is required.');
        if (!(await isSessionOwner(sessionId, userId))) return req.reject(404, 'Session not found.');
        await UPDATE('sap.aigateway.ChatSessions').set({ title }).where({ ID: sessionId, userId });
        return 'renamed';
    });

    // ── Auth — no JWT required ─────────────────────────────────────────────
    this.on('register', AuthService.register);
    this.on('verifyOTP', AuthService.verifyOTP);
    this.on('login', AuthService.login);
    this.on('refreshToken', AuthService.refreshToken);
    this.on('logout',          AuthService.logout);
    this.on('forgotPassword',  AuthService.forgotPassword);
    this.on('resetPassword',   AuthService.resetPassword);

    // ── SAP ADT MCP — initial connection ──────────────────────────────────
    this.on('establishConnection', async (req) => {
        await requireJwt(req);
        const { sessionId, destinationName, user, password, client, language } = req.data;
        console.log(`[AIService] establishConnection | sessionId=${sessionId} destinationName=${destinationName} user=${user} client=${client} language=${language}`);
        if (!sessionId || !destinationName || !user || !password) {
            return req.reject(400, 'sessionId, destinationName, user and password are required.');
        }
        try {
            const mcpBridge = require('./lib/abap/adt-mcp-bridge');
            const result = await mcpBridge.connectWithCredentials(sessionId, { destinationName, user, password, client, language });
            mcpBridge.setOwner(sessionId, req.user?.userId);
            console.log(`[AIService] establishConnection OK | sessionId=${sessionId} result="${result}"`);
            return result;
        } catch (err) {
            console.error(`[AIService] establishConnection FAIL | sessionId=${sessionId} error="${err?.message}"`);
            return req.reject(400, err.message);
        }
    });

    // ── SAP ADT MCP — remap temp → real session ───────────────────────────
    this.on('remapConnection', async (req) => {
        await requireJwt(req);
        const { tempId, newSessionId } = req.data;
        console.log(`[AIService] remapConnection | tempId=${tempId} newSessionId=${newSessionId}`);
        if (!tempId || !newSessionId) {
            return req.reject(400, 'tempId and newSessionId are required.');
        }
        try {
            const mcpBridge = require('./lib/abap/adt-mcp-bridge');
            const ok = mcpBridge.remapSession(tempId, newSessionId);
            if (!ok) {
                console.warn(`[AIService] remapConnection no-op | tempId=${tempId} had no active session`);
                return 'no-op: tempId had no active session';
            }
            console.log(`[AIService] remapConnection OK | ${tempId} → ${newSessionId}`);
            return `Remapped ${tempId} → ${newSessionId}`;
        } catch (err) {
            console.error(`[AIService] remapConnection FAIL | tempId=${tempId} error="${err?.message}"`);
            return req.reject(500, err.message);
        }
    });

    // ── SAP ADT MCP — health check ────────────────────────────────────────
    this.on('checkConnection', async (req) => {
        await requireJwt(req);
        const { sessionId } = req.data;
        console.log(`[AIService] checkConnection | sessionId=${sessionId}`);
        if (!sessionId) {
            return req.reject(400, 'sessionId is required.');
        }
        try {
            const mcpBridge = require('./lib/abap/adt-mcp-bridge');
            const status = await mcpBridge.checkConnection(sessionId);
            console.log(`[AIService] checkConnection result | sessionId=${sessionId} connected=${status.connected} message="${status.message}"`);
            return status;
        } catch (err) {
            console.error(`[AIService] checkConnection FAIL | sessionId=${sessionId} error="${err?.message}"`);
            return { connected: false, message: err.message };
        }
    });

    // ── ABAP validation ────────────────────────────────────────────────────
    this.on('validateABAPCode', async (req) => {
        await requireJwt(req);
        const code = sanitise(req.data.code, 200_000);
        if (!code) return req.reject(400, 'code is required.');
        const issues = await validateAbapSyntax(code);
        return issues.length > 0 ? issues : ['No high-risk syntax issues found.'];
    });

    // ── Multi-model comparison (non-streaming, used as fallback) ───────────
    this.on('generateMultiModelResponse', async (req) => {
        await requireJwt(req);
        const prompt = sanitise(req.data.prompt, 50_000);
        const category = sanitise(req.data.category, 100);
        const extractedText = sanitise(req.data.extractedText, MAX_SPEC_CHARS) || null;
        const connectionId = sanitise(req.data.connectionId, 100) || null;
        if (!prompt) return req.reject(400, 'prompt is required.');

        const claudeModel = resolveClaudeModel(category);
        const promptWithContext = buildPromptWithContext(prompt, extractedText);

        incrementPromptCount(req.user?.userId);

        const results = await runWithRequestContext({ userId: req.user?.userId, specText: extractedText }, () => Promise.allSettled([
            callGemini(connectionId, promptWithContext, getSystemInstruction(category, 'gemini')),
            callGPT4o(connectionId, promptWithContext, getSystemInstruction(category, 'gpt4o')),
            callSAPGenAIHub(connectionId, promptWithContext, getSystemInstruction(category, 'perplexity')),
            callClaude(connectionId, prompt, [], claudeModel, extractedText)
        ]));

        return results.map((r, i) =>
            r.status === 'fulfilled' && !r.value.error && r.value.content
                ? r.value
                : { modelId: MODEL_IDS[i], content: 'model is not available at the moment', latency: 0, error: true }
        );
    });

    // ── Rating ─────────────────────────────────────────────────────────────
    this.on('submitRating', async (req) => {
        await requireJwt(req);
        req.data.userId = req.user.userId; // attribute the rating to the verified caller, not the request body
        return AuthService.submitRating(req);
    });

    // ── Chat search (titles + message text) ────────────────────────────────
    // Users have at most maxChats sessions × maxMessages (admin portal limits)
    // prompts, so matching in JS is cheap and works the same on HANA and SQLite
    // (LIKE on NCLOB columns is not portable).
    this.on('searchChats', async (req) => {
        await requireJwt(req);
        const { userId } = req.user;
        const q = sanitise(req.data.query, 200).trim().toLowerCase();
        if (q.length < 2) return [];
        const sessions = await SELECT.from('sap.aigateway.ChatSessions').columns('ID', 'title', 'modifiedAt').where({ userId });
        if (sessions.length === 0) return [];
        const byId = new Map(sessions.map(x => [x.ID, x]));
        const results = [];
        for (const x of sessions) {
            if ((x.title || '').toLowerCase().includes(q)) results.push({ sessionId: x.ID, title: x.title, snippet: null, role: null, messageId: null, createdAt: x.modifiedAt });
        }
        const messages = await SELECT.from('sap.aigateway.ChatMessages')
            .columns('ID', 'session_ID', 'role', 'content', 'createdAt')
            .where({ session_ID: { in: sessions.map(x => x.ID) } });
        for (const m of messages) {
            const text = String(m.content || '');
            const at = text.toLowerCase().indexOf(q);
            if (at === -1) continue;
            const start = Math.max(0, at - 60);
            const snippet = (start > 0 ? '…' : '') + text.slice(start, at + q.length + 80).replace(/\s+/g, ' ') + (at + q.length + 80 < text.length ? '…' : '');
            results.push({ sessionId: m.session_ID, title: byId.get(m.session_ID)?.title, snippet, role: m.role, messageId: m.ID, createdAt: m.createdAt });
        }
        results.sort((x, y) => String(y.createdAt).localeCompare(String(x.createdAt)));
        return results.slice(0, 50);
    });

    // ── Streaming (no session — comparison screen) ─────────────────────────
    /**
     * @param {object} [opts]  { onReset, webSearch }
     */
    this.generateStreamNoSession = async function (modelId, prompt, category, extractedText, onChunk, userId, connectionId, opts = {}) {
        const safePrompt = sanitise(prompt, MAX_PROMPT_CHARS);
        const safeSpec = sanitise(extractedText, MAX_SPEC_CHARS) || null;
        const sink = new StreamSink(onChunk, opts.onReset || (() => {}), opts.onStep);
        incrementPromptCount(userId); // fire-and-forget
        try {
            // [[dataset:…]] / [[image:…]] markers in the attachment text unlock the dataset tools / vision input.
            const output = await runWithUsage({ userId, route: 'stream-compare' }, () => runWithStream(sink, () => runWithRequestContext(
                { userId, specText: safeSpec, webSearch: opts.webSearch },
                async () => generateWithValidation(connectionId || null, modelId,
                    await enrichPrompt(connectionId || null, safePrompt), [], category, safeSpec)
            )));
            finishStream(sink, output);
        } catch (err) {
            console.error('[generateStreamNoSession]', err?.message);
            if (sink.text) sink.reset();
            throw err;
        }
    };

    // ── Streaming (with session — active chat) ─────────────────────────────
    /**
     * @param {object} [opts]
     *   onReset        browser should clear the partial answer
     *   regenerate     re-answer the last user message (it and everything after it is replaced)
     *   editMessageId  replace this user message (and everything after it) with `prompt`
     *   webSearch      offer the web_search tool for this message
     */
    this.generateStream = async function (sessionId, modelId, prompt, category, extractedText, onChunk, userId, opts = {}) {
        const crypto = require('crypto');
        let safePrompt = sanitise(prompt, MAX_PROMPT_CHARS);
        const safeSpec = sanitise(extractedText, MAX_SPEC_CHARS) || null;
        // Without a verified owner the session lookup below would not be scoped
        // (an undefined value in a where-clause is ignored) — refuse outright.
        if (!userId) throw new AppError(401, 'Authentication required.');
        if (opts.editMessageId && !isUuid(opts.editMessageId)) throw new AppError(400, 'Invalid message id.');

        let session, messagesData;
        const reservedAt = new Date().toISOString();

        // ── Atomically reserve a prompt "slot" ──────────────────────────────
        // Locking the session row, re-checking, (for edit/regenerate) removing
        // the replaced messages, and inserting the user message all happen in one
        // short transaction, so concurrent prompts cannot slip past the limit.
        await cds.tx(async (tx) => {
            // Scoped to the caller: a valid session UUID that belongs to someone
            // else is indistinguishable from one that does not exist.
            session = await tx.run(
                SELECT.one.from('sap.aigateway.ChatSessions').where({ ID: sessionId, userId }).forUpdate()
            );
            if (!session) throw new AppError(404, 'Session not found.');

            messagesData = await tx.run(
                SELECT.from('sap.aigateway.ChatMessages')
                    .where({ session_ID: sessionId })
                    .orderBy('createdAt asc')
            );

            // ── Edit / regenerate: drop the replaced turn and everything after it ──
            if (opts.editMessageId || opts.regenerate) {
                const target = opts.editMessageId
                    ? messagesData.find(m => m.ID === opts.editMessageId && m.role === 'user')
                    : [...messagesData].reverse().find(m => m.role === 'user');
                if (!target) throw new AppError(opts.editMessageId ? 404 : 400, opts.editMessageId ? 'Message not found.' : 'There is no message to regenerate.');
                if (opts.regenerate && !safePrompt) safePrompt = target.content;
                const idx = messagesData.indexOf(target);
                const removed = messagesData.slice(idx).map(m => m.ID);
                await tx.run(DELETE.from('sap.aigateway.ChatMessages').where({ session_ID: sessionId, ID: { in: removed } }));
                messagesData = messagesData.slice(0, idx);
                await Memory.invalidateIfNeeded(tx, sessionId, messagesData.length, session);
                if ((session.summarizedCount || 0) > messagesData.length) { session.memorySummary = null; session.summarizedCount = 0; }
                console.log(`[AIService] ${opts.regenerate ? 'regenerate' : 'edit'} | sessionId=${sessionId} removed=${removed.length}`);
            }
            if (!safePrompt) throw new AppError(400, 'prompt is required.');

            const userMessageCount = messagesData.reduce((acc, m) => acc + (m.role === 'user' ? 1 : 0), 0);
            const { maxMessages } = await adminConfig.limitsForUserId(userId);
            if (maxMessages && userMessageCount >= maxMessages) {
                throw new AppError(403, limitReachedMessage('messages', maxMessages));
            }

            await tx.run(INSERT.into('sap.aigateway.ChatMessages').entries({
                ID: crypto.randomUUID(), session_ID: sessionId,
                role: 'user', content: safePrompt, modelId,
                createdAt: reservedAt, createdBy: 'system',
                modifiedAt: reservedAt, modifiedBy: 'system'
            }));
        });

        // Count the prompt only once it has been accepted (a rejected request is not usage).
        incrementPromptCount(userId); // fire-and-forget

        const functionalSpec = safeSpec || session.functionalspec || null;
        // messagesData was captured BEFORE the reservation insert above, so it
        // excludes the current prompt. Older messages arrive as a running summary.
        const dbHistory = Memory.buildHistory(session, messagesData);
        const latencyStart = Date.now();
        const sink = new StreamSink(onChunk, opts.onReset || (() => {}), opts.onStep);

        try {
            // Datasets come from this request's attachment or the session's stored spec;
            // images from both as well (they stay visible for follow-up questions).
            const output = await runWithUsage({ userId, route: 'stream-chat' }, () => runWithStream(sink, () => runWithRequestContext(
                { userId, specText: functionalSpec, imageText: [safeSpec, session.functionalspec].filter(Boolean).join('\n'), webSearch: opts.webSearch },
                async () => generateWithValidation(sessionId, modelId,
                    await enrichPrompt(sessionId, safePrompt), dbHistory, category, functionalSpec)
            )));
            const latency = Date.now() - latencyStart;
            const now = new Date().toISOString();

            await INSERT.into('sap.aigateway.ChatMessages').entries({
                ID: crypto.randomUUID(), session_ID: sessionId,
                role: 'assistant', content: output, modelId, latency,
                createdAt: now, createdBy: 'system',
                modifiedAt: now, modifiedBy: 'system'
            });

            finishStream(sink, output);
            Memory.maybeSummarize(sessionId);   // background: fold older messages into the summary
        } catch (err) {
            // Full detail goes to the log only. What is persisted and shown to the
            // user must never include upstream response bodies, SQL or stack text.
            console.error(`[generateStream] failed | sessionId=${sessionId} userId=${userId} model=${modelId} ` +
                `ms=${Date.now() - latencyStart} error="${err?.message}"`);
            const errMsg = toClientMessage(err);
            const latency = Date.now() - latencyStart;
            const now = new Date().toISOString();

            await INSERT.into('sap.aigateway.ChatMessages').entries({
                ID: crypto.randomUUID(), session_ID: sessionId,
                role: 'assistant', content: errMsg, modelId, latency,
                createdAt: now, createdBy: 'system',
                modifiedAt: now, modifiedBy: 'system'
            });
            finishStream(sink, errMsg);
        }
    };
});
