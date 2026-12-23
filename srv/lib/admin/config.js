'use strict';
/**
 * Everything the admin portal can change at runtime, cached in memory.
 *
 * Settings and published prompts live in AdminData (kind 'setting' / 'prompt'); per-user
 * limits and blocks live on Users. Reads never wait on the database: a cache is refreshed
 * every REFRESH_MS (and right after an admin change on this instance), so on more than one
 * instance a change takes effect within that interval.
 *
 * Precedence for every value: saved in the portal → mta.yaml / env → built-in default.
 */
const crypto = require('crypto');
const { MAX_CHATS_PER_USER, MAX_PROMPTS_PER_SESSION } = require('../utils/constants');

const T = 'sap.aigateway.AdminData';
const REFRESH_MS = Number(process.env.ADMIN_CONFIG_REFRESH_MS) || 30_000;

/** Settings the portal knows, with the value used when nothing is saved. */
const DEFAULTS = Object.freeze({
    'limits.default': { maxChats: MAX_CHATS_PER_USER, maxMessages: MAX_PROMPTS_PER_SESSION },
    'limits.plans': [],                       // [{ name, maxChats, maxMessages }]
    'models.disabled': [],                    // ['gemini', …]
    'models.names': {},                       // { claude, claudeComplex, gpt4o, gemini } orchestration model names
    'usage.dailyTokenQuota': Number(process.env.DAILY_TOKEN_QUOTA) || 0,
    'usage.prices': null,                     // { claude: 3, gpt4o: 2.5 } per 1M tokens; null → env
    'app.banner': { text: '', tone: 'info', until: null },
    'app.maintenance': { on: false, message: '' },
    'eval.testset': null,                     // null → built-in abap-testset.json
});

let settings = new Map();       // key → value
let prompts = new Map();        // name → { id, text, version, at, actor }
let blocked = new Set();        // user IDs
let loadedAt = 0;
let loading = null;
let timer = null;

const parse = v => { try { return JSON.parse(v); } catch { return null; } };

async function refresh() {
    if (loading) return loading;
    loading = (async () => {
        try {
            const [rows, users] = await Promise.all([
                SELECT.from(T).columns('ID', 'kind', 'name', 'value', 'note', 'actor', 'createdAt').where({ kind: { in: ['setting', 'prompt'] } }),
                SELECT.from('sap.aigateway.Users').columns('ID').where({ blocked: true }),
            ]);
            const nextSettings = new Map();
            for (const r of rows) if (r.kind === 'setting') nextSettings.set(r.name, parse(r.value));
            const live = nextSettings.get('prompts.live') || {};
            const byId = new Map(rows.filter(r => r.kind === 'prompt').map(r => [r.ID, r]));
            const nextPrompts = new Map();
            for (const [name, id] of Object.entries(live)) {
                const r = byId.get(id);
                if (r && r.name === name) nextPrompts.set(name, { id, text: r.value, at: r.createdAt, actor: r.actor });
            }
            settings = nextSettings;
            prompts = nextPrompts;
            blocked = new Set(users.map(u => String(u.ID)));
            loadedAt = Date.now();
        } catch (err) {
            // First boot before the deploy created the columns/table, or a DB hiccup: keep what we have.
            if (!loadedAt) console.warn('[admin-config] not loaded yet, using defaults:', err?.message);
        } finally {
            loading = null;
        }
    })();
    return loading;
}

function start() {
    if (timer) return;
    refresh();
    timer = setInterval(refresh, REFRESH_MS);
    timer.unref?.();
}

/** Current value of a setting (saved → default). */
function get(key) {
    if (settings.has(key) && settings.get(key) !== null && settings.get(key) !== undefined) return settings.get(key);
    return DEFAULTS[key] ?? null;
}
const isSaved = key => settings.has(key);

async function setSetting(key, value, actor) {
    const existing = await SELECT.one.from(T).columns('ID').where({ kind: 'setting', name: key });
    const json = JSON.stringify(value);
    if (existing) await UPDATE(T).set({ value: json, actor }).where({ ID: existing.ID });
    else await INSERT.into(T).entries({ ID: crypto.randomUUID(), kind: 'setting', name: key, value: json, actor });
    settings.set(key, value);
}

async function audit(action, details, actor) {
    try {
        await INSERT.into(T).entries({ ID: crypto.randomUUID(), kind: 'audit', name: action, value: JSON.stringify(details ?? {}), actor });
    } catch (err) {
        console.error('[admin-config] audit write failed:', err?.message);
    }
    console.log(`[admin] ${actor || 'admin'} ${action} ${JSON.stringify(details ?? {}).slice(0, 300)}`);
}

// ── Limits ────────────────────────────────────────────────────────────────
const num = v => (v === null || v === undefined || v === '' ? null : Math.max(0, Math.floor(Number(v))));

/**
 * Effective limits for one user row (needs maxChats, maxMessages, plan, limitsUntil).
 * 0 means unlimited. `source` says where each number came from.
 */
function limitsFor(user, now = new Date()) {
    const def = get('limits.default');
    const base = { maxChats: num(def.maxChats) ?? MAX_CHATS_PER_USER, maxMessages: num(def.maxMessages) ?? MAX_PROMPTS_PER_SESSION, source: 'default' };
    if (!user) return base;
    const expired = user.limitsUntil && new Date(user.limitsUntil) <= now;
    if (expired) return base;
    let out = base;
    const plan = user.plan && (get('limits.plans') || []).find(p => p.name === user.plan);
    if (plan) out = { maxChats: num(plan.maxChats) ?? base.maxChats, maxMessages: num(plan.maxMessages) ?? base.maxMessages, source: `plan:${plan.name}` };
    const own = { maxChats: num(user.maxChats), maxMessages: num(user.maxMessages) };
    if (own.maxChats !== null || own.maxMessages !== null) {
        out = { maxChats: own.maxChats ?? out.maxChats, maxMessages: own.maxMessages ?? out.maxMessages, source: 'user' };
    }
    return { ...out, until: user.limitsUntil || null };
}

const LIMIT_COLUMNS = ['ID', 'maxChats', 'maxMessages', 'plan', 'limitsUntil', 'blocked', 'blockedNote'];

async function limitsForUserId(userId) {
    if (!userId) return limitsFor(null);
    try {
        const u = await SELECT.one.from('sap.aigateway.Users').columns(...LIMIT_COLUMNS).where({ ID: userId });
        return limitsFor(u);
    } catch {
        return limitsFor(null);   // columns not deployed yet
    }
}

const isBlocked = userId => !!userId && blocked.has(String(userId));
const markBlocked = (userId, on) => { if (on) blocked.add(String(userId)); else blocked.delete(String(userId)); };

// ── Models, banner, maintenance ───────────────────────────────────────────
const isModelDisabled = modelId => (get('models.disabled') || []).map(String).includes(String(modelId || '').toLowerCase());
function modelName(slot) {
    const v = (get('models.names') || {})[slot];
    return typeof v === 'string' && v.trim() ? v.trim() : null;
}
function banner(now = new Date()) {
    const b = get('app.banner') || {};
    if (!b.text || (b.until && new Date(b.until) <= now)) return null;
    return { text: String(b.text), tone: ['info', 'warning', 'success'].includes(b.tone) ? b.tone : 'info' };
}
function maintenance() {
    const m = get('app.maintenance') || {};
    return m.on ? { on: true, message: m.message || 'The assistant is paused for maintenance. Please try again shortly.' } : null;
}

// ── Prompts ───────────────────────────────────────────────────────────────
const livePrompt = name => prompts.get(name)?.text ?? null;
const livePromptInfo = name => prompts.get(name) ?? null;
const livePromptNames = () => [...prompts.keys()];

function _setForTests({ settings: s = {}, prompts: p = {}, blocked: b = [] } = {}) {
    settings = new Map(Object.entries(s));
    prompts = new Map(Object.entries(p).map(([k, text]) => [k, { id: `t-${k}`, text }]));
    blocked = new Set(b.map(String));
    loadedAt = Date.now();
}

module.exports = {
    T, DEFAULTS, refresh, start, get, isSaved, setSetting, audit,
    limitsFor, limitsForUserId, LIMIT_COLUMNS, isBlocked, markBlocked,
    isModelDisabled, modelName, banner, maintenance,
    livePrompt, livePromptInfo, livePromptNames, _setForTests,
};
