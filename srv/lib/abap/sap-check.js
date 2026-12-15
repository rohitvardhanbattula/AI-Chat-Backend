'use strict';
/**
 * Real compiler check of generated ABAP on the connected SAP system — read-only.
 *
 * ADT's check run (POST /sap/bc/adt/checkruns) compiles source *sent in the request*
 * against an existing object, exactly like Eclipse does for unsaved edits. Nothing is
 * written, locked or activated, so the MCP server stays in read-only mode.
 *
 * Every global class / report in the answer is renamed (in memory only) to a scratch
 * object and checked against it, so the user's real objects are never involved:
 *
 *   SAP_CHECK_SCRATCH_CLASS    (default ZCL_AI_SYNTAX_SCRATCH)  – empty global class in $TMP
 *   SAP_CHECK_SCRATCH_PROGRAM  (default ZAI_SYNTAX_SCRATCH)     – empty executable program in $TMP
 *
 * Create both once per system (see DEPLOY.md). Give the scratch class the ABAP language
 * version "ABAP for Cloud Development" and the SAP compiler itself rejects every
 * unreleased API — the strongest check there is.
 *
 * CDS, behaviour definitions, interfaces and function modules are reported as not checked.
 */
const mcpBridge = require('./adt-mcp-bridge');
const { extractAbapBlocks, isNonAbapSource } = require('./validation');

const SCRATCH_CLASS   = (process.env.SAP_CHECK_SCRATCH_CLASS   || 'ZCL_AI_SYNTAX_SCRATCH').toUpperCase();
const SCRATCH_PROGRAM = (process.env.SAP_CHECK_SCRATCH_PROGRAM || 'ZAI_SYNTAX_SCRATCH').toUpperCase();
const SAP_CHECK_ENABLED = process.env.SAP_CHECK !== 'off';
const MAX_MESSAGES_PER_OBJECT = 15;
const CHECK_TIMEOUT_MS = Number(process.env.SAP_CHECK_TIMEOUT_MS) || 45_000;

const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
const adtName  = s => encodeURIComponent(s.toLowerCase());

/** Classify one ABAP block: { kind: 'class'|'program'|'skip', name, reason } */
function classifyBlock(code) {
    if (isNonAbapSource(code)) return { kind: 'skip', reason: 'CDS / behaviour / service definition' };
    const cls = code.match(/^\s*CLASS\s+([\w/]+)\s+DEFINITION\b[^.]*\bPUBLIC\b/im);
    if (cls) return { kind: 'class', name: cls[1].toUpperCase() };
    if (/^\s*INTERFACE\s+[\w/]+\s+PUBLIC\b/im.test(code)) return { kind: 'skip', reason: 'global interface' };
    if (/^\s*FUNCTION\s+[\w/]+\s*\./im.test(code))         return { kind: 'skip', reason: 'function module' };
    const rep = code.match(/^\s*(REPORT|PROGRAM)\s+([\w/]+)/im);
    if (rep) return { kind: 'program', name: rep[2].toUpperCase() };
    // A bare snippet (statements, local classes): check it as the body of the scratch report.
    return { kind: 'program', name: null };
}

/** Rewrite a block so it compiles as the scratch object. Returns { source, lineOffset }. */
function toScratchSource(code, info) {
    if (info.kind === 'class') {
        const re = new RegExp(`(^|[^\\w\\/])${escapeRe(info.name)}(?![\\w\\/])`, 'gi');
        return { source: code.replace(re, (_m, pre) => `${pre}${SCRATCH_CLASS.toLowerCase()}`), lineOffset: 0 };
    }
    if (info.name) {
        const re = new RegExp(`^(\\s*(?:REPORT|PROGRAM)\\s+)${escapeRe(info.name)}`, 'im');
        return { source: code.replace(re, `$1${SCRATCH_PROGRAM.toLowerCase()}`), lineOffset: 0 };
    }
    return { source: `REPORT ${SCRATCH_PROGRAM.toLowerCase()}.\n${code}`, lineOffset: 1 };
}

function scratchUrls(kind) {
    return kind === 'class'
        ? { url: `/sap/bc/adt/oo/classes/${adtName(SCRATCH_CLASS)}/source/main`, mainUrl: `/sap/bc/adt/oo/classes/${adtName(SCRATCH_CLASS)}` }
        : { url: `/sap/bc/adt/programs/programs/${adtName(SCRATCH_PROGRAM)}/source/main`, mainUrl: `/sap/bc/adt/programs/programs/${adtName(SCRATCH_PROGRAM)}` };
}

function parseToolResult(text) {
    let parsed;
    try { parsed = JSON.parse(text); } catch { return { error: String(text || 'empty response').slice(0, 500) }; }
    if (parsed?.error) return { error: String(parsed.error) };
    const messages = Array.isArray(parsed?.result) ? parsed.result : (Array.isArray(parsed) ? parsed : []);
    return { messages };
}

const withTimeout = (p, ms) => Promise.race([
    p, new Promise((_, rej) => setTimeout(() => rej(new Error(`SAP syntax check timed out after ${ms} ms`)), ms))
]);

/** Map a compiler message back to the user's names and line numbers. */
function presentMessage(m, info, lineOffset) {
    let text = String(m.text || m.shortText || '').trim();
    const scratch = info.kind === 'class' ? SCRATCH_CLASS : SCRATCH_PROGRAM;
    if (info.name) text = text.replace(new RegExp(escapeRe(scratch), 'gi'), info.name);
    const line = Number(m.line) ? Number(m.line) - lineOffset : null;
    return { severity: String(m.severity || m.type || 'E').toUpperCase().charAt(0), line, text };
}

/** True if the message is only about an object that the same answer creates (not on the system yet). */
function isAboutSiblingObject(text, siblingNames) {
    const upper = text.toUpperCase();
    return siblingNames.some(n => upper.includes(n) && /(unknown|not exist|does not exist|not found|nicht vorhanden|unbekannt|not defined|not active)/i.test(text));
}

/**
 * Compile every ABAP object of an answer on the SAP system.
 * @returns {Promise<{ status: 'passed'|'failed'|'skipped'|'unavailable', objects: Array, feedback: string, summary: string }>}
 */
async function checkOnSapSystem(sessionId, text) {
    if (!SAP_CHECK_ENABLED) return { status: 'skipped', objects: [], feedback: '', summary: 'SAP check disabled (SAP_CHECK=off)' };
    if (!sessionId || mcpBridge.getToolsForLLM(sessionId).every(t => t.name !== 'syntaxCheckCode')) {
        return { status: 'skipped', objects: [], feedback: '', summary: 'No SAP system connected' };
    }

    const blocks = extractAbapBlocks(text).map(code => ({ code, info: classifyBlock(code) }));
    const siblingNames = blocks.map(b => b.info.name).filter(Boolean);
    const objects = [];

    for (const { code, info } of blocks) {
        const label = info.name || (info.kind === 'program' ? 'code snippet' : 'object');
        if (info.kind === 'skip') { objects.push({ name: label, status: 'not_checked', reason: info.reason, errors: [], warnings: [] }); continue; }

        const { source, lineOffset } = toScratchSource(code, info);
        const { url, mainUrl } = scratchUrls(info.kind);
        let res;
        try {
            res = parseToolResult(await withTimeout(mcpBridge.executeTool(sessionId, 'syntaxCheckCode', { code: source, url, mainUrl }), CHECK_TIMEOUT_MS));
        } catch (err) {
            res = { error: err.message };
        }
        if (res.error) {
            const missingScratch = /not exist|404|not found|does not exist/i.test(res.error);
            objects.push({
                name: label, status: 'unavailable', errors: [], warnings: [],
                reason: missingScratch
                    ? `scratch ${info.kind === 'class' ? 'class ' + SCRATCH_CLASS : 'program ' + SCRATCH_PROGRAM} not found on the system`
                    : res.error.slice(0, 200)
            });
            continue;
        }

        const msgs = res.messages.map(m => presentMessage(m, info, lineOffset))
            .filter(m => !isAboutSiblingObject(m.text, siblingNames.filter(n => n !== info.name)));
        const errors   = msgs.filter(m => m.severity === 'E' || m.severity === 'A' || m.severity === 'X').slice(0, MAX_MESSAGES_PER_OBJECT);
        const warnings = msgs.filter(m => m.severity === 'W').slice(0, 5);
        objects.push({ name: label, status: errors.length ? 'failed' : 'passed', errors, warnings });
    }

    const checked = objects.filter(o => o.status === 'passed' || o.status === 'failed');
    const failed  = objects.filter(o => o.status === 'failed');
    const status  = failed.length ? 'failed' : checked.length ? 'passed' : objects.some(o => o.status === 'unavailable') ? 'unavailable' : 'skipped';

    const feedback = failed.map(o =>
        `#### ${o.name}\n` + o.errors.map(e => `- ${e.line ? `Line ${e.line}: ` : ''}${e.text}`).join('\n')
    ).join('\n\n');

    return { status, objects, feedback, summary: summarise(objects) };
}

function summarise(objects) {
    if (!objects.length) return 'No ABAP objects found';
    return objects.map(o => {
        switch (o.status) {
            case 'passed':      return `${o.name}: compiles${o.warnings.length ? ` (${o.warnings.length} warning${o.warnings.length > 1 ? 's' : ''})` : ''}`;
            case 'failed':      return `${o.name}: ${o.errors.length} compile error${o.errors.length > 1 ? 's' : ''}`;
            case 'not_checked': return `${o.name}: not checked (${o.reason})`;
            default:            return `${o.name}: check unavailable (${o.reason})`;
        }
    }).join(' · ');
}

module.exports = { checkOnSapSystem, classifyBlock, toScratchSource, SCRATCH_CLASS, SCRATCH_PROGRAM };
