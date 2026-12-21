'use strict';
/**
 * Word-by-word streaming.
 *
 * A StreamSink is attached to the request with AsyncLocalStorage, so every
 * provider call deep inside GenerationHandler / agenticToolLoop can push text
 * deltas to the browser without changing any function signatures. When no sink
 * is active (e.g. the non-streaming OData action) everything works as before.
 *
 * Protocol to the browser (SSE, see server.js):
 *   { status: 'chunk', content: '<delta>' }   append text
 *   { status: 'reset' }                       discard what was shown (ABAP retry, provider fallback)
 *   { status: 'step', step: {id,label,state,detail?} }  progress of tool calls / checks (live trail in the UI)
 */
const { AsyncLocalStorage } = require('async_hooks');
const { StringDecoder } = require('string_decoder');

const als = new AsyncLocalStorage();
const STREAM_IDLE_MS = 120_000;     // upstream silent this long → abort

class StreamSink {
    /**
     * @param {(delta: string) => void} onChunk
     * @param {() => void} onReset
     * @param {(step: {id: string, label: string, state: 'running'|'done'|'error', detail?: string}) => void} [onStep]
     */
    constructor(onChunk, onReset, onStep) {
        this.onChunk = onChunk;
        this.onReset = onReset;
        this.onStep = onStep || null;
        this.text = '';
        this.pendingSeparator = false;
    }

    delta(t) {
        if (!t) return;
        if (this.pendingSeparator && this.text) t = `\n\n${t}`;
        this.pendingSeparator = false;
        this.text += t;
        this.onChunk(t);
    }

    /** Next text starts a new paragraph (between tool-loop steps). */
    separate() { if (this.text) this.pendingSeparator = true; }

    mark() { return this.text.length; }

    /** Undo everything streamed after `mark` (a failed attempt that will be retried). */
    rollbackTo(mark) {
        if (this.text.length === mark) return;
        this.text = this.text.slice(0, mark);
        this.pendingSeparator = false;
        this.onReset();
        if (this.text) this.onChunk(this.text);
    }

    reset() { this.rollbackTo(0); }

    /** Report progress (a tool call or a verification stage). Never throws. */
    step(id, label, state = 'running', detail) {
        if (!this.onStep) return;
        try {
            this.onStep({ id: String(id), label: String(label).slice(0, 160), state, ...(detail ? { detail: String(detail).slice(0, 300) } : {}) });
        } catch { /* progress is best-effort */ }
    }
}

const runWithStream = (sink, fn) => (sink ? als.run(sink, fn) : fn());
const getStreamSink = () => als.getStore() || null;

/**
 * Make sure the browser ends up showing exactly `output`: send only the missing
 * tail when it extends what was streamed, otherwise reset and send it whole.
 */
function finishStream(sink, output) {
    const text = output || '';
    if (!sink.text) { sink.delta(text); return; }
    if (text.startsWith(sink.text)) { sink.pendingSeparator = false; sink.delta(text.slice(sink.text.length)); return; }
    sink.reset();
    sink.delta(text);
}

// ── SSE parsing ──────────────────────────────────────────────────────────────
/**
 * Yields every JSON payload of `data:` lines in an SSE byte stream.
 * Also returns non-SSE bodies via `out.raw` so callers can fall back to a
 * plain JSON response (some gateways answer a stream request without streaming).
 */
async function* sseJson(stream, out = {}) {
    const decoder = new StringDecoder('utf8');
    let buf = '';
    let sawData = false;
    out.raw = '';
    let idle;
    const arm = () => {
        clearTimeout(idle);
        idle = setTimeout(() => stream.destroy?.(new Error('Upstream stream idle timeout')), STREAM_IDLE_MS);
    };
    arm();
    try {
        for await (const chunk of stream) {
            arm();
            const s = typeof chunk === 'string' ? chunk : decoder.write(Buffer.from(chunk));
            if (!sawData && out.raw.length < 2_000_000) out.raw += s;
            buf += s;
            let nl;
            while ((nl = buf.indexOf('\n')) !== -1) {
                const line = buf.slice(0, nl).replace(/\r$/, '');
                buf = buf.slice(nl + 1);
                if (!line.startsWith('data:')) continue;
                const payload = line.slice(5).trim();
                if (!payload || payload === '[DONE]') continue;
                let json;
                try { json = JSON.parse(payload); } catch { continue; }
                sawData = true;
                // Bedrock-style envelope { bytes: base64(json) } / { chunk: { bytes } }
                const bytes = json?.bytes || json?.chunk?.bytes;
                if (typeof bytes === 'string') {
                    try { json = JSON.parse(Buffer.from(bytes, 'base64').toString('utf8')); } catch { continue; }
                }
                yield json;
            }
        }
        const tail = buf.replace(/\r$/, '');
        if (tail.startsWith('data:')) {
            const payload = tail.slice(5).trim();
            if (payload && payload !== '[DONE]') { try { sawData = true; yield JSON.parse(payload); } catch { /* ignore */ } }
        }
    } finally {
        clearTimeout(idle);
        out.sawData = sawData;
    }
}

/** Read a whole stream into a string (for error bodies). */
async function readAll(stream) {
    if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') return stream;
    const parts = [];
    for await (const c of stream) parts.push(Buffer.from(c));
    const text = Buffer.concat(parts).toString('utf8');
    try { return JSON.parse(text); } catch { return text; }
}

/** Anthropic Messages stream (direct API or SAP AI Core /invoke-with-response-stream). */
/** Timing of one streamed answer, for the "is it really streaming?" log line. */
function newStats() { return { started: Date.now(), firstText: null, lastText: null, deltas: 0 }; }
function noteDelta(stats) { const t = Date.now(); if (stats.firstText === null) stats.firstText = t; stats.lastText = t; stats.deltas++; }
function summarise(stats, out, label) {
    const ms = t => (t === null ? '-' : `${t - stats.started}ms`);
    return `${label} | sse=${out.sawData ? 'yes' : 'NO (GenAI Hub returned one complete JSON response)'} textChunks=${stats.deltas} ` +
        `firstText=${ms(stats.firstText)} lastText=${ms(stats.lastText)} ` +
        `writingSpan=${stats.firstText === null ? '-' : `${stats.lastText - stats.firstText}ms`}`;
}

async function readAnthropicStream(stream, sink, label = 'claude') {
    const blocks = [];
    let stopReason = null;
    const out = {};
    const stats = newStats();
    try {
    for await (const ev of sseJson(stream, out)) {
        switch (ev.type) {
            case 'content_block_start': {
                const cb = ev.content_block || {};
                blocks[ev.index] = { type: cb.type, text: '', id: cb.id, name: cb.name, json: '' };
                if (cb.type === 'text' && cb.text) { blocks[ev.index].text += cb.text; sink?.delta(cb.text); noteDelta(stats); }
                break;
            }
            case 'content_block_delta': {
                const b = blocks[ev.index] || (blocks[ev.index] = { type: 'text', text: '', json: '' });
                const d = ev.delta || {};
                if (d.type === 'text_delta' && d.text) { b.text += d.text; sink?.delta(d.text); noteDelta(stats); }
                else if (d.type === 'input_json_delta') b.json += d.partial_json || '';
                break;
            }
            case 'message_delta': stopReason = ev.delta?.stop_reason || stopReason; break;
            case 'error': throw Object.assign(new Error(`Claude stream error: ${ev.error?.message || 'unknown'}`), { status: ev.error?.type === 'overloaded_error' ? 529 : 500 });
            default: break;
        }
    }
    } finally {
        console.log(`[Stream] ${summarise(stats, out, label)}`);
    }
    if (!out.sawData) {
        // Not an SSE stream: treat as a normal JSON response.
        let data;
        try { data = JSON.parse(out.raw); } catch { throw new Error('Empty or unreadable streaming response from Claude'); }
        const content = data?.content || [];
        const text = content.filter(b => b.type === 'text').map(b => b.text).join('');
        sink?.delta(text);
        const toolUses = content.filter(b => b.type === 'tool_use');
        return { content: text, toolCalls: toolUses.length ? toolUses.map(b => ({ id: b.id, name: b.name, arguments: b.input })) : null, stopReason: data?.stop_reason };
    }
    const text = blocks.filter(b => b && b.type === 'text').map(b => b.text).join('');
    const tools = blocks.filter(b => b && b.type === 'tool_use');
    const toolCalls = tools.length ? tools.map(b => {
        return { id: b.id, name: b.name, arguments: safeJson(b.json) };
    }) : null;
    return { content: text, toolCalls, stopReason };
}

/** OpenAI / Azure OpenAI chat.completions stream. */
async function readOpenAIStream(stream, sink, label = 'gpt') {
    let text = '';
    const calls = [];
    const out = {};
    const stats = newStats();
    try {
    for await (const ev of sseJson(stream, out)) {
        if (ev.error) throw Object.assign(new Error(`GPT stream error: ${ev.error.message || 'unknown'}`), { status: Number(ev.error.code) || 500 });
        const delta = ev.choices?.[0]?.delta;
        if (!delta) continue;                                   // Azure sends prompt_filter_results first
        if (delta.content) { text += delta.content; sink?.delta(delta.content); noteDelta(stats); }
        for (const tc of delta.tool_calls || []) {
            const i = tc.index ?? calls.length;
            const c = calls[i] || (calls[i] = { id: '', name: '', args: '' });
            if (tc.id) c.id = tc.id;
            if (tc.function?.name) c.name += tc.function.name;
            if (tc.function?.arguments) c.args += tc.function.arguments;
        }
    }
    } finally {
        console.log(`[Stream] ${summarise(stats, out, label)}`);
    }
    if (!out.sawData) {
        let data;
        try { data = JSON.parse(out.raw); } catch { throw new Error('Empty or unreadable streaming response from GPT'); }
        const msg = data?.choices?.[0]?.message || {};
        sink?.delta(msg.content || '');
        const raw = msg.tool_calls || [];
        return { content: msg.content || '', toolCalls: raw.length ? raw.map(tc => ({ id: tc.id, name: tc.function.name, arguments: safeJson(tc.function.arguments) })) : null };
    }
    const toolCalls = calls.filter(Boolean).filter(c => c.name).map(c => ({ id: c.id, name: c.name, arguments: safeJson(c.args) }));
    return { content: text, toolCalls: toolCalls.length ? toolCalls : null };
}

function safeJson(s) {
    if (!s) return {};
    try { return JSON.parse(s); } catch { return {}; }
}

module.exports = {
    StreamSink, runWithStream, getStreamSink, finishStream,
    sseJson, readAll, readAnthropicStream, readOpenAIStream
};