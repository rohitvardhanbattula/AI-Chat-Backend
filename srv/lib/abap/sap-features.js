'use strict';
/**
 * SAP features for the UI, all read-only through the ADT MCP bridge:
 *   - searchObjects   autocomplete for @-mentions
 *   - listDumps       recent short dumps (ST22) for the dump analyser
 *   - enrichPrompt    @ZCL_X in a message → the object's source is read from the
 *                     system and given to the model (with its ADT URI, so the model
 *                     can run a where-used list or read related objects)
 */
const mcpBridge = require('./adt-mcp-bridge');
const { getStreamSink } = require('../ai/stream');

const MAX_MENTIONS = 5;
const MAX_SOURCE_CHARS = 30_000;
const MAX_TOTAL_CHARS = 80_000;
const RE_MENTION = /(^|[\s(,;:])@([A-Za-z][\w/]{2,39})\b/g;

const isConnected = sessionId => !!sessionId && mcpBridge.getToolsForLLM(sessionId).length > 0;

function parseJson(text) {
    try { return JSON.parse(text); } catch { return null; }
}

/** Object search on the connected system. */
async function searchObjects(sessionId, query, max = 12) {
    const q = String(query || '').trim().replace(/\*+$/, '');
    if (!isConnected(sessionId) || q.length < 2) return [];
    const res = parseJson(await mcpBridge.executeTool(sessionId, 'searchObject', { query: `${q.toUpperCase()}*`, max }));
    if (!res || res.error || !Array.isArray(res.results)) {
        throw new Error(res?.error || 'Object search failed on the SAP system.');
    }
    return res.results.map(r => ({
        name: r['adtcore:name'],
        type: r['adtcore:type'],
        uri: r['adtcore:uri'],
        packageName: r['adtcore:packageName'] || null,
        description: r['adtcore:description'] || null,
    })).filter(r => r.name && r.uri);
}

/** Find one object by exact name and read its main source. */
async function readObject(sessionId, name) {
    const upper = name.toUpperCase();
    const hits = await searchObjects(sessionId, upper, 20);
    const hit = hits.find(h => h.name.toUpperCase() === upper);
    if (!hit) return { name: upper, found: false };
    const res = parseJson(await mcpBridge.executeTool(sessionId, 'getObjectSource', { objectSourceUrl: `${hit.uri}/source/main` }));
    if (!res || res.error || typeof res.source !== 'string') {
        return { name: upper, found: true, readable: false, ...hit, error: res?.error || 'source not readable' };
    }
    return { ...hit, name: hit.name.toUpperCase(), found: true, readable: true, source: res.source };
}

const stripHtml = s => String(s || '')
    .replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|tr|li|h\d)>/gi, '\n').replace(/<\/t[dh]>/gi, '  ')
    .replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();

/** Recent short dumps of the connected user. */
async function listDumps(sessionId, max = 20) {
    if (!isConnected(sessionId)) return [];
    const res = parseJson(await mcpBridge.executeTool(sessionId, 'dumps', {}));
    if (!res || res.error) throw new Error(res?.error || 'Could not read short dumps from the SAP system.');
    const list = res.dumps?.dumps || res.dumps || [];
    return list.slice(0, max).map(d => {
        const summary = stripHtml(d.text).slice(0, 1500);
        const cat = (d.categories || []).map(c => c.label || c.term).filter(Boolean);
        return {
            id: d.id,
            author: d.author || null,
            error: cat[0] || (summary.split('\n')[0] || 'Short dump').slice(0, 120),
            categories: cat,
            summary,
        };
    });
}

/**
 * Replace nothing in the user's text; append the source of every @OBJECT the system knows,
 * so the model works from the real code. Each read shows up in the progress trail.
 */
async function enrichPrompt(sessionId, prompt) {
    const names = [];
    let m;
    RE_MENTION.lastIndex = 0;
    while ((m = RE_MENTION.exec(prompt)) !== null) {
        const n = m[2].toUpperCase();
        if (!names.includes(n)) names.push(n);
    }
    if (names.length === 0) return prompt;

    const sink = getStreamSink();
    if (!isConnected(sessionId)) {
        sink?.step('mentions', 'Objects with @ need an SAP connection', 'error', 'Connect an SAP system to read them.');
        return `${prompt}\n\n(Note: the user referenced ${names.map(n => `@${n}`).join(', ')}, but no SAP system is connected, so their source is not available. Say so if it matters.)`;
    }

    const blocks = [];
    const missing = [];
    let total = 0;
    for (const name of names.slice(0, MAX_MENTIONS)) {
        const id = `mention-${name}`;
        sink?.step(id, `Reading ${name} from the SAP system`, 'running');
        let obj;
        try { obj = await readObject(sessionId, name); } catch (err) { obj = { name, found: false, error: err.message }; }
        if (!obj.found || !obj.readable) {
            sink?.step(id, `Reading ${name} from the SAP system`, 'error', obj.found ? 'Found, but its source could not be read' : 'Not found on the system');
            missing.push(name);
            continue;
        }
        let src = obj.source;
        if (src.length > MAX_SOURCE_CHARS) src = `${src.slice(0, MAX_SOURCE_CHARS)}\n* … (truncated, ${obj.source.length} characters in total)`;
        if (total + src.length > MAX_TOTAL_CHARS) { missing.push(name); sink?.step(id, `Reading ${name} from the SAP system`, 'error', 'Skipped: too much source in one message'); continue; }
        total += src.length;
        sink?.step(id, `Reading ${name} from the SAP system`, 'done', `${obj.source.split('\n').length} lines${obj.packageName ? `, package ${obj.packageName}` : ''}`);
        blocks.push(`### ${obj.name} (type ${obj.type}${obj.packageName ? `, package ${obj.packageName}` : ''}, ADT URI ${obj.uri})\n\`\`\`abap\n${src}\n\`\`\``);
    }

    let out = prompt;
    if (blocks.length) {
        out += `\n\n---\nSource of the objects referenced with @, read just now from the connected SAP system ` +
            `(use the ADT URI with tools such as usageReferences or objectStructure if you need more):\n\n${blocks.join('\n\n')}`;
    }
    if (missing.length) out += `\n\n(Not found or not readable on the system: ${missing.map(n => `@${n}`).join(', ')}. Tell the user.)`;
    return out;
}

module.exports = { searchObjects, listDumps, enrichPrompt, readObject, stripHtml };
