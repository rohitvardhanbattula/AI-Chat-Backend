'use strict';
// Tests for the ABAP verification loop: released-API check, abaplint parser check,
// SAP compile check (mocked ADT bridge) and the fix-pass loop (mocked models).
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const srv = p => path.resolve(__dirname, '../srv', p);

// ── Mock the MCP bridge (no child process, no SAP) ─────────────────────────────
const sapCalls = [];
let sapResponder = () => JSON.stringify({ status: 'success', result: [] });
let sapConnected = true;
require.cache[srv('lib/abap/adt-mcp-bridge.js')] = {
    id: srv('lib/abap/adt-mcp-bridge.js'), filename: srv('lib/abap/adt-mcp-bridge.js'), loaded: true,
    exports: {
        getToolsForLLM: () => sapConnected ? [{ name: 'syntaxCheckCode' }, { name: 'searchObject' }] : [],
        executeTool: async (sessionId, name, args) => { sapCalls.push({ sessionId, name, args }); return sapResponder(args); }
    }
};

// ── Mock the model providers ──────────────────────────────────────────────────
let modelAnswers = [];
const modelPrompts = [];
const nextAnswer = async (prompt) => { modelPrompts.push(prompt); return { content: modelAnswers.shift() }; };
require.cache[srv('lib/ai/llm-provider.js')] = {
    id: srv('lib/ai/llm-provider.js'), filename: srv('lib/ai/llm-provider.js'), loaded: true,
    exports: {
        callGemini: (_s, p) => nextAnswer(p), callGPT4o: (_s, p) => nextAnswer(p),
        callSAPGenAIHub: (_s, p) => nextAnswer(p), callClaude: (_s, p) => nextAnswer(p),
        resolveClaudeModel: () => 'claude-test'
    }
};

// ── Released-API fixture (states as in SAP's objectReleaseInfo_PCELatest.json) ─
const sync = require(srv('lib/abap/cloudification-sync.js'));
sync._setCacheForTests([
    { object: 'MARA', state: 'NOT_TO_BE_RELEASED', successor: 'I_PRODUCT', successors: ['I_PRODUCT', 'I_PRODUCTSALES'], tier: 1 },
    { object: 'VBAK', state: 'NOT_TO_BE_RELEASED', successor: 'I_SALESDOCUMENT', successors: ['I_SALESDOCUMENT'], tier: 1 },
    { object: 'I_PRODUCT', state: 'RELEASED', successors: [], type: 'DDLS', tier: 1 },
    { object: 'I_SALESDOCUMENT', state: 'RELEASED', successors: [], type: 'DDLS', tier: 1 },
    { object: 'I_SALESORDER', state: 'RELEASED', successors: [], type: 'DDLS', tier: 1 },
    { object: 'IF_OO_ADT_CLASSRUN', state: 'RELEASED', successors: [], type: 'INTF', tier: 1 },
    { object: 'CL_GUI_FRONTEND_SERVICES', state: 'CLASSIC_API', successors: [], type: 'CLAS', tier: 2 },
    { object: 'BAPI_SALESORDER_CREATEFROMDAT2', state: 'CLASSIC_API', successors: [], type: 'FUNC', tier: 2 }
]);

const { performValidation } = require(srv('lib/abap/validation.js'));
const { checkOnSapSystem, classifyBlock, toScratchSource } = require(srv('lib/abap/sap-check.js'));
const { executeReleasedApiLookup } = require(srv('lib/abap/released-api-tool.js'));
const { generateWithValidation } = require(srv('lib/handlers/GenerationHandler.js'));

const cls = body => '```abap\nCLASS zcl_demo DEFINITION PUBLIC FINAL CREATE PUBLIC.\n  PUBLIC SECTION.\n    INTERFACES if_oo_adt_classrun.\nENDCLASS.\n' +
    `CLASS zcl_demo IMPLEMENTATION.\n  METHOD if_oo_adt_classrun~main.\n${body}\n  ENDMETHOD.\nENDCLASS.\n\`\`\``;
const BAD  = 'Reads products.\n\n' + cls('    SELECT matnr FROM mara INTO TABLE @DATA(lt_mara).\n    DATA(lo) = NEW cl_made_up_helper( ).');
const GOOD = 'Reads products.\n\n' + cls('    SELECT product FROM i_product INTO TABLE @DATA(lt_product).\n    out->write( lt_product ).');

test.beforeEach(() => { sapCalls.length = 0; modelPrompts.length = 0; modelAnswers = []; sapConnected = true; sapResponder = () => JSON.stringify({ status: 'success', result: [] }); });

test('released-API check flags 4-letter classic tables, classic APIs and invented SAP classes', async () => {
    const r = await performValidation(BAD);
    assert.equal(r.isInvalid, true);
    const objs = r.repoErrors.map(e => e.obj).sort();
    assert.deepStrictEqual(objs, ['CL_MADE_UP_HELPER', 'MARA']);
    assert.match(r.internalFeedback, /I_PRODUCT/);

    const classic = await performValidation(cls("    CALL FUNCTION 'BAPI_SALESORDER_CREATEFROMDAT2'."));
    assert.deepStrictEqual(classic.repoErrors.map(e => e.type), ['classic_api']);
});

test('released-API check passes clean ABAP Cloud code', async () => {
    const r = await performValidation(GOOD);
    assert.equal(r.isInvalid, false, r.internalFeedback);
});

test('abaplint catches broken block structure', async () => {
    const r = await performValidation(GOOD.replace('  ENDMETHOD.\n', ''));
    assert.equal(r.isInvalid, true);
    assert.ok(r.syntaxErrors.length > 0);
});

test('SAP check renames the class to the scratch object and maps messages back', async () => {
    sapResponder = () => JSON.stringify({ status: 'success', result: [
        { severity: 'E', line: 7, text: 'The field "LT_X" is unknown in ZCL_AI_SYNTAX_SCRATCH.' },
        { severity: 'W', line: 3, text: 'Some warning' }
    ] });
    const r = await checkOnSapSystem('sess-1', GOOD);
    assert.equal(r.status, 'failed');
    assert.equal(sapCalls.length, 1);
    assert.equal(sapCalls[0].name, 'syntaxCheckCode');
    assert.equal(sapCalls[0].args.mainUrl, '/sap/bc/adt/oo/classes/zcl_ai_syntax_scratch');
    assert.match(sapCalls[0].args.code, /CLASS zcl_ai_syntax_scratch DEFINITION PUBLIC/);
    assert.doesNotMatch(sapCalls[0].args.code, /zcl_demo/i);
    assert.match(r.feedback, /Line 7: .*ZCL_DEMO/);
    assert.equal(r.objects[0].warnings.length, 1);
});

test('SAP check: snippets become the scratch report, CDS is skipped, no connection → skipped', async () => {
    assert.deepStrictEqual(classifyBlock("SELECT * FROM i_product INTO TABLE @DATA(lt)."), { kind: 'program', name: null });
    const { source, lineOffset } = toScratchSource('WRITE 1.', { kind: 'program', name: null });
    assert.equal(lineOffset, 1);
    assert.match(source, /^REPORT zai_syntax_scratch\./);
    assert.equal(classifyBlock('@EndUserText.label: \'x\'\ndefine view entity ZI_X as select from i_product { key Product }').kind, 'skip');

    sapConnected = false;
    const r = await checkOnSapSystem('sess-1', GOOD);
    assert.equal(r.status, 'skipped');
    assert.equal(sapCalls.length, 0);
});

test('SAP check reports a missing scratch object as unavailable, not as a compile error', async () => {
    sapResponder = () => JSON.stringify({ error: 'Syntax check failed: Resource ZCL_AI_SYNTAX_SCRATCH does not exist' });
    const r = await checkOnSapSystem('sess-1', GOOD);
    assert.equal(r.status, 'unavailable');
    assert.match(r.summary, /scratch class ZCL_AI_SYNTAX_SCRATCH not found/);
});

test('loop: unreleased objects + SAP errors are fed back, the fixed answer passes with a footer', async () => {
    let call = 0;
    sapResponder = () => JSON.stringify({ status: 'success', result: call++ === 0 ? [{ severity: 'E', line: 7, text: 'MARA is not released for cloud development' }] : [] });
    modelAnswers = [BAD, GOOD];
    const out = await generateWithValidation('sess-1', 'claude', 'read 10 products', [], 'abap-simple', null);
    assert.equal(modelPrompts.length, 2);
    assert.match(modelPrompts[1], /SAP Compiler Errors/);
    assert.match(modelPrompts[1], /Replace 'MARA' with the released successor 'I_PRODUCT'/);
    assert.ok(out.startsWith(GOOD));
    assert.match(out, /✅ \*\*Compiled on the connected SAP system:\*\* ZCL_DEMO: compiles/);
    assert.match(out, /✅ \*\*ABAP Cloud check:\*\*/);
});

test('loop: stops after MAX_RETRIES and lists remaining issues', async () => {
    modelAnswers = [BAD, BAD, BAD];
    const out = await generateWithValidation('sess-1', 'gpt4o', 'read products', [], 'abap-simple', null);
    assert.equal(modelPrompts.length, 3);
    assert.match(out, /issues remained after all fix attempts/);
    assert.match(out, /\*\*Remaining issues\*\*/);
});

test('loop: prose answers and general category are returned untouched', async () => {
    modelAnswers = ['RAP is the ABAP RESTful Application Programming model.'];
    assert.equal(await generateWithValidation('s', 'claude', 'what is RAP', [], 'abap-simple', null), 'RAP is the ABAP RESTful Application Programming model.');
    modelAnswers = [BAD];
    assert.equal(await generateWithValidation('s', 'claude', 'x', [], 'general', null), BAD);
    assert.equal(sapCalls.length, 0);
});

test('released_api_lookup: state + successors and keyword search', () => {
    const r = JSON.parse(executeReleasedApiLookup({ objects: ['mara', 'ZCL_MINE', 'CL_NOPE'], search: 'sales' }));
    assert.deepStrictEqual(r.objects[0].releasedSuccessors, ['I_PRODUCT', 'I_PRODUCTSALES']);
    assert.equal(r.objects[1].state, 'CUSTOMER_OBJECT');
    assert.equal(r.objects[2].state, 'NOT_IN_LIST');
    assert.deepStrictEqual(r.search.results.map(x => x.object), ['I_SALESORDER', 'I_SALESDOCUMENT']);
});

test('progress steps: check → fix → re-check are reported, tool labels are readable', async () => {
    const { StreamSink, runWithStream } = require(srv('lib/ai/stream.js'));
    const { describeTool } = require(srv('lib/ai/step-labels.js'));
    const steps = [];
    const sink = new StreamSink(() => {}, () => {}, s => steps.push(s));
    modelAnswers = [BAD, GOOD];
    await runWithStream(sink, () => generateWithValidation('sess-1', 'claude', 'read products', [], 'abap-simple', null));
    const trail = steps.map(s => `${s.id}:${s.state}`);
    assert.deepStrictEqual(trail, ['verify-1:running', 'verify-1:error', 'fix-1:done', 'verify-2:running', 'verify-2:done']);
    assert.match(steps[1].detail, /not released: .*MARA/);
    assert.match(steps[2].label, /^Fixing \d+ issues?$/);
    assert.equal(describeTool('getObjectSource', { objectSourceUrl: '/sap/bc/adt/oo/classes/zcl_sales/source/main' }), 'Reading ZCL_SALES from the SAP system');
    assert.equal(describeTool('released_api_lookup', { objects: ['mara'] }), 'Checking release status of MARA');
});
