'use strict';
// @-mention enrichment, object search, dumps list and connection ownership — mocked SAP system.
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const srv = p => path.resolve(__dirname, '../srv', p);

const calls = [];
const owners = new Map();
let connected = true;
const OBJECTS = {
    ZCL_SALES_UTIL: { uri: '/sap/bc/adt/oo/classes/zcl_sales_util', type: 'CLAS/OC', pkg: 'ZSALES', source: 'CLASS zcl_sales_util DEFINITION PUBLIC.\nENDCLASS.\nCLASS zcl_sales_util IMPLEMENTATION.\nENDCLASS.' },
    ZSALES_REPORT:  { uri: '/sap/bc/adt/programs/programs/zsales_report', type: 'PROG/P', pkg: 'ZSALES', source: 'REPORT zsales_report.\nWRITE 1.' },
};
require.cache[srv('lib/abap/adt-mcp-bridge.js')] = {
    id: srv('lib/abap/adt-mcp-bridge.js'), filename: srv('lib/abap/adt-mcp-bridge.js'), loaded: true,
    exports: {
        getToolsForLLM: () => connected ? [{ name: 'searchObject' }] : [],
        setOwner: (id, u) => owners.set(id, String(u)),
        isOwner: (id, u) => owners.get(id) === String(u),
        executeTool: async (sessionId, name, args) => {
            calls.push({ name, args });
            if (name === 'searchObject') {
                const q = args.query.replace(/\*$/, '');
                const results = Object.entries(OBJECTS).filter(([n]) => n.startsWith(q)).map(([n, o]) => ({
                    'adtcore:name': n, 'adtcore:uri': o.uri, 'adtcore:type': o.type, 'adtcore:packageName': o.pkg, 'adtcore:description': 'd'
                }));
                return JSON.stringify({ status: 'success', results });
            }
            if (name === 'getObjectSource') {
                const o = Object.values(OBJECTS).find(x => `${x.uri}/source/main` === args.objectSourceUrl);
                return o ? JSON.stringify({ status: 'success', source: o.source }) : JSON.stringify({ error: 'not found' });
            }
            if (name === 'dumps') {
                return JSON.stringify({ status: 'success', dumps: { dumps: [
                    { id: 'd1', author: 'DEV1', categories: [{ term: 'x', label: 'COMPUTE_INT_ZERODIVIDE' }],
                      text: '<p>Runtime error <b>COMPUTE_INT_ZERODIVIDE</b></p><table><tr><td>Program</td><td>ZSALES_REPORT</td></tr></table>' }
                ] } });
            }
            return JSON.stringify({ error: 'unexpected' });
        }
    }
};

const { StreamSink, runWithStream } = require(srv('lib/ai/stream.js'));
const { enrichPrompt, searchObjects, listDumps } = require(srv('lib/abap/sap-features.js'));

test.beforeEach(() => { calls.length = 0; connected = true; });

test('search: prefix search, mapped fields', async () => {
    const r = await searchObjects('s1', 'zcl_sa');
    assert.deepStrictEqual(r.map(o => o.name), ['ZCL_SALES_UTIL']);
    assert.equal(calls[0].args.query, 'ZCL_SA*');
    assert.equal(r[0].packageName, 'ZSALES');
});

test('mentions: sources appended with URI, steps reported, missing objects named, emails ignored', async () => {
    const steps = [];
    const sink = new StreamSink(() => {}, () => {}, s => steps.push(s));
    const out = await runWithStream(sink, () => enrichPrompt('s1', 'Explain @ZCL_SALES_UTIL and @ZNOPE, mail rohit@answerthink.com'));
    assert.match(out, /^Explain @ZCL_SALES_UTIL and @ZNOPE, mail rohit@answerthink\.com/);
    assert.match(out, /### ZCL_SALES_UTIL \(type CLAS\/OC, package ZSALES, ADT URI \/sap\/bc\/adt\/oo\/classes\/zcl_sales_util\)/);
    assert.match(out, /```abap\nCLASS zcl_sales_util DEFINITION PUBLIC\./);
    assert.match(out, /Not found or not readable on the system: @ZNOPE/);
    assert.doesNotMatch(out, /@ANSWERTHINK/);
    assert.deepStrictEqual(steps.filter(s => s.state !== 'running').map(s => [s.id, s.state]),
        [['mention-ZCL_SALES_UTIL', 'done'], ['mention-ZNOPE', 'error']]);
});

test('mentions without SAP connection: prompt kept, note added, no SAP calls', async () => {
    connected = false;
    const out = await enrichPrompt('s1', 'Review @ZSALES_REPORT');
    assert.match(out, /no SAP system is connected/);
    assert.equal(calls.length, 0);
    assert.equal(await enrichPrompt('s1', 'no mentions here'), 'no mentions here');
});

test('dumps: HTML summary turned into text, error name from category', async () => {
    const d = await listDumps('s1');
    assert.equal(d[0].error, 'COMPUTE_INT_ZERODIVIDE');
    assert.match(d[0].summary, /Runtime error COMPUTE_INT_ZERODIVIDE/);
    assert.match(d[0].summary, /Program\s+ZSALES_REPORT/);
    assert.doesNotMatch(d[0].summary, /</);
});
