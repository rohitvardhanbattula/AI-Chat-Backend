'use strict';
/**
 * Streaming + tool loop + images + web search, with the GenAI Hub HTTP client mocked.
 * Run: npm test
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('stream');

// ── Scripted upstream ────────────────────────────────────────────────────────
const calls = [];
let script = [];               // queue of (req) => response
const httpClientPath = require.resolve('@sap-cloud-sdk/http-client');
require.cache[httpClientPath] = {
    id: httpClientPath, filename: httpClientPath, loaded: true,
    exports: {
        executeHttpRequest: async (_dest, req) => {
            calls.push(req);
            const next = script.shift();
            if (!next) throw new Error('unexpected upstream call ' + req.url);
            return next(req);
        }
    }
};
const sse = events => Readable.from(events.map(e => `data: ${JSON.stringify(e)}\n\n`));
const claudeText = (...parts) => sse([
    { type: 'message_start', message: { usage: { input_tokens: 5 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    ...parts.map(t => ({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: t } })),
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
    { type: 'message_stop' }
]);

const stream = require('../srv/lib/ai/stream');
const { StreamSink, runWithStream, finishStream } = stream;

function collector() {
    const events = [];
    const sink = new StreamSink(t => events.push(['chunk', t]), () => events.push(['reset']));
    const screen = () => events.reduce((s, [k, t]) => (k === 'reset' ? '' : s + t), '');
    return { sink, events, screen };
}

test('anthropic SSE: text deltas, tool_use with partial JSON, bedrock base64 envelope', async () => {
    const { sink, screen } = collector();
    const inner = { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: ' world' } };
    const body = Readable.from([
        'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hel',     // split mid-JSON
        'lo"}}\r\n\r\n',
        `data: ${JSON.stringify({ bytes: Buffer.from(JSON.stringify(inner)).toString('base64') })}\n\n`,
        'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"t1","name":"dataset_query"}}\n\n',
        'data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"where\\": \\"A"}}\n\n',
        'data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":" > 1\\"}"}}\n\n',
        'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"}}\n\n'
    ]);
    const res = await stream.readAnthropicStream(body, sink);
    assert.equal(res.content, 'Hello world');
    assert.equal(screen(), 'Hello world');
    assert.deepEqual(res.toolCalls, [{ id: 't1', name: 'dataset_query', arguments: { where: 'A > 1' } }]);
});

test('openai SSE: content + tool call fragments; non-SSE JSON fallback', async () => {
    const { sink, screen } = collector();
    const body = sse([
        { choices: [], prompt_filter_results: [] },
        { choices: [{ delta: { content: 'Hi ' } }] },
        { choices: [{ delta: { content: 'there' } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'web_', arguments: '{"que' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'search', arguments: 'ry":"x"}' } }] } }] }
    ]);
    const res = await stream.readOpenAIStream(body, sink);
    assert.equal(screen(), 'Hi there');
    assert.deepEqual(res.toolCalls, [{ id: 'c1', name: 'web_search', arguments: { query: 'x' } }]);

    const plain = collector();
    const r2 = await stream.readOpenAIStream(Readable.from([JSON.stringify({ choices: [{ message: { content: 'whole answer' } }] })]), plain.sink);
    assert.equal(r2.content, 'whole answer');
    assert.equal(plain.screen(), 'whole answer');
});

test('sink: rollback after a failed attempt, finishStream sends only the missing tail', () => {
    const { sink, events, screen } = collector();
    sink.delta('Part one.');
    const mark = sink.mark();
    sink.delta(' broken attem');
    sink.rollbackTo(mark);
    assert.equal(screen(), 'Part one.');
    finishStream(sink, 'Part one. Complete.');
    assert.equal(screen(), 'Part one. Complete.');
    assert.deepEqual(events.at(-1), ['chunk', ' Complete.']);
    finishStream(sink, 'Something else entirely');
    assert.equal(screen(), 'Something else entirely');
});

test('Claude via GenAI Hub streams through the agentic tool loop (web search tool) word by word', async () => {
    const { callClaude } = require('../srv/lib/ai/llm-provider');
    const { runWithRequestContext } = require('../srv/lib/data/context');
    script = [
        req => {
            assert.match(req.url, /invoke-with-response-stream$/);
            assert.equal(req.responseType, 'stream');
            assert.ok(req.data.tools.some(t => t.name === 'web_search'), 'web_search offered when enabled');
            return { data: sse([
                { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
                { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Let me check.' } },
                { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'tu1', name: 'web_search' } },
                { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"query":"latest S/4HANA release"}' } },
                { type: 'message_delta', delta: { stop_reason: 'tool_use' } }
            ]) };
        },
        req => {
            assert.match(req.url, /^\/inference\/deployments\/[^/]+\/chat\/completions/);
            assert.equal(req.data.model, 'sonar');
            return { data: { choices: [{ message: { content: 'S/4HANA 2025 FPS01 is current.' } }], search_results: [{ title: 'SAP Help', url: 'https://help.sap.com/x' }] } };
        },
        req => {
            const last = req.data.messages.at(-1);
            assert.equal(last.content[0].type, 'tool_result');
            assert.match(last.content[0].content, /FPS01[\s\S]*help\.sap\.com/);
            return { data: claudeText('The latest ', 'release is ', 'FPS01 ([SAP Help](https://help.sap.com/x)).') };
        }
    ];
    const { sink, events, screen } = collector();
    const res = await runWithStream(sink, () => runWithRequestContext({ userId: 'u', specText: null, webSearch: true },
        () => callClaude(null, 'What is the latest S/4HANA release?', [], undefined, null, 'general')));
    assert.equal(res.content, 'Let me check.\n\nThe latest release is FPS01 ([SAP Help](https://help.sap.com/x)).');
    assert.equal(screen(), res.content, 'what the user saw equals what gets stored');
    assert.ok(events.filter(e => e[0] === 'chunk').length >= 4, 'arrives in several chunks');
});

test('no streaming endpoint → falls back to the normal request; images reach GPT as vision input', async () => {
    const { callGPT4o } = require('../srv/lib/ai/llm-provider');
    const { runWithRequestContext } = require('../srv/lib/data/context');
    const images = require('../srv/lib/files/images');
    const origLoad = images.loadImages;
    images.loadImages = async (ids, userId) => ids.map(id => ({ id, userId, mimeType: 'image/png', base64: 'iVBORw0KGgo=' }));
    script = [
        () => { throw Object.assign(new Error('404'), { response: { status: 404, data: Readable.from(['{"error":"not found"}']) } }); },
        req => {
            assert.notEqual(req.responseType, 'stream');
            const user = req.data.messages.at(-1);
            assert.equal(user.content[1].type, 'image_url');
            assert.match(user.content[1].image_url.url, /^data:image\/png;base64,iVBOR/);
            return { data: { choices: [{ message: { content: 'The screenshot shows a short dump.' } }] } };
        }
    ];
    const { sink, screen } = collector();
    try {
        const res = await runWithStream(sink, () => runWithRequestContext(
            { userId: 'u', specText: '[[image:11111111-2222-3333-4444-555555555555]] Image attached' },
            () => callGPT4o(null, 'What does this show?', 'sys', [])));
        assert.equal(res.content, 'The screenshot shows a short dump.');
        assert.equal(screen(), 'The screenshot shows a short dump.');
    } finally {
        images.loadImages = origLoad;
    }
});

test('a stream that dies mid-answer is rolled back before the retry', async () => {
    const { callGPT4o } = require('../srv/lib/ai/llm-provider');
    const broken = () => Readable.from((async function* () {
        yield 'data: {"choices":[{"delta":{"content":"Half an ans"}}]}\n\n';
        throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    })());
    script = [
        () => ({ data: broken() }),
        () => ({ data: sse([{ choices: [{ delta: { content: 'Full answer.' } }] }]) })
    ];
    const { sink, events, screen } = collector();
    const res = await runWithStream(sink, () => callGPT4o(null, 'q', 'sys', []));
    assert.equal(res.content, 'Full answer.');
    assert.equal(screen(), 'Full answer.');
    assert.ok(events.some(e => e[0] === 'reset'), 'browser was told to discard the partial text');
});
