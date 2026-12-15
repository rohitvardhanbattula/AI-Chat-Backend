'use strict';
// Tests for the GenAI Hub integrations: Prompt Registry loader, eval dataset export,
// Orchestration provider (with a fake OrchestrationClient) and rating→message linking.
process.env.NODE_ENV = 'test';
process.env.USE_ORCHESTRATION = 'gpt4o';
process.env.ORCH_FALLBACK_MODELS = 'gemini-2.5-pro';
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

// ── Fake @sap-ai-sdk/orchestration ────────────────────────────────────────────
const orchCalls = [];
let orchScript = [];
const sdkPath = require.resolve('@sap-ai-sdk/orchestration');
const realSdk = require('@sap-ai-sdk/orchestration');
require.cache[sdkPath] = {
    id: sdkPath, filename: sdkPath, loaded: true,
    exports: {
        ...realSdk,
        OrchestrationClient: class {
            constructor(config, deploymentConfig, destination) { this.config = config; this.deploymentConfig = deploymentConfig; this.destination = destination; }
            async chatCompletion(request) {
                orchCalls.push({ config: this.config, request, destination: this.destination });
                const step = orchScript.shift();
                if (step instanceof Error) throw step;
                return { getContent: () => step.content || '', getToolCalls: () => step.toolCalls };
            }
            async stream() { throw new Error('no streaming in tests'); }
        }
    }
};

const srv = p => path.resolve(__dirname, '../srv', p);
require(srv('lib/abap/cloudification-sync.js'))._setCacheForTests([
    { object: 'MARA', state: 'NOT_TO_BE_RELEASED', successor: 'I_PRODUCT', successors: ['I_PRODUCT'], tier: 1 },
    { object: 'I_PRODUCT', state: 'RELEASED', successors: [], type: 'DDLS', tier: 1 }
]);

const registry = require(srv('lib/ai/prompt-registry.js'));
const { buildExamples, toOptimizerFormat } = require(srv('lib/eval/dataset-export.js'));
const orch = require(srv('lib/ai/orchestration-provider.js'));
const { GLOBAL_SYSTEM_INSTRUCTION } = require(srv('lib/utils/constants.js'));

test.beforeEach(() => { orchCalls.length = 0; orchScript = []; });

// ── Prompt Registry ───────────────────────────────────────────────────────────
test('registry: built-in prompt until templates load; model-specific beats generic; head/highest version wins', () => {
    assert.equal(registry.getSystemInstruction('abap-simple', 'claude'), GLOBAL_SYSTEM_INSTRUCTION);
    const tpl = (name, version, text, head = false) => ({ name, version, isVersionHead: head, spec: { template: [{ role: 'system', content: text }, { role: 'user', content: '{{?input}}' }] } });
    registry._setTemplatesForTests([
        tpl('abap-system', '1.0.0', 'ABAP v1'),
        tpl('abap-system', '1.10.0', 'ABAP v1.10'),
        tpl('abap-system', '1.2.0', 'ABAP v1.2'),
        tpl('abap-system-claude', '2.0.0', 'ABAP optimized for Claude', true),
        tpl('general-system', '1.0.0', 'General v1')
    ]);
    assert.equal(registry.getSystemInstruction('abap-complex', 'claude'), 'ABAP optimized for Claude');
    assert.equal(registry.getSystemInstruction('abap-simple', 'gpt4o'), 'ABAP v1.10');
    assert.equal(registry.getSystemInstruction('general', 'gemini'), 'General v1');
    assert.equal(registry.systemTextOf({ template: [{ role: 'system', content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] }] }), 'a\nb');
});

// ── Eval dataset ──────────────────────────────────────────────────────────────
test('dataset: keeps 4-5 star and SAP-verified answers, drops low-rated, strips footer, masks PII', () => {
    const m = (ID, session_ID, role, content, createdAt, modelId = 'claude') => ({ ID, session_ID, role, content, createdAt, modelId });
    const verified = '```abap\nSELECT product FROM i_product INTO TABLE @DATA(lt).\n```\n---\n**Verification**\n- ✅ **Compiled on the connected SAP system:** snippet: compiles';
    const exhausted = '```abap\nX.\n```\n---\n**Verification** — issues remained after all fix attempts\n- ✅ **Compiled on the connected SAP system:** a';
    const messages = [
        m('u1', 's1', 'user', 'List products, mail me at jane.doe@example.com', '2026-01-01T10:00'),
        m('a1', 's1', 'assistant', verified, '2026-01-01T10:01'),
        m('u2', 's1', 'user', 'What is RAP?', '2026-01-01T10:02'),
        m('a2', 's1', 'assistant', 'RAP is the ABAP RESTful Application Programming model.', '2026-01-01T10:03', 'gpt4o'),
        m('u3', 's2', 'user', 'bad one', '2026-01-02T10:00'),
        m('a3', 's2', 'assistant', verified, '2026-01-02T10:01'),
        m('u4', 's2', 'user', 'unrated prose', '2026-01-02T10:02'),
        m('a4', 's2', 'assistant', 'prose', '2026-01-02T10:03'),
        m('u5', 's3', 'user', 'exhausted', '2026-01-03T10:00'),
        m('a5', 's3', 'assistant', exhausted, '2026-01-03T10:01')
    ];
    const ratings = [{ messageId: 'a2', rating: 5 }, { messageId: 'a3', rating: 1 }];

    const all = buildExamples(messages, ratings, { kind: 'all' });
    assert.deepStrictEqual(all.map(e => e.id).sort(), ['a1', 'a2']);
    const a1 = all.find(e => e.id === 'a1');
    assert.equal(a1.kind, 'abap');
    assert.equal(a1.source, 'sap-verified');
    assert.doesNotMatch(a1.answer, /Verification/);
    assert.doesNotMatch(a1.input, /jane\.doe@example\.com/);
    assert.deepStrictEqual(buildExamples(messages, ratings, { kind: 'abap' }).map(e => e.id), ['a1']);
    assert.deepStrictEqual(buildExamples(messages, ratings, { kind: 'all', model: 'gpt4o' }).map(e => e.id), ['a2']);

    const opt = JSON.parse(toOptimizerFormat(all));
    assert.ok(opt.every(r => typeof r.fields.input === 'string' && typeof r.answer === 'string'));
});

// ── Orchestration ─────────────────────────────────────────────────────────────
test('orchestration: message order, template escaping, tools and fallback models in config', () => {
    const history = [
        { role: 'user', content: 'earlier' }, { role: 'assistant', content: 'reply' },
        { role: 'assistant', toolCalls: [{ id: 't1', name: 'released_api_lookup', arguments: { objects: ['MARA'] } }], content: '' },
        { role: 'tool', results: [{ toolCallId: 't1', name: 'released_api_lookup', result: '{"ok":1}' }] }
    ];
    const msgs = orch.buildMessages('SYS', 'now {{?x}}', history, []);
    assert.deepStrictEqual(msgs.map(m => m.role), ['system', 'user', 'assistant', 'user', 'assistant', 'tool']);
    assert.equal(msgs[3].content, 'now {{?x}}');                    // prompt sits before this turn's tool calls
    const { messagesHistory, messages } = orch.splitForRequest(orch.buildMessages('SYS', 'now {{?x}}', [], []));
    assert.equal(messagesHistory.length, 1);
    assert.equal(messages[0].content, 'now { {?x}}');                // only the templated message is escaped

    const cfg = orch.buildConfig('gpt-5.2', [{ name: 'released_api_lookup', description: 'd', parameters: { type: 'object', properties: {} } }]);
    assert.ok(Array.isArray(cfg));
    assert.deepStrictEqual(cfg.map(c => c.promptTemplating.model.name), ['gpt-5.2', 'gemini-2.5-pro']);
    assert.deepStrictEqual(cfg[0].promptTemplating.model.params, {});            // no temperature for GPT-5
    assert.equal(cfg[1].promptTemplating.model.params.max_tokens > 0, true);
    assert.equal(cfg[0].promptTemplating.prompt.tools[0].function.name, 'released_api_lookup');
});

test('orchestration: full tool loop for an enabled model, fallback to direct path on failure', async () => {
    const { callGPT4o, callGemini } = require(srv('lib/ai/llm-provider.js'));

    orchScript = [
        { content: '', toolCalls: [{ id: 'c1', type: 'function', function: { name: 'released_api_lookup', arguments: '{"objects":["MARA"]}' } }] },
        { content: 'Use I_PRODUCT instead of MARA.' }
    ];
    const res = await callGPT4o(null, 'replacement for MARA?', 'SYS', []);
    assert.equal(res.via, 'orchestration');
    assert.equal(res.content, 'Use I_PRODUCT instead of MARA.');
    assert.equal(orchCalls.length, 2);
    assert.deepStrictEqual(orchCalls[0].destination, { destinationName: 'GENERATIVE_AI_HUB' });
    const second = orchCalls[1].request;
    const toolMsg = second.messages[0];
    assert.equal(toolMsg.role, 'tool');                               // tool result is the newest message
    assert.match(toolMsg.content, /I_PRODUCT/);

    // gemini is not enabled → orchestration is never called (direct path; it fails offline, that's fine)
    orchCalls.length = 0;
    await callGemini(null, 'x', 'SYS', []).catch(() => {});
    assert.equal(orchCalls.length, 0);

    // orchestration error → falls back to the direct GPT deployment (which fails offline here)
    orchScript = [new Error('orchestration down')];
    await assert.rejects(callGPT4o(null, 'x', 'SYS', []), err => !/orchestration down/.test(err.message));
    assert.equal(orchCalls.length, 1);
});
