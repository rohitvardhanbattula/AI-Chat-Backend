'use strict';
/**
 * Admin dashboard API, reached only through the approuter route /admin-api/* (XSUAA,
 * role collection with the Admin scope). See lib/auth/xsuaa-admin.js.
 *
 *   GET  /admin/whoami
 *   GET  /admin/overview?days=30
 *   GET  /admin/eval             latest test-set runs + running status
 *   POST /admin/eval/run         start a test-set run now
 */
const { requireXsuaaAdmin } = require('../auth/xsuaa-admin');
const { prices, DAILY_TOKEN_QUOTA } = require('../usage/usage');
const { leaderboard } = require('./workbench-routes');

const MAX_ROWS = 200_000;

function groupBy(rows, key) {
    const m = new Map();
    for (const r of rows) {
        const k = typeof key === 'function' ? key(r) : r[key];
        if (!m.has(k)) m.set(k, []);
        m.get(k).push(r);
    }
    return m;
}

function stats(rows, price) {
    const n = rows.length;
    const abap = rows.filter(r => ['clean', 'fixed', 'issues'].includes(r.outcome));
    const tokens = rows.reduce((t, r) => t + (r.inputTokens || 0) + (r.outputTokens || 0), 0);
    return {
        requests: n,
        tokens,
        estCost: price ? +(tokens / 1e6 * price).toFixed(2) : null,
        avgLatencyMs: n ? Math.round(rows.reduce((t, r) => t + (r.latencyMs || 0), 0) / n) : 0,
        errors: rows.filter(r => r.outcome === 'error').length,
        abapAnswers: abap.length,
        cleanFirstTry: abap.filter(r => r.outcome === 'clean').length,
        fixed: abap.filter(r => r.outcome === 'fixed').length,
        issuesRemained: abap.filter(r => r.outcome === 'issues').length,
        compiledOnSap: rows.filter(r => r.sapStatus === 'passed').length,
    };
}

/** Pure aggregation (tested): usage rows → dashboard numbers. */
function buildOverview({ usage, ratings, prefs, users, days }) {
    const priceMap = prices();
    const avgPrice = Object.values(priceMap).length ? Object.values(priceMap).reduce((a, b) => a + b, 0) / Object.values(priceMap).length : null;
    const names = new Map(users.map(u => [String(u.ID), u.username]));

    const perModel = [...groupBy(usage, 'modelId').entries()].map(([modelId, rows]) => {
        const rs = ratings.filter(r => r.modelId === modelId);
        return {
            modelId,
            ...stats(rows, priceMap[modelId] ?? null),
            avgRating: rs.length ? +(rs.reduce((t, r) => t + r.rating, 0) / rs.length).toFixed(2) : null,
            ratings: rs.length,
        };
    }).sort((a, b) => b.requests - a.requests);

    const perDay = [...groupBy(usage, r => String(r.createdAt).slice(0, 10)).entries()]
        .map(([day, rows]) => ({ day, requests: rows.length, tokens: rows.reduce((t, r) => t + (r.inputTokens || 0) + (r.outputTokens || 0), 0), users: new Set(rows.map(r => r.userId)).size }))
        .sort((a, b) => a.day.localeCompare(b.day));

    const topUsers = [...groupBy(usage.filter(r => r.route !== 'eval'), 'userId').entries()]
        .map(([userId, rows]) => ({ user: names.get(String(userId)) || userId, requests: rows.length, tokens: rows.reduce((t, r) => t + (r.inputTokens || 0) + (r.outputTokens || 0), 0) }))
        .sort((a, b) => b.tokens - a.tokens).slice(0, 10);

    const problems = usage.filter(r => r.outcome === 'issues' || r.outcome === 'error')
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, 20)
        .map(r => ({ at: r.createdAt, modelId: r.modelId, category: r.category, outcome: r.outcome, attempts: r.attempts, user: names.get(String(r.userId)) || r.userId }));

    const live = usage.filter(r => r.route !== 'eval');
    return {
        days,
        totals: { ...stats(live, avgPrice), activeUsers: new Set(live.map(r => r.userId)).size, registeredUsers: users.length },
        perModel, perDay, topUsers, problems,
        leaderboard: leaderboard(prefs),
        settings: { dailyTokenQuota: DAILY_TOKEN_QUOTA || null, pricesConfigured: Object.keys(priceMap).length > 0, tokensAreEstimates: true },
    };
}

function register(app, { generate }) {
    const runner = require('../eval/runner');

    app.get('/admin/whoami', requireXsuaaAdmin, (req, res) => res.json({ admin: true, ...req.admin }));

    app.get('/admin/overview', requireXsuaaAdmin, async (req, res) => {
        const days = Math.min(365, Math.max(1, Number(req.query.days) || 30));
        const since = new Date(Date.now() - days * 86_400_000).toISOString();
        try {
            const [usage, ratings, prefs, users] = await Promise.all([
                SELECT.from('sap.aigateway.UsageEvents')
                    .columns('userId', 'modelId', 'category', 'route', 'inputTokens', 'outputTokens', 'latencyMs', 'attempts', 'outcome', 'sapStatus', 'createdAt')
                    .where({ createdAt: { '>=': since } }).limit(MAX_ROWS),
                SELECT.from('sap.aigateway.Ratings').columns('modelId', 'rating').where({ createdAt: { '>=': since } }),
                SELECT.from('sap.aigateway.Preferences').columns('category', 'winnerModel', 'loserModel').where({ createdAt: { '>=': since } }),
                SELECT.from('sap.aigateway.Users').columns('ID', 'username'),
            ]);
            res.json(buildOverview({ usage, ratings, prefs, users, days }));
        } catch (err) {
            console.error('[admin] overview failed:', err?.message);
            res.status(500).json({ error: 'Could not load the overview.' });
        }
    });

    app.get('/admin/eval', requireXsuaaAdmin, async (_req, res) => {
        try {
            const rows = await SELECT.from('sap.aigateway.EvalRuns')
                .columns('runId', 'modelId', 'total', 'clean', 'fixed', 'issues', 'errors', 'avgLatency', 'createdAt')
                .orderBy('createdAt desc').limit(60);
            res.json({ running: runner.status(), testsetSize: runner.loadTestset().length, runs: rows });
        } catch (err) {
            console.error('[admin] eval list failed:', err?.message);
            res.status(500).json({ error: 'Could not load test-set runs.' });
        }
    });

    app.post('/admin/eval/run', requireXsuaaAdmin, (req, res) => {
        const started = runner.startRun(generate);
        if (!started) return res.status(409).json({ error: 'A test-set run is already in progress.' });
        console.log(`[admin] test-set run ${started.runId} started by ${req.admin?.email || req.admin?.user || 'admin'}`);
        res.status(202).json({ runId: started.runId });
    });

    runner.scheduleDaily(generate);
}

module.exports = { register, buildOverview };
