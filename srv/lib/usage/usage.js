'use strict';
/**
 * Usage tracking and the optional daily quota.
 *
 * One UsageEvents row per generated answer (estimated tokens, attempts, verification
 * outcome). Tokens are estimated from characters (CHARS_PER_TOKEN); the providers do
 * not all report usage the same way, so the dashboard labels them as estimates.
 *
 *   DAILY_TOKEN_QUOTA=0        estimated tokens per user per day (0 = no quota, default)
 *   PRICE_PER_1M_TOKENS='{"claude":3,"gpt4o":2}'   optional, for cost estimates on the dashboard
 */
const crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');
const { CHARS_PER_TOKEN } = require('../utils/constants');
const { AppError } = require('../utils/errors');

const als = new AsyncLocalStorage();
const DAILY_TOKEN_QUOTA = Number(process.env.DAILY_TOKEN_QUOTA) || 0;

/** Who is generating and from where (set by the stream endpoints and the eval runner). */
const runWithUsage = (meta, fn) => als.run(meta, fn);
const getUsageMeta = () => als.getStore() || null;

const estimateTokens = chars => Math.ceil((Number(chars) || 0) / CHARS_PER_TOKEN);

/** Fire-and-forget insert; usage tracking must never break an answer. */
function recordUsage(evt) {
    const meta = getUsageMeta();
    if (!meta && !evt.userId) return;
    if (process.env.NODE_ENV === 'test' && !process.env.USAGE_TEST) return;
    const row = {
        ID: crypto.randomUUID(),
        userId: String(evt.userId || meta?.userId || ''),
        modelId: evt.modelId || null,
        category: evt.category || null,
        route: evt.route || meta?.route || null,
        inputTokens: estimateTokens(evt.inputChars),
        outputTokens: estimateTokens(evt.outputChars),
        latencyMs: Math.round(evt.latencyMs || 0),
        attempts: evt.attempts || 1,
        outcome: evt.outcome || null,
        sapStatus: evt.sapStatus || null,
    };
    Promise.resolve()
        .then(() => INSERT.into('sap.aigateway.UsageEvents').entries(row))
        .catch(err => console.warn('[usage] record failed:', err?.message));
}

function startOfTodayUtc() {
    const d = new Date();
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())).toISOString();
}

async function usedTokensToday(userId) {
    const rows = await SELECT.from('sap.aigateway.UsageEvents')
        .columns('inputTokens', 'outputTokens')
        .where({ userId: String(userId), createdAt: { '>=': startOfTodayUtc() } });
    return rows.reduce((n, r) => n + (r.inputTokens || 0) + (r.outputTokens || 0), 0);
}

/** Throws a 429 AppError when the user's daily quota is used up. No quota → no DB read. */
const quotaNow = () => Number(require('../admin/config').get('usage.dailyTokenQuota')) || 0;

async function checkQuota(userId) {
    const quota = quotaNow();
    if (!quota || !userId) return;
    let used;
    try { used = await usedTokensToday(userId); } catch (err) {
        console.warn('[usage] quota check failed, allowing request:', err?.message);
        return;
    }
    if (used >= quota) {
        throw new AppError(429, `You've used today's AI quota (${quota.toLocaleString('en')} tokens). It resets at midnight UTC.`);
    }
}

function prices() {
    const saved = require('../admin/config').get('usage.prices');
    if (saved && typeof saved === 'object') return saved;
    try { return JSON.parse(process.env.PRICE_PER_1M_TOKENS || '{}') || {}; } catch { return {}; }
}

module.exports = { runWithUsage, getUsageMeta, recordUsage, checkQuota, usedTokensToday, estimateTokens, prices, DAILY_TOKEN_QUOTA, quotaNow };
