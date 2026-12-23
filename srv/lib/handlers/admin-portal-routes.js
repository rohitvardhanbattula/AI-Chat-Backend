'use strict';
/**
 * Admin portal API (tables + edits). Same protection as the dashboard: /admin-api/* through
 * the approuter, BTP login, role collection "AI Chat Admin" (see lib/auth/xsuaa-admin.js).
 * Every change is written to the audit log. Users' chat content is never returned.
 *
 *   GET    /admin/users                    all users with limits, usage and counts
 *   GET    /admin/users/:id                one user: activity per day, models, checks, chats (counts only)
 *   PATCH  /admin/users/:id                limits, plan, temporary end date, block, unlock
 *   POST   /admin/users/:id/signout        end every session of the user
 *   POST   /admin/users/bulk               the same changes for many users
 *   GET    /admin/settings                 every setting: current value, saved or default
 *   PUT    /admin/settings/:key            save one setting
 *   DELETE /admin/settings/:key            back to the default
 *   GET    /admin/prompts                  built-in texts, live versions, version history
 *   GET    /admin/prompts/version/:id      the text of one version
 *   POST   /admin/prompts                  save a version (optionally publish)
 *   POST   /admin/prompts/publish          publish a version, or go back to the built-in text
 *   POST   /admin/prompts/try              run the test set with a draft (nothing is published)
 *   GET    /admin/testset  PUT  DELETE     the test set used by "Run now" and the nightly run
 *   GET    /admin/activity?days=7          one row per answer (no content)
 *   GET    /admin/feedback?days=30         ratings
 *   GET    /admin/audit                    admin changes
 */
const crypto = require('crypto');
const { requireXsuaaAdmin } = require('../auth/xsuaa-admin');
const cfg = require('../admin/config');

const USERS = 'sap.aigateway.Users';
const DAY = 86_400_000;
const MODEL_IDS = ['claude', 'gpt4o', 'gemini', 'perplexity'];
const PROMPT_NAME = /^(?:(?:abap|general)(?:@(?:claude|gpt4o|gemini|perplexity))?|planner|cmd:\/[a-z][a-z0-9-]{1,30})$/;
const MAX_PROMPT_TEXT = 60_000;

const actorOf = req => req.admin?.email || req.admin?.user || 'admin';
const bad = (res, msg) => res.status(400).json({ error: msg });
const fail = (res, where, err) => { console.error(`[admin] ${where} failed:`, err?.message); res.status(500).json({ error: `Could not ${where}.` }); };
const tokensOf = r => (r.inputTokens || 0) + (r.outputTokens || 0);

/** A limit from a form: '' / null → not set, 'unlimited' / 0 → 0, else a whole number ≥ 1. */
function parseLimit(v, field) {
    if (v === undefined) return undefined;
    if (v === null || v === '') return null;
    if (v === 'unlimited') return 0;
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0 || n > 100_000) throw new Error(`${field} must be a whole number from 0 (unlimited) to 100000.`);
    return n;
}
function parseDate(v) {
    if (v === undefined) return undefined;
    if (v === null || v === '') return null;
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) throw new Error('The end date is not a valid date.');
    if (d <= new Date()) throw new Error('The end date must be in the future.');
    return d.toISOString();
}

/** Validated column changes for one user from a request body. */
function userChanges(body) {
    const out = {};
    const maxChats = parseLimit(body.maxChats, 'Chats');
    const maxMessages = parseLimit(body.maxMessages, 'Messages per chat');
    if (maxChats !== undefined) out.maxChats = maxChats;
    if (maxMessages !== undefined) out.maxMessages = maxMessages;
    if (body.plan !== undefined) {
        const plan = body.plan ? String(body.plan) : null;
        if (plan && !(cfg.get('limits.plans') || []).some(p => p.name === plan)) throw new Error(`There is no plan called "${plan}".`);
        out.plan = plan;
    }
    const until = parseDate(body.limitsUntil);
    if (until !== undefined) out.limitsUntil = until;
    if (body.blocked !== undefined) {
        out.blocked = !!body.blocked;
        out.blockedNote = out.blocked ? String(body.blockedNote || '').slice(0, 255) || null : null;
    }
    if (body.unlock) { out.failedLogins = 0; out.lockedUntil = null; }
    return out;
}

async function applyUserChanges(ids, changes, actor, action) {
    await UPDATE(USERS).set(changes).where({ ID: { in: ids } });
    if (changes.blocked !== undefined) {
        ids.forEach(id => cfg.markBlocked(id, changes.blocked));
        if (changes.blocked) await UPDATE('sap.aigateway.RefreshTokens').set({ revoked: true }).where({ userId: { in: ids } });
    }
    const names = await SELECT.from(USERS).columns('ID', 'username').where({ ID: { in: ids } });
    await cfg.audit(action, { users: names.map(u => u.username), changes }, actor);
}

// ── Users ────────────────────────────────────────────────────────────────
async function loadUserTable() {
    const since30 = new Date(Date.now() - 30 * DAY).toISOString();
    const today = new Date(); today.setUTCHours(0, 0, 0, 0);
    const [users, sessions, msgCounts, usage] = await Promise.all([
        SELECT.from(USERS).columns('ID', 'username', 'createdAt', 'isVerified', 'failedLogins', 'lockedUntil', 'promptCount', ...cfg.LIMIT_COLUMNS.filter(c => c !== 'ID')),
        SELECT.from('sap.aigateway.ChatSessions').columns('ID', 'userId', 'modifiedAt'),
        SELECT.from('sap.aigateway.ChatMessages').columns('session_ID', 'count(*) as n').where({ role: 'user' }).groupBy('session_ID'),
        SELECT.from('sap.aigateway.UsageEvents').columns('userId', 'route', 'inputTokens', 'outputTokens', 'createdAt').where({ createdAt: { '>=': since30 } }).limit(200_000)
            .then(rows => rows.filter(r => r.route !== 'eval')),
    ]);
    const msgBySession = new Map(msgCounts.map(r => [r.session_ID, Number(r.n) || 0]));
    const byUser = new Map();
    const entry = id => { const k = String(id); if (!byUser.has(k)) byUser.set(k, { chats: 0, messages: 0, fullest: 0, lastActive: null, req30: 0, tok30: 0, reqToday: 0, tokToday: 0 }); return byUser.get(k); };
    for (const s of sessions) {
        const e = entry(s.userId), n = msgBySession.get(s.ID) || 0;
        e.chats++; e.messages += n; e.fullest = Math.max(e.fullest, n);
        if (!e.lastActive || String(s.modifiedAt) > e.lastActive) e.lastActive = String(s.modifiedAt);
    }
    for (const u of usage) {
        const e = entry(u.userId), t = tokensOf(u);
        e.req30++; e.tok30 += t;
        if (new Date(u.createdAt) >= today) { e.reqToday++; e.tokToday += t; }
        if (!e.lastActive || String(u.createdAt) > e.lastActive) e.lastActive = String(u.createdAt);
    }
    const now = new Date();
    return users.map(u => {
        const e = entry(u.ID), lim = cfg.limitsFor(u, now);
        const locked = !!(u.lockedUntil && new Date(u.lockedUntil) > now);
        return {
            id: u.ID, username: u.username, joined: u.createdAt, verified: !!u.isVerified,
            status: u.blocked ? 'blocked' : locked ? 'locked' : !u.isVerified ? 'unverified' : 'active',
            blockedNote: u.blockedNote || null, lockedUntil: locked ? u.lockedUntil : null,
            own: { maxChats: u.maxChats ?? null, maxMessages: u.maxMessages ?? null, plan: u.plan || null, limitsUntil: u.limitsUntil || null },
            limits: lim,
            chats: e.chats, messages: e.messages, fullestChat: e.fullest,
            atChatLimit: !!lim.maxChats && e.chats >= lim.maxChats,
            lastActive: e.lastActive, requestsToday: e.reqToday, tokensToday: e.tokToday, requests30: e.req30, tokens30: e.tok30,
            promptsTotal: u.promptCount || 0,
        };
    });
}

async function userDetail(id) {
    const since = new Date(Date.now() - 30 * DAY).toISOString();
    const user = await SELECT.one.from(USERS).columns('ID', 'username').where({ ID: id });
    if (!user) return null;
    const [usage, sessions, audits] = await Promise.all([
        SELECT.from('sap.aigateway.UsageEvents').columns('modelId', 'outcome', 'sapStatus', 'inputTokens', 'outputTokens', 'createdAt').where({ userId: id, createdAt: { '>=': since } }),
        SELECT.from('sap.aigateway.ChatSessions').columns('ID', 'createdAt', 'modifiedAt', 'selectedModel').where({ userId: id }).orderBy('modifiedAt desc'),
        SELECT.from(cfg.T).columns('name', 'value', 'actor', 'createdAt').where({ kind: 'audit' }).orderBy('createdAt desc').limit(1000),
    ]);
    const counts = sessions.length
        ? await SELECT.from('sap.aigateway.ChatMessages').columns('session_ID', 'count(*) as n').where({ role: 'user', session_ID: { in: sessions.map(s => s.ID) } }).groupBy('session_ID')
        : [];
    const n = new Map(counts.map(c => [c.session_ID, Number(c.n) || 0]));

    const perDay = [];
    for (let i = 29; i >= 0; i--) {
        const day = new Date(Date.now() - i * DAY).toISOString().slice(0, 10);
        const rows = usage.filter(u => String(u.createdAt).slice(0, 10) === day);
        perDay.push({ day, requests: rows.length, tokens: rows.reduce((t, r) => t + tokensOf(r), 0) });
    }
    const models = {};
    for (const u of usage) models[u.modelId] = (models[u.modelId] || 0) + 1;
    const abap = usage.filter(u => ['clean', 'fixed', 'issues'].includes(u.outcome));
    return {
        id: user.ID, username: user.username, perDay,
        models: Object.entries(models).map(([modelId, requests]) => ({ modelId, requests })).sort((a, b) => b.requests - a.requests),
        checks: { abapAnswers: abap.length, clean: abap.filter(u => u.outcome === 'clean').length, fixed: abap.filter(u => u.outcome === 'fixed').length, issues: abap.filter(u => u.outcome === 'issues').length },
        // Counts only: titles and messages are the user's own text and are not shown.
        chats: sessions.map(s => ({ started: s.createdAt, lastUsed: s.modifiedAt, model: s.selectedModel, messages: n.get(s.ID) || 0 })),
        history: audits.filter(a => String(a.value).includes(`"${user.username}"`)).slice(0, 30)
            .map(a => ({ at: a.createdAt, action: a.name, actor: a.actor, details: safeJson(a.value) })),
    };
}
const safeJson = v => { try { return JSON.parse(v); } catch { return null; } };

// ── Settings ─────────────────────────────────────────────────────────────
const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
const SETTING_RULES = {
    'limits.default': v => {
        if (!isObj(v)) throw new Error('Expected { maxChats, maxMessages }.');
        const maxChats = parseLimit(v.maxChats, 'Chats'), maxMessages = parseLimit(v.maxMessages, 'Messages per chat');
        if (maxChats === null || maxMessages === null) throw new Error('Both default limits are needed (0 = unlimited).');
        return { maxChats, maxMessages };
    },
    'limits.plans': v => {
        if (!Array.isArray(v) || v.length > 20) throw new Error('Expected a list of at most 20 plans.');
        const seen = new Set();
        return v.map(p => {
            const name = String(p?.name || '').trim().slice(0, 40);
            if (!name) throw new Error('Every plan needs a name.');
            if (seen.has(name.toLowerCase())) throw new Error(`The plan name "${name}" is used twice.`);
            seen.add(name.toLowerCase());
            return { name, maxChats: parseLimit(p.maxChats, 'Chats') ?? null, maxMessages: parseLimit(p.maxMessages, 'Messages per chat') ?? null };
        });
    },
    'models.disabled': v => {
        if (!Array.isArray(v)) throw new Error('Expected a list of model ids.');
        const ids = [...new Set(v.map(x => String(x).toLowerCase()))];
        const unknown = ids.filter(x => !MODEL_IDS.includes(x));
        if (unknown.length) throw new Error(`Unknown model: ${unknown.join(', ')}.`);
        if (MODEL_IDS.every(m => ids.includes(m))) throw new Error('At least one model has to stay on.');
        return ids;
    },
    'models.names': v => {
        if (!isObj(v)) throw new Error('Expected { claude, claudeComplex, gpt4o, gemini }.');
        const out = {};
        for (const k of ['claude', 'claudeComplex', 'gpt4o', 'gemini', 'perplexity']) {
            const s = String(v[k] ?? '').trim();
            if (s && !/^[\w.:-]{2,80}$/.test(s)) throw new Error(`"${s}" doesn't look like a model name.`);
            if (s) out[k] = s;
        }
        return out;
    },
    'usage.dailyTokenQuota': v => {
        const n = Number(v);
        if (!Number.isInteger(n) || n < 0) throw new Error('The daily token quota must be a whole number (0 = off).');
        return n;
    },
    'usage.prices': v => {
        if (!isObj(v)) throw new Error('Expected prices per model.');
        const out = {};
        for (const [k, p] of Object.entries(v)) {
            if (p === '' || p === null) continue;
            const n = Number(p);
            if (!MODEL_IDS.includes(k) || !Number.isFinite(n) || n < 0) throw new Error(`Invalid price for ${k}.`);
            out[k] = n;
        }
        return out;
    },
    'app.banner': v => {
        if (!isObj(v)) throw new Error('Expected { text, tone, until }.');
        return { text: String(v.text || '').trim().slice(0, 300), tone: ['info', 'warning', 'success'].includes(v.tone) ? v.tone : 'info', until: v.until ? parseDate(v.until) : null };
    },
    'app.maintenance': v => {
        if (!isObj(v)) throw new Error('Expected { on, message }.');
        return { on: !!v.on, message: String(v.message || '').trim().slice(0, 300) };
    },
};

// ── Test set ─────────────────────────────────────────────────────────────
function validateTestset(items) {
    if (!Array.isArray(items) || !items.length || items.length > 100) throw new Error('The test set needs 1 to 100 prompts.');
    const ids = new Set();
    return items.map((it, i) => {
        const prompt = String(it?.prompt || '').trim();
        if (prompt.length < 10 || prompt.length > 8000) throw new Error(`Prompt ${i + 1} must be 10 to 8000 characters.`);
        let id = String(it.id || '').trim().replace(/[^\w-]/g, '').slice(0, 40) || `t${i + 1}`;
        while (ids.has(id)) id = `${id}-${i + 1}`;
        ids.add(id);
        const category = ['abap-simple', 'abap-complex', 'general'].includes(it.category) ? it.category : 'abap-simple';
        return { id, category, prompt };
    });
}

// ── Highlights on the overview ───────────────────────────────────────────
async function highlights(days) {
    const out = [];
    try {
        const now = Date.now();
        const cur = new Date(now - days * DAY).toISOString(), prev = new Date(now - 2 * days * DAY).toISOString();
        const rows = (await SELECT.from('sap.aigateway.UsageEvents').columns('modelId', 'route', 'outcome', 'inputTokens', 'outputTokens', 'createdAt')
            .where({ createdAt: { '>=': prev } }).limit(400_000)).filter(r => r.route !== 'eval');
        const a = rows.filter(r => String(r.createdAt) >= cur), b = rows.filter(r => String(r.createdAt) < cur);
        const ta = a.reduce((t, r) => t + tokensOf(r), 0), tb = b.reduce((t, r) => t + tokensOf(r), 0);
        if (tb > 0 && ta > tb * 1.25) out.push({ tone: 'warning', text: `Token use is up ${Math.round((ta / tb - 1) * 100)}% compared with the previous ${days} days.` });
        for (const m of MODEL_IDS) {
            const ra = a.filter(r => r.modelId === m);
            if (ra.length < 10) continue;
            const ea = ra.filter(r => r.outcome === 'error').length / ra.length;
            const rb = b.filter(r => r.modelId === m), eb = rb.length ? rb.filter(r => r.outcome === 'error').length / rb.length : 0;
            if (ea >= 0.1 && ea > eb * 1.5) out.push({ tone: 'critical', text: `${m} failed on ${Math.round(ea * 100)}% of requests (previously ${Math.round(eb * 100)}%).` });
        }
        const users = await loadUserTable();
        const atLimit = users.filter(u => u.atChatLimit).length;
        if (atLimit) out.push({ tone: 'info', text: `${atLimit} user${atLimit === 1 ? ' has' : 's have'} reached their chat limit.`, link: 'users?filter=at-limit' });
        const blockedCount = users.filter(u => u.status === 'blocked').length;
        if (blockedCount) out.push({ tone: 'info', text: `${blockedCount} user${blockedCount === 1 ? ' is' : 's are'} blocked.`, link: 'users?filter=blocked' });
        if (cfg.maintenance()) out.push({ tone: 'warning', text: 'Maintenance mode is on: users cannot send new requests.', link: 'settings' });
        const off = cfg.get('models.disabled') || [];
        if (off.length) out.push({ tone: 'info', text: `Switched off: ${off.join(', ')}.`, link: 'settings' });
    } catch (err) {
        console.warn('[admin] highlights failed:', err?.message);
    }
    return out;
}

function register(app, { generate }) {
    const runner = require('../eval/runner');
    const guard = requireXsuaaAdmin;

    // Users
    app.get('/admin/users', guard, async (_req, res) => {
        try { res.json({ users: await loadUserTable(), plans: cfg.get('limits.plans') || [], defaults: cfg.get('limits.default') }); }
        catch (err) { fail(res, 'load the users', err); }
    });
    app.get('/admin/users/:id', guard, async (req, res) => {
        try {
            const d = await userDetail(String(req.params.id));
            return d ? res.json(d) : res.status(404).json({ error: 'User not found.' });
        } catch (err) { fail(res, 'load the user', err); }
    });
    app.patch('/admin/users/:id', guard, async (req, res) => {
        let changes;
        try { changes = userChanges(req.body || {}); } catch (err) { return bad(res, err.message); }
        if (!Object.keys(changes).length) return bad(res, 'Nothing to change.');
        try {
            const exists = await SELECT.one.from(USERS).columns('ID').where({ ID: String(req.params.id) });
            if (!exists) return res.status(404).json({ error: 'User not found.' });
            await applyUserChanges([exists.ID], changes, actorOf(req), changes.blocked === true ? 'user.block' : changes.blocked === false ? 'user.unblock' : 'user.update');
            res.json({ ok: true });
        } catch (err) { fail(res, 'save the user', err); }
    });
    app.post('/admin/users/:id/signout', guard, async (req, res) => {
        try {
            const u = await SELECT.one.from(USERS).columns('ID', 'username').where({ ID: String(req.params.id) });
            if (!u) return res.status(404).json({ error: 'User not found.' });
            await UPDATE('sap.aigateway.RefreshTokens').set({ revoked: true }).where({ userId: u.ID });
            await cfg.audit('user.signout', { users: [u.username] }, actorOf(req));
            res.json({ ok: true });
        } catch (err) { fail(res, 'sign the user out', err); }
    });
    app.post('/admin/users/bulk', guard, async (req, res) => {
        const ids = Array.isArray(req.body?.ids) ? [...new Set(req.body.ids.map(String))].slice(0, 2000) : [];
        if (!ids.length) return bad(res, 'Select at least one user.');
        const action = String(req.body?.action || '');
        let changes;
        try {
            if (action === 'block') changes = userChanges({ blocked: true, blockedNote: req.body.blockedNote });
            else if (action === 'unblock') changes = userChanges({ blocked: false });
            else if (action === 'reset') changes = { maxChats: null, maxMessages: null, plan: null, limitsUntil: null };
            else if (action === 'limits') changes = userChanges({ maxChats: req.body.maxChats, maxMessages: req.body.maxMessages, plan: req.body.plan, limitsUntil: req.body.limitsUntil });
            else return bad(res, 'Unknown action.');
        } catch (err) { return bad(res, err.message); }
        if (!Object.keys(changes).length) return bad(res, 'Nothing to change.');
        try {
            await applyUserChanges(ids, changes, actorOf(req), `users.${action}`);
            res.json({ ok: true, count: ids.length });
        } catch (err) { fail(res, 'update the users', err); }
    });

    // Settings
    app.get('/admin/settings', guard, async (_req, res) => {
        await cfg.refresh();
        const { modelNameFor } = require('../ai/orchestration-provider');
        const settings = Object.keys(SETTING_RULES).map(key => ({ key, value: cfg.get(key), saved: cfg.isSaved(key), default: cfg.DEFAULTS[key] }));
        res.json({
            settings,
            models: MODEL_IDS,
            effectiveModelNames: Object.fromEntries(['claude', 'gpt4o', 'gemini', 'perplexity'].map(m => [m, modelNameFor(m)]).concat([['claudeComplex', modelNameFor('claude', { complex: true })]])),
            orchestration: String(process.env.USE_ORCHESTRATION || ''),
        });
    });
    app.put('/admin/settings/:key', guard, async (req, res) => {
        const key = String(req.params.key);
        const rule = SETTING_RULES[key];
        if (!rule) return res.status(404).json({ error: 'Unknown setting.' });
        let value;
        try { value = rule(req.body?.value); } catch (err) { return bad(res, err.message); }
        try {
            await cfg.setSetting(key, value, actorOf(req));
            await cfg.audit('setting.save', { key, value }, actorOf(req));
            res.json({ ok: true, value });
        } catch (err) { fail(res, 'save the setting', err); }
    });
    app.delete('/admin/settings/:key', guard, async (req, res) => {
        const key = String(req.params.key);
        if (!SETTING_RULES[key]) return res.status(404).json({ error: 'Unknown setting.' });
        try {
            await DELETE.from(cfg.T).where({ kind: 'setting', name: key });
            await cfg.refresh();
            await cfg.audit('setting.reset', { key }, actorOf(req));
            res.json({ ok: true, value: cfg.get(key) });
        } catch (err) { fail(res, 'reset the setting', err); }
    });

    // Prompts
    app.get('/admin/prompts', guard, async (_req, res) => {
        try {
            await cfg.refresh();
            const { GLOBAL_SYSTEM_INSTRUCTION, GENERAL_SYSTEM_INSTRUCTION } = require('../utils/constants');
            const { PLAN_SYSTEM } = require('./workbench-routes');
            const versions = await SELECT.from(cfg.T).columns('ID', 'name', 'note', 'actor', 'createdAt').where({ kind: 'prompt' }).orderBy('createdAt desc').limit(2000);
            const live = Object.fromEntries(cfg.livePromptNames().map(n => [n, cfg.livePromptInfo(n).id]));
            res.json({
                builtIn: { abap: GLOBAL_SYSTEM_INSTRUCTION, general: GENERAL_SYSTEM_INSTRUCTION, planner: PLAN_SYSTEM },
                live,
                versions: versions.map(v => ({ id: v.ID, name: v.name, note: v.note, actor: v.actor, at: v.createdAt })),
                models: MODEL_IDS,
            });
        } catch (err) { fail(res, 'load the prompts', err); }
    });
    app.get('/admin/prompts/version/:id', guard, async (req, res) => {
        try {
            const v = await SELECT.one.from(cfg.T).columns('ID', 'name', 'value', 'note', 'actor', 'createdAt').where({ kind: 'prompt', ID: String(req.params.id) });
            return v ? res.json({ id: v.ID, name: v.name, text: v.value, note: v.note, actor: v.actor, at: v.createdAt }) : res.status(404).json({ error: 'Version not found.' });
        } catch (err) { fail(res, 'load the version', err); }
    });
    const publish = async (name, id, actor) => {
        const live = { ...(cfg.get('prompts.live') || {}) };
        if (id) live[name] = id; else delete live[name];
        await cfg.setSetting('prompts.live', live, actor);
        await cfg.refresh();
    };
    app.post('/admin/prompts', guard, async (req, res) => {
        const name = String(req.body?.name || ''), text = String(req.body?.text || '');
        if (!PROMPT_NAME.test(name)) return bad(res, 'Unknown prompt.');
        if (text.trim().length < 20 || text.length > MAX_PROMPT_TEXT) return bad(res, `The prompt must be 20 to ${MAX_PROMPT_TEXT.toLocaleString('en')} characters.`);
        try {
            const ID = crypto.randomUUID();
            await INSERT.into(cfg.T).entries({ ID, kind: 'prompt', name, value: text, note: String(req.body?.note || '').slice(0, 500) || null, actor: actorOf(req) });
            if (req.body?.publish) await publish(name, ID, actorOf(req));
            await cfg.audit(req.body?.publish ? 'prompt.publish' : 'prompt.save', { name, versionId: ID, note: req.body?.note || null, chars: text.length }, actorOf(req));
            res.json({ ok: true, id: ID });
        } catch (err) { fail(res, 'save the prompt', err); }
    });
    app.post('/admin/prompts/publish', guard, async (req, res) => {
        const name = String(req.body?.name || ''), id = req.body?.versionId ? String(req.body.versionId) : null;
        if (!PROMPT_NAME.test(name)) return bad(res, 'Unknown prompt.');
        try {
            if (id) {
                const v = await SELECT.one.from(cfg.T).columns('ID').where({ kind: 'prompt', name, ID: id });
                if (!v) return res.status(404).json({ error: 'Version not found.' });
            }
            await publish(name, id, actorOf(req));
            await cfg.audit(id ? 'prompt.publish' : 'prompt.builtin', { name, versionId: id }, actorOf(req));
            res.json({ ok: true });
        } catch (err) { fail(res, 'publish the prompt', err); }
    });
    app.post('/admin/prompts/try', guard, (req, res) => {
        const name = String(req.body?.name || ''), text = String(req.body?.text || '');
        const m = /^(abap|general)(?:@(\w+))?$/.exec(name);
        if (!m) return bad(res, 'Only the ABAP and general system prompts can be tried against the test set.');
        if (text.trim().length < 20) return bad(res, 'The draft is too short.');
        const models = m[2] ? [m[2]] : runner.MODELS;
        const started = runner.startRun(generate, { models, promptDrafts: { [name]: text }, label: `draft ${name}` });
        if (!started) return res.status(409).json({ error: 'A test-set run is already in progress.' });
        cfg.audit('prompt.try', { name, runId: started.runId, chars: text.length }, actorOf(req));
        res.status(202).json({ runId: started.runId });
    });

    // Test set
    app.get('/admin/testset', guard, (_req, res) => {
        res.json({ items: runner.loadTestset(), custom: cfg.isSaved('eval.testset') && Array.isArray(cfg.get('eval.testset')) });
    });
    app.put('/admin/testset', guard, async (req, res) => {
        let items;
        try { items = validateTestset(req.body?.items); } catch (err) { return bad(res, err.message); }
        try {
            await cfg.setSetting('eval.testset', items, actorOf(req));
            await cfg.audit('testset.save', { prompts: items.length }, actorOf(req));
            res.json({ ok: true, items });
        } catch (err) { fail(res, 'save the test set', err); }
    });
    app.delete('/admin/testset', guard, async (req, res) => {
        try {
            await DELETE.from(cfg.T).where({ kind: 'setting', name: 'eval.testset' });
            await cfg.refresh();
            await cfg.audit('testset.reset', {}, actorOf(req));
            res.json({ ok: true, items: runner.builtInTestset() });
        } catch (err) { fail(res, 'reset the test set', err); }
    });

    // Tables
    const userNames = async () => new Map((await SELECT.from(USERS).columns('ID', 'username')).map(u => [String(u.ID), u.username]));
    app.get('/admin/activity', guard, async (req, res) => {
        const days = Math.min(90, Math.max(1, Number(req.query.days) || 7));
        try {
            const [rows, names] = await Promise.all([
                SELECT.from('sap.aigateway.UsageEvents').columns('ID', 'userId', 'modelId', 'category', 'route', 'inputTokens', 'outputTokens', 'latencyMs', 'attempts', 'outcome', 'sapStatus', 'createdAt')
                    .where({ createdAt: { '>=': new Date(Date.now() - days * DAY).toISOString() } }).orderBy('createdAt desc').limit(5000),
                userNames(),
            ]);
            res.json({ rows: rows.map(r => ({ ...r, user: r.userId === 'eval' ? 'Test set' : names.get(String(r.userId)) || r.userId, tokens: tokensOf(r) })), capped: rows.length === 5000 });
        } catch (err) { fail(res, 'load the activity', err); }
    });
    app.get('/admin/feedback', guard, async (req, res) => {
        const days = Math.min(365, Math.max(1, Number(req.query.days) || 30));
        try {
            const [rows, names] = await Promise.all([
                SELECT.from('sap.aigateway.Ratings').columns('ID', 'userId', 'modelId', 'category', 'rating', 'createdAt')
                    .where({ createdAt: { '>=': new Date(Date.now() - days * DAY).toISOString() } }).orderBy('createdAt desc').limit(5000),
                userNames(),
            ]);
            res.json({ rows: rows.map(r => ({ ...r, user: names.get(String(r.userId)) || r.userId })) });
        } catch (err) { fail(res, 'load the feedback', err); }
    });
    app.get('/admin/audit', guard, async (_req, res) => {
        try {
            const rows = await SELECT.from(cfg.T).columns('ID', 'name', 'value', 'actor', 'createdAt').where({ kind: 'audit' }).orderBy('createdAt desc').limit(1000);
            res.json({ rows: rows.map(r => ({ id: r.ID, at: r.createdAt, action: r.name, actor: r.actor, details: safeJson(r.value) })) });
        } catch (err) { fail(res, 'load the audit log', err); }
    });
    app.get('/admin/highlights', guard, async (req, res) => {
        res.json({ items: await highlights(Math.min(365, Math.max(1, Number(req.query.days) || 7))) });
    });
}

/** For the chat app: what applies to the signed-in user right now. */
function registerAppStatus(app, requireAuth) {
    app.get('/odata/app/status', requireAuth, async (req, res) => {
        const userId = req.user?.userId;
        try {
            const limits = await cfg.limitsForUserId(userId);
            const [{ count }] = await SELECT.from('sap.aigateway.ChatSessions').columns('count(*) as count').where({ userId });
            const commands = {};
            for (const n of cfg.livePromptNames()) if (n.startsWith('cmd:')) commands[n.slice(4)] = cfg.livePrompt(n);
            res.setHeader('Cache-Control', 'private, no-store');
            res.json({
                banner: cfg.banner(),
                maintenance: cfg.maintenance(),
                disabledModels: cfg.get('models.disabled') || [],
                limits: { maxChats: limits.maxChats, maxMessages: limits.maxMessages, chatsUsed: Number(count) || 0, until: limits.until || null },
                commands,
            });
        } catch (err) { fail(res, 'load the status', err); }
    });
}

module.exports = { register, registerAppStatus, userChanges, parseLimit, validateTestset, SETTING_RULES, PROMPT_NAME };
