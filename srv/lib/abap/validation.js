'use strict';
const { Registry, MemoryFile } = require('@abaplint/core');
const {
    ABAP_OBJECT_TYPE_PATTERNS, ABAP_PRIMITIVE_TYPES, RE_ABAP_KEYWORDS,
    RE_ABAP_VAR_PREFIX, ABAP_IGNORE_PHRASES, SAP_ALWAYS_VALID_OBJECTS, RE_DIGITS_ONLY, ABAP_TARGET
} = require('../utils/constants');

// SAP-namespace names that must appear in the released-API list to be usable in ABAP Cloud.
// Anything matching this but missing from the list is either unreleased or invented.
const RE_SAP_API_NAME = /^(CL_|IF_|CX_|I_)[A-Z0-9_]+$/;
const { getCloudificationCache } = require('./cloudification-sync');

function stripAbapComments(code) {
    return code
        .split('\n')
        .map(line => {
            const trimmed = line.trimStart();
            if (trimmed.startsWith('*')) return '';
            let inString = false;
            for (let i = 0; i < line.length; i++) {
                if      (line[i] === "'")              { inString = !inString; }
                else if (line[i] === '"' && !inString) { return line.slice(0, i); }
            }
            return line;
        })
        .join('\n');
}

function extractAbapObjects(abapCode) {
    const cleanCode = stripAbapComments(abapCode);
    const objects   = new Set();

    for (const { type, regex } of ABAP_OBJECT_TYPE_PATTERNS) {
        regex.lastIndex = 0;
        let match;
        while ((match = regex.exec(cleanCode)) !== null) {
            if (type === 'TABLES') {
                match[1].split(',').map(t => t.trim()).filter(Boolean).forEach(t => objects.add(t.toUpperCase()));
            } else {
                objects.add(match[1].toUpperCase());
            }
        }
    }

    return Array.from(objects).filter(obj => {
        const upper = obj.toUpperCase();
        return (
            !ABAP_PRIMITIVE_TYPES.has(upper) &&
            obj.length >= 3              &&
            !RE_DIGITS_ONLY.test(obj)    &&
            !RE_ABAP_VAR_PREFIX.test(obj) &&
            !RE_ABAP_KEYWORDS.test(obj)
        );
    });
}

function checkDeprecation(obj) {
    const { cloudificationCache, cacheByName, successorNames } = getCloudificationCache();
    if (cloudificationCache.length === 0) return { status: 'unknown' };

    const entry = cacheByName.get(obj);
    if (!entry) {
        if (successorNames.has(obj)) return { status: 'valid' };
        if (ABAP_TARGET === 'cloud' && RE_SAP_API_NAME.test(obj)) return { status: 'unlisted' };
        return { status: 'unknown' };
    }

    const successor = entry.successor;
    switch (entry.state) {
        case 'RELEASED':           return { status: 'valid' };
        case 'DEPRECATED':         return successor ? { status: 'deprecated', successor } : { status: 'valid' };
        case 'NOT_TO_BE_RELEASED':
        case 'NO_API':             return successor ? { status: 'deprecated', successor, successors: entry.successors } : { status: 'not_to_be_released' };
        case 'CLASSIC_API':        return ABAP_TARGET === 'cloud' ? { status: 'classic_api' } : { status: 'valid' };
        default:                   return { status: 'unknown' };
    }
}

function validateObjects(abapCode) {
    const foundObjects   = extractAbapObjects(abapCode);
    const objectsToCheck = foundObjects.filter(
        obj => !SAP_ALWAYS_VALID_OBJECTS.has(obj) && !/^[YZ]/i.test(obj)
    );

    const errors            = [];
    const deprecatedObjects = [];
    const invalidObjects    = [];

    for (const obj of objectsToCheck) {
        const dep = checkDeprecation(obj);
        if (dep.status === 'valid' || dep.status === 'unknown') continue;

        if (dep.status === 'deprecated') {
            const alts = (dep.successors || []).slice(1, 4);
            const altText = alts.length ? ` (other released successors: ${alts.join(', ')})` : '';
            errors.push({ type: 'deprecated', message: `Object '${obj}' is not released for ABAP Cloud. Use its released successor '${dep.successor}'${altText}.`, obj, successor: dep.successor });
            deprecatedObjects.push({ name: obj, successor: dep.successor });
            continue;
        }
        if (dep.status === 'not_to_be_released') {
            errors.push({ type: 'not_to_be_released', message: `Object '${obj}' is marked as 'Not To Be Released'. Find a released Tier 1 successor.`, obj, successor: null });
            invalidObjects.push({ name: obj, successor: null, reason: 'not_to_be_released' });
            continue;
        }
        if (dep.status === 'unlisted') {
            errors.push({ type: 'unlisted', message: `Object '${obj}' is not in SAP's released-API list — it is either not released for ABAP Cloud or does not exist. Use a released object instead.`, obj, successor: null });
            invalidObjects.push({ name: obj, successor: null, reason: 'unlisted' });
            continue;
        }
        if (dep.status === 'classic_api') {
            errors.push({ type: 'classic_api', message: `Object '${obj}' is a Classic API (Tier 2 only). Wrap it or find a released Tier 1 successor.`, obj, successor: null });
            invalidObjects.push({ name: obj, successor: null, reason: 'classic_api' });
            continue;
        }
    }
    return { errors, deprecatedObjects, invalidObjects };
}

// abaplint rules that mean the code would not compile (statement or block structure broken).
const PARSER_ISSUE_KEYS = new Set(['parser_error', 'structure', 'begin_end_names']);

function abaplintFileName(code) {
    const cls = code.match(/^\s*CLASS\s+([\w/]+)\s+DEFINITION\b[^.]*\bPUBLIC\b/im);
    if (cls) return `${cls[1].toLowerCase().replace(/\//g, '#')}.clas.abap`;
    const intf = code.match(/^\s*INTERFACE\s+([\w/]+)\s+PUBLIC\b/im);
    if (intf) return `${intf[1].toLowerCase().replace(/\//g, '#')}.intf.abap`;
    return 'z_generated_code.prog.abap';
}

/** Returns true for CDS / BDEF / service definitions, which abaplint's ABAP parser can't read. */
function isNonAbapSource(code) {
    return /^\s*(@|define\s+(root\s+)?(view|table|abstract|custom|service|behavior)|managed|unmanaged|projection|extend\s+view)/im.test(code.trim().split('\n').find(l => l.trim()) || '');
}

/**
 * Offline syntax check with abaplint. Without the system's dictionary abaplint can't
 * resolve objects, so only real parser errors count; "not found" style checks are noise.
 */
async function validateAbapSyntax(abapCode, { parserOnly = false } = {}) {
    if (isNonAbapSource(abapCode)) return [];
    const registry = new Registry();
    registry.addFile(new MemoryFile(abaplintFileName(abapCode), abapCode));
    await registry.parseAsync();

    return registry.findIssues()
        .filter(issue => {
            if (parserOnly) return PARSER_ISSUE_KEYS.has(issue.getKey());
            const severity = issue.getSeverity();
            const isHigh   = severity === 1 || severity === 2 || severity === 'Error';
            if (!isHigh) return false;
            const msg = issue.getMessage().toLowerCase();
            return !ABAP_IGNORE_PHRASES.some(phrase => msg.includes(phrase));
        })
        .map(issue => `Line ${issue.getStart().getRow()}: ${issue.getMessage()}`);
}

// Safely defined using RegExp constructor to prevent markdown/template literal issues
const RE_ABAP_BLOCK = new RegExp('```abap\\s*([\\s\\S]*?)```', 'gi');

const RE_ABAP_KEYWORDS_QUICK = /DATA:|SELECT |CLASS /;

/** ABAP code blocks of a model answer (fenced ```abap, or the whole text if it is bare ABAP). */
function extractAbapBlocks(text) {
    RE_ABAP_BLOCK.lastIndex = 0;
    const blocks = [];
    let m;
    while ((m = RE_ABAP_BLOCK.exec(text)) !== null) blocks.push(m[1]);
    if (blocks.length === 0 && RE_ABAP_KEYWORDS_QUICK.test(text)) blocks.push(text);
    return blocks;
}

function buildFeedbackMessage({ repoErrors, syntaxErrors = [] }) {
    const sections    = [];
    const deprecated  = repoErrors.filter(e => e.type === 'deprecated');
    const classicApi  = repoErrors.filter(e => e.type === 'classic_api');
    const notReleased = repoErrors.filter(e => e.type === 'not_to_be_released');

    if (deprecated.length)  sections.push('### Objects Not Released for ABAP Cloud (Replace with Released Successor)\n'                    + deprecated.map(e  => `- ${e.message}`).join('\n'));
    if (classicApi.length)  sections.push('### Classic API Objects (Tier 2 Only — Not Allowed in ABAP Cloud)\n'       + classicApi.map(e  => `- ${e.message}`).join('\n'));
    if (notReleased.length) sections.push('### Not To Be Released Objects (Blocked — Must Find Tier 1 Alternative)\n' + notReleased.map(e => `- ${e.message}`).join('\n'));
    const unlisted = repoErrors.filter(e => e.type === 'unlisted');
    if (unlisted.length)    sections.push('### Unreleased or Non-Existent SAP Objects\n' + unlisted.map(e => `- ${e.message}`).join('\n'));
    if (syntaxErrors.length) sections.push('### Syntax Errors\n' + syntaxErrors.map(e => `- ${e}`).join('\n'));

    return sections.join('\n\n');
}

/**
 * Offline checks of a model answer: released-API state of every referenced object
 * (SAP's official list) + abaplint parser errors. Async because abaplint is.
 */
async function performValidation(text) {
    const codeBlocks = extractAbapBlocks(text);
    const repoErrors = [];
    const invalidObjects = [];
    const syntaxErrors = [];
    const seen = new Set();

    for (const code of codeBlocks) {
        const objectResult = validateObjects(code);
        for (const e of objectResult.errors) {
            if (seen.has(e.obj)) continue;
            seen.add(e.obj);
            repoErrors.push(e);
        }
        invalidObjects.push(...objectResult.invalidObjects, ...objectResult.deprecatedObjects);
        try {
            syntaxErrors.push(...(await validateAbapSyntax(code, { parserOnly: true })).slice(0, 15));
        } catch (err) {
            console.warn('[validation] abaplint failed:', err?.message);
        }
    }
    const uniqueInvalid = [...new Map(invalidObjects.map(o => [o.name, o])).values()];

    return {
        hasAbap:          codeBlocks.length > 0,
        codeBlocks,
        isInvalid:        repoErrors.length > 0 || syntaxErrors.length > 0,
        invalidObjects:   uniqueInvalid,
        repoErrors,
        syntaxErrors,
        internalFeedback: buildFeedbackMessage({ repoErrors, syntaxErrors })
    };
}

module.exports = { validateObjects, validateAbapSyntax, performValidation, extractAbapBlocks, checkDeprecation, isNonAbapSource };
