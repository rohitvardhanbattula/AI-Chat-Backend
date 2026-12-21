'use strict';
// Admin dashboard aggregation, test-set runner, usage recording, quota and XSUAA guard.
process.env.NODE_ENV = 'test';
process.env.PRICE_PER_1M_TOKENS = '{"claude":3,"gpt4o":2}';
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const cds = require('@sap/cds');

const { buildOverview } = require('../srv/lib/handlers/admin-routes');
const runner = require('../srv/lib/eval/runner');
const { requireXsuaaAdmin } = require('../srv/lib/auth/xsuaa-admin');

const U = (o) => ({ userId: 'u1', route: 'stream-chat', inputTokens: 1000, outputTokens: 500, latencyMs: 2000, attempts: 1, sapStatus: 'skipped', createdAt: '2026-12-20T10:00:00Z', ...o });

test('overview: totals, per model, per day, problems; eval traffic excluded from totals', () => {
    const usage = [
        U({ modelId: 'claude', outcome: 'clean', sapStatus: 'passed' }),
        U({ modelId: 'claude', outcome: 'fixed', attempts: 2 }),
        U({ modelId: 'gpt4o', outcome: 'issues', attempts: 3, userId: 'u2', createdAt: '2026-12-21T09:00:00Z' }),
        U({ modelId: 'gpt4o', outcome: 'general', userId: 'u2', createdAt: '2026-12-21T09:30:00Z' }),
        U({ modelId: 'claude', outcome: 'clean', route: 'eval', userId: 'eval' }),
    ];
    const o = buildOverview({
        usage, days: 30,
        ratings: [{ modelId: 'claude', rating: 5 }, { modelId: 'claude', rating: 4 }],
        prefs: [{ category: 'abap-simple', winnerModel: 'claude', loserModel: 'gpt4o' }],
        users: [{ ID: 'u1', username: 'rohit@answerthink.com' }, { ID: 'u2', username: 'dev@answerthink.com' }],
    });
    assert.equal(o.totals.requests, 4);
    assert.equal(o.totals.activeUsers, 2);
    assert.equal(o.totals.abapAnswers, 3);
    assert.equal(o.totals.cleanFirstTry, 1);
    assert.equal(o.totals.fixed, 1);
    assert.equal(o.totals.issuesRemained, 1);
    assert.equal(o.totals.compiledOnSap, 1);
    const claude = o.perModel.find(m => m.modelId === 'claude');
    assert.equal(claude.requests, 3);               // per-model includes the eval row
    assert.equal(claude.avgRating, 4.5);
    assert.equal(claude.estCost, +(4500 / 1e6 * 3).toFixed(2));
    assert.deepStrictEqual(o.perDay.map(d => [d.day, d.requests]), [['2026-12-20', 3], ['2026-12-21', 2]]);
    assert.deepStrictEqual(o.topUsers.map(u => u.user), ['rohit@answerthink.com', 'dev@answerthink.com']);
    assert.deepStrictEqual(o.problems.map(p => [p.modelId, p.outcome, p.user]), [['gpt4o', 'issues', 'dev@answerthink.com']]);
    assert.equal(o.leaderboard['abap-simple'][0].model, 'claude');
});

test('eval runner: runs every prompt per model, counts outcomes, refuses a second run', async () => {
    const { getUsageMeta } = require('../srv/lib/usage/usage');
    const outcomes = { a: 'clean', b: 'fixed', c: 'issues' };
    const generate = async (_s, model, prompt) => {
        if (model === 'gpt4o' && prompt === 'c') throw new Error('model down');
        getUsageMeta()?.onResult?.({ outcome: outcomes[prompt], attempts: prompt === 'a' ? 1 : 2 });
        return 'x';
    };
    const testset = [{ id: 'a', prompt: 'a', category: 'abap-simple' }, { id: 'b', prompt: 'b', category: 'abap-simple' }, { id: 'c', prompt: 'c', category: 'abap-simple' }];
    const run = runner.startRun(generate, { models: ['claude', 'gpt4o'], testset, save: false });
    assert.equal(runner.startRun(generate, { models: ['claude'], testset, save: false }), null);
    const summaries = await run.promise;
    assert.deepStrictEqual(summaries.map(s => [s.modelId, s.clean, s.fixed, s.issues, s.errors]), [['claude', 1, 1, 1, 0], ['gpt4o', 1, 1, 0, 1]]);
    assert.equal(runner.status().done, 6);
    assert.ok(runner.status().finishedAt);
    assert.equal(runner.loadTestset().length >= 10, true);
});

test('admin guard: 503 when no XSUAA binding is present', async () => {
    let code, body;
    const res = { status: c => { code = c; return res; }, json: b => { body = b; return res; } };
    await requireXsuaaAdmin({ headers: { authorization: 'Bearer x' } }, res, () => { code = 200; });
    assert.equal(code, 503);
    assert.match(body.error, /not configured/);
});

test('usage rows and daily quota against an in-memory DB', async () => {
    process.env.USAGE_TEST = '1';
    const db = await cds.connect.to('db', { kind: 'sqlite', credentials: { url: ':memory:' } });
    await cds.deploy(path.resolve(__dirname, '../db')).to(db);
    const usage = require('../srv/lib/usage/usage');
    await usage.runWithUsage({ userId: 'u9', route: 'stream-chat' }, async () => {
        usage.recordUsage({ modelId: 'claude', category: 'abap-simple', inputChars: 4000, outputChars: 2000, latencyMs: 1500, attempts: 2, outcome: 'fixed', sapStatus: 'passed' });
    });
    await new Promise(r => setTimeout(r, 100));
    const rows = await SELECT.from('sap.aigateway.UsageEvents');
    assert.deepStrictEqual(rows.map(r => [r.userId, r.route, r.inputTokens, r.outputTokens, r.outcome]), [['u9', 'stream-chat', 1000, 500, 'fixed']]);
    assert.equal(await usage.usedTokensToday('u9'), 1500);
    delete process.env.USAGE_TEST;
});
