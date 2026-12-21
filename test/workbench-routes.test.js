'use strict';
// Arena, snippets and plan endpoints against an in-memory SQLite DB (login stubbed).
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const express = require('express');
const cds = require('@sap/cds');
const { register, leaderboard, parsePlan } = require('../srv/lib/handlers/workbench-routes');

let base, server, planReply = '[]';

test.before(async () => {
    const db = await cds.connect.to('db', { kind: 'sqlite', credentials: { url: ':memory:' } });
    await cds.deploy(path.resolve(__dirname, '../db')).to(db);
    const app = express();
    app.use(express.json());
    const requireAuth = (req, _res, next) => {
        const u = req.headers['x-test-user'] || 'u1';
        req.user = { userId: u, username: `${u}@answerthink.com` };
        next();
    };
    register(app, { requireAuth, limiter: (_q, _s, n) => n(), completeText: async () => planReply });
    server = app.listen(0);
    base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server?.close());

const call = (method, url, body, user = 'u1') => fetch(base + url, {
    method, headers: { 'Content-Type': 'application/json', 'x-test-user': user }, body: body ? JSON.stringify(body) : undefined,
});

test('arena: votes are validated and counted per category', async () => {
    assert.equal((await call('POST', '/odata/arena/vote', { winner: 'claude', loser: 'claude' })).status, 400);
    assert.equal((await call('POST', '/odata/arena/vote', { winner: 'x', loser: 'gpt4o' })).status, 400);
    for (const [w, l, c] of [['claude', 'gpt4o', 'abap-simple'], ['claude', 'gpt4o', 'abap-simple'], ['gpt4o', 'claude', 'general']]) {
        assert.equal((await call('POST', '/odata/arena/vote', { winner: w, loser: l, category: c, blind: true })).status, 200);
    }
    const lb = await (await call('GET', '/odata/arena/leaderboard')).json();
    assert.equal(lb.total, 3);
    assert.deepStrictEqual(lb.categories['abap-simple'].map(m => [m.model, m.wins, m.losses]), [['claude', 2, 0], ['gpt4o', 0, 2]]);
    assert.deepStrictEqual(lb.categories.all.map(m => [m.model, m.wins]), [['claude', 2], ['gpt4o', 1]]);
});

test('snippets: save, private vs team, search, only the owner deletes', async () => {
    const mine = await (await call('POST', '/odata/snippets', { title: 'Material list', objectName: 'zcl_list', objectType: 'CLAS', source: 'CLASS zcl_list…', shared: false })).json();
    await call('POST', '/odata/snippets', { title: 'Travel BO', source: 'define behavior…', shared: true, objectType: 'bdef' }, 'u2');
    assert.equal((await call('POST', '/odata/snippets', { title: '', source: 'x' })).status, 400);

    const myList = (await (await call('GET', '/odata/snippets?scope=mine')).json()).value;
    assert.deepStrictEqual(myList.map(s => [s.title, s.objectName, s.mine]), [['Material list', 'ZCL_LIST', true]]);
    assert.equal(myList[0].userId, undefined);
    const team = (await (await call('GET', '/odata/snippets?scope=team&q=travel')).json()).value;
    assert.deepStrictEqual(team.map(s => [s.title, s.objectType, s.mine, s.ownerName]), [['Travel BO', 'BDEF', false, 'u2@answerthink.com']]);

    assert.equal((await call('DELETE', `/odata/snippets/${mine.ID}`, null, 'u2')).status, 404);
    assert.equal((await call('DELETE', `/odata/snippets/${mine.ID}`)).status, 204);
});

test('plan: parses the JSON list, rejects empty specs', async () => {
    assert.equal((await call('POST', '/odata/plan', { spec: 'short' })).status, 400);
    planReply = 'Here you go:\n```json\n[{"name":"zi_travel","type":"DDLS","purpose":"Root view"},{"name":"ZBP_I_TRAVEL","type":"clas","purpose":"Behaviour pool"},{"name":"","type":"X"}]\n```';
    const r = await (await call('POST', '/odata/plan', { spec: 'Travel agencies manage travels with bookings and need approval.' })).json();
    assert.deepStrictEqual(r.objects, [
        { name: 'ZI_TRAVEL', type: 'DDLS', purpose: 'Root view' },
        { name: 'ZBP_I_TRAVEL', type: 'CLAS', purpose: 'Behaviour pool' },
    ]);
    planReply = 'no json';
    assert.equal((await call('POST', '/odata/plan', { spec: 'Travel agencies manage travels with bookings.' })).status, 502);
});

test('pure helpers', () => {
    assert.deepStrictEqual(parsePlan('[{"name":"Z X!","type":"weird"}]'), [{ name: 'ZX', type: 'CLAS', purpose: '' }]);
    assert.deepStrictEqual(Object.keys(leaderboard([])), []);
});
