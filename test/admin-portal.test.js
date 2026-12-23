'use strict';
// Admin portal API against an in-memory SQLite DB (BTP admin check stubbed).
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const express = require('express');
const cds = require('@sap/cds');

// Stub the XSUAA check before the routes capture it.
const xa = require('../srv/lib/auth/xsuaa-admin');
xa.requireXsuaaAdmin = (req, _res, next) => { req.admin = { email: 'admin@answerthink.com' }; next(); };
const routes = require('../srv/lib/handlers/admin-portal-routes');
const cfg = require('../srv/lib/admin/config');
const { getSystemInstruction } = require('../srv/lib/ai/prompt-registry');
const { runWithUsage } = require('../srv/lib/usage/usage');

let base, server;
const U1 = '11111111-1111-4111-8111-111111111111', U2 = '22222222-2222-4222-8222-222222222222';
const generated = [];

test.before(async () => {
    const db = await cds.connect.to('db', { kind: 'sqlite', credentials: { url: ':memory:' } });
    await cds.deploy(path.resolve(__dirname, '../db')).to(db);
    await INSERT.into('sap.aigateway.Users').entries([
        { ID: U1, username: 'rohit@answerthink.com', isVerified: true },
        { ID: U2, username: 'asha@answerthink.com', isVerified: true },
    ]);
    const s1 = cds.utils.uuid(), s2 = cds.utils.uuid();
    await INSERT.into('sap.aigateway.ChatSessions').entries([{ ID: s1, userId: U1, title: 'secret title' }, { ID: s2, userId: U1, title: 'x' }]);
    await INSERT.into('sap.aigateway.ChatMessages').entries([
        { ID: cds.utils.uuid(), session_ID: s1, role: 'user', content: 'private text' },
        { ID: cds.utils.uuid(), session_ID: s1, role: 'user', content: 'more' },
        { ID: cds.utils.uuid(), session_ID: s1, role: 'assistant', content: 'answer' },
    ]);
    await INSERT.into('sap.aigateway.UsageEvents').entries([
        { ID: cds.utils.uuid(), userId: U1, modelId: 'claude', route: 'stream-chat', inputTokens: 100, outputTokens: 50, outcome: 'clean' },
        { ID: cds.utils.uuid(), userId: 'eval', modelId: 'claude', route: 'eval', inputTokens: 999, outputTokens: 1, outcome: 'clean' },
    ]);
    await INSERT.into('sap.aigateway.RefreshTokens').entries([{ ID: cds.utils.uuid(), userId: U2, tokenHash: 'h', revoked: false }]);
    await cfg.refresh();

    const app = express();
    app.use(express.json());
    routes.register(app, { generate: async (...a) => { generated.push(a); return 'ok'; } });
    routes.registerAppStatus(app, (req, _res, next) => { req.user = { userId: req.headers['x-test-user'] || U1 }; next(); });
    server = app.listen(0);
    base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server?.close());

const call = async (method, url, body, user) => {
    const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', ...(user ? { 'x-test-user': user } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) };
};

test('limits: default, plan, personal numbers, unlimited and the end date', () => {
    cfg._setForTests({ settings: { 'limits.default': { maxChats: 10, maxMessages: 20 }, 'limits.plans': [{ name: 'Power', maxChats: 50, maxMessages: null }] } });
    assert.deepStrictEqual(cfg.limitsFor({}), { maxChats: 10, maxMessages: 20, source: 'default', until: null });
    assert.equal(cfg.limitsFor({ plan: 'Power' }).maxChats, 50);
    assert.equal(cfg.limitsFor({ plan: 'Power' }).maxMessages, 20);           // plan leaves it to the default
    assert.equal(cfg.limitsFor({ plan: 'Power', maxMessages: 0 }).maxMessages, 0);   // 0 = unlimited
    assert.equal(cfg.limitsFor({ plan: 'Gone' }).source, 'default');
    const past = new Date(Date.now() - 1000).toISOString(), future = new Date(Date.now() + 86_400_000).toISOString();
    assert.equal(cfg.limitsFor({ maxChats: 99, limitsUntil: past }).maxChats, 10);
    assert.equal(cfg.limitsFor({ maxChats: 99, limitsUntil: future }).maxChats, 99);
    assert.throws(() => routes.parseLimit(-1, 'Chats'));
    assert.equal(routes.parseLimit('unlimited', 'Chats'), 0);
});

test('users table: counts and usage, never chat content', async () => {
    await cfg.refresh();
    const { status, body } = await call('GET', '/admin/users');
    assert.equal(status, 200);
    const r = body.users.find(u => u.id === U1);
    assert.equal(r.chats, 2);
    assert.equal(r.messages, 2);
    assert.equal(r.fullestChat, 2);
    assert.equal(r.requests30, 1);            // the test-set row is not counted
    assert.equal(r.tokens30, 150);
    assert.deepStrictEqual([r.limits.maxChats, r.limits.maxMessages], [10, 20]);
    const detail = await call('GET', `/admin/users/${U1}`);
    assert.equal(detail.body.chats.length, 2);
    assert.ok(!JSON.stringify(detail.body).includes('secret title'));
    assert.ok(!JSON.stringify(detail.body).includes('private text'));
});

test('user changes: limits, plan check, block (signs out), audit log', async () => {
    assert.equal((await call('PATCH', `/admin/users/${U1}`, { maxChats: 'abc' })).status, 400);
    assert.equal((await call('PATCH', `/admin/users/${U1}`, { plan: 'Nope' })).status, 400);
    assert.equal((await call('PATCH', `/admin/users/${U1}`, { maxChats: 25, maxMessages: 'unlimited' })).status, 200);
    const lim = await cfg.limitsForUserId(U1);
    assert.deepStrictEqual([lim.maxChats, lim.maxMessages, lim.source], [25, 0, 'user']);

    assert.equal((await call('PATCH', `/admin/users/${U2}`, { blocked: true, blockedNote: 'left the company' })).status, 200);
    assert.ok(cfg.isBlocked(U2));
    const tok = await SELECT.one.from('sap.aigateway.RefreshTokens').where({ userId: U2 });
    assert.equal(!!tok.revoked, true);
    assert.equal((await call('POST', '/admin/users/bulk', { ids: [U2], action: 'unblock' })).status, 200);
    assert.ok(!cfg.isBlocked(U2));

    const audit = (await call('GET', '/admin/audit')).body.rows.map(a => [a.action, a.actor]);
    assert.ok(audit.some(([a, who]) => a === 'user.block' && who === 'admin@answerthink.com'));
    assert.ok(audit.some(([a]) => a === 'users.unblock'));
});

test('settings: validated, saved, reset to the default', async () => {
    assert.equal((await call('PUT', '/admin/settings/models.disabled', { value: ['claude', 'gpt4o', 'gemini', 'perplexity'] })).status, 400);
    assert.equal((await call('PUT', '/admin/settings/models.disabled', { value: ['gemini'] })).status, 200);
    assert.ok(cfg.isModelDisabled('gemini'));
    assert.equal((await call('PUT', '/admin/settings/limits.default', { value: { maxChats: 15, maxMessages: 30 } })).status, 200);
    assert.equal((await cfg.limitsForUserId(U2)).maxChats, 15);
    assert.equal((await call('PUT', '/admin/settings/nope', { value: 1 })).status, 404);
    assert.equal((await call('PUT', '/admin/settings/app.maintenance', { value: { on: true, message: 'Back at 6' } })).status, 200);
    assert.equal(cfg.maintenance().message, 'Back at 6');
    const status = (await call('GET', '/odata/app/status', null, U2)).body;
    assert.deepStrictEqual(status.disabledModels, ['gemini']);
    assert.equal(status.maintenance.on, true);
    assert.deepStrictEqual([status.limits.maxChats, status.limits.chatsUsed], [15, 0]);
    const reset = await call('DELETE', '/admin/settings/app.maintenance');
    assert.equal(reset.body.value.on, false);
    assert.equal(cfg.maintenance(), null);
    await call('DELETE', '/admin/settings/models.disabled');
});

test('prompts: save, publish, per-model, roll back to built-in, drafts only in test runs', async () => {
    const builtIn = getSystemInstruction('abap-simple', 'gpt4o');
    assert.equal((await call('POST', '/admin/prompts', { name: 'bogus', text: 'x'.repeat(30) })).status, 400);
    const v1 = await call('POST', '/admin/prompts', { name: 'abap', text: 'You are the portal ABAP prompt, version one.', note: 'first', publish: true });
    assert.equal(v1.status, 200);
    assert.equal(getSystemInstruction('abap-simple', 'gpt4o'), 'You are the portal ABAP prompt, version one.');
    await call('POST', '/admin/prompts', { name: 'abap@claude', text: 'Claude-only ABAP prompt from the portal.', publish: true });
    assert.equal(getSystemInstruction('abap-complex', 'claude'), 'Claude-only ABAP prompt from the portal.');
    assert.equal(getSystemInstruction('abap-complex', 'gemini'), 'You are the portal ABAP prompt, version one.');

    const draft = await runWithUsage({ promptDrafts: { abap: 'Draft text being tried.' } }, async () => getSystemInstruction('abap-simple', 'gpt4o'));
    assert.equal(draft, 'Draft text being tried.');

    const list = (await call('GET', '/admin/prompts')).body;
    assert.equal(list.live.abap, v1.body.id);
    assert.ok(list.builtIn.planner.length > 20);
    assert.equal((await call('GET', `/admin/prompts/version/${v1.body.id}`)).body.note, 'first');

    assert.equal((await call('POST', '/admin/prompts/publish', { name: 'abap', versionId: null })).status, 200);
    await call('POST', '/admin/prompts/publish', { name: 'abap@claude', versionId: null });
    assert.equal(getSystemInstruction('abap-simple', 'gpt4o'), builtIn);

    await call('POST', '/admin/prompts', { name: 'cmd:/review', text: 'Review this code for clean-core issues please.', publish: true });
    assert.equal((await call('GET', '/odata/app/status')).body.commands['/review'], 'Review this code for clean-core issues please.');
});

test('test set: edit, used by runs, reset; try a draft', async () => {
    assert.equal((await call('PUT', '/admin/testset', { items: [{ prompt: 'short' }] })).status, 400);
    const saved = await call('PUT', '/admin/testset', { items: [{ id: 'mine', category: 'abap-simple', prompt: 'Write a class that lists materials.' }] });
    assert.equal(saved.status, 200);
    assert.equal(require('../srv/lib/eval/runner').loadTestset().length, 1);
    const tried = await call('POST', '/admin/prompts/try', { name: 'abap@claude', text: 'A draft prompt to compare against the live one.' });
    assert.equal(tried.status, 202);
    assert.equal((await call('POST', '/admin/prompts/try', { name: 'planner', text: 'x'.repeat(40) })).status, 400);
    const runner = require('../srv/lib/eval/runner');
    for (let i = 0; i < 100 && !runner.status()?.finishedAt; i++) await new Promise(r => setTimeout(r, 20));
    assert.equal(generated.at(-1)[1], 'claude');
    const runs = await SELECT.from('sap.aigateway.EvalRuns').columns('modelId');
    assert.ok(runs.some(r => r.modelId === 'claude (draft abap@claude)'));
    const reset = await call('DELETE', '/admin/testset');
    assert.ok(reset.body.items.length >= 10);
});

test('activity and feedback tables', async () => {
    const act = (await call('GET', '/admin/activity?days=7')).body.rows;
    const users = new Set(act.map(r => r.user));
    assert.ok(users.has('rohit@answerthink.com') && users.has('Test set'));
    assert.ok(act.every(r => r.content === undefined));
    assert.equal((await call('GET', '/admin/feedback')).status, 200);
});
