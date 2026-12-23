'use strict';
/**
 * System prompts from the GenAI Hub Prompt Registry, with a safe fallback.
 *
 *   PROMPT_REGISTRY=on                       turn it on (default off → built-in prompts)
 *   PROMPT_REGISTRY_SCENARIO=ai-chat         scenario holding the templates
 *   PROMPT_REGISTRY_VERSION=1.0.0            pin a version (default: newest / version head)
 *   PROMPT_REGISTRY_REFRESH_MS=300000        refresh interval
 *
 * Template names (first match wins, so a model can have its own optimized prompt):
 *   abap-system-<modelId>     e.g. abap-system-claude   ← where Prompt Optimizer results go
 *   abap-system
 *   general-system-<modelId>
 *   general-system
 *
 * The system message of the template is used. Lookups never block a request: the
 * registry is read in the background and the last good copy is kept in memory.
 * Env overrides ABAP_SYSTEM_PROMPT / GENERAL_SYSTEM_PROMPT still win (see constants.js).
 */
const { GLOBAL_SYSTEM_INSTRUCTION, GENERAL_SYSTEM_INSTRUCTION } = require('../utils/constants');

const ENABLED    = String(process.env.PROMPT_REGISTRY || '').toLowerCase() === 'on';
let enabled = ENABLED;   // mutable only for tests
const SCENARIO   = process.env.PROMPT_REGISTRY_SCENARIO || 'ai-chat';
const PINNED     = process.env.PROMPT_REGISTRY_VERSION || '';
const REFRESH_MS = Number(process.env.PROMPT_REGISTRY_REFRESH_MS) || 5 * 60 * 1000;
const DESTINATION = { destinationName: process.env.GENAI_HUB_DESTINATION || 'GENERATIVE_AI_HUB' };
const RESOURCE_GROUP = process.env.AI_RESOURCE_GROUP || 'default';

const ENV_OVERRIDE = { abap: !!process.env.ABAP_SYSTEM_PROMPT, general: !!process.env.GENERAL_SYSTEM_PROMPT };
const BUILT_IN = { abap: GLOBAL_SYSTEM_INSTRUCTION, general: GENERAL_SYSTEM_INSTRUCTION };

let templates = new Map();          // name → { text, version }
let loadedAt = 0;
let loading = null;
let timer = null;

/** Compare semantic-ish versions ("1.10.0" > "1.9.2"); non-numeric parts compare as text. */
function compareVersions(a, b) {
    const pa = String(a || '').split(/[.-]/), pb = String(b || '').split(/[.-]/);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const x = pa[i] ?? '', y = pb[i] ?? '';
        const nx = Number(x), ny = Number(y);
        const d = Number.isFinite(nx) && Number.isFinite(ny) && x !== '' && y !== '' ? nx - ny : x.localeCompare(y);
        if (d) return d;
    }
    return 0;
}

/** System message text of a registry template spec. */
function systemTextOf(spec) {
    const msgs = Array.isArray(spec?.template) ? spec.template : [];
    const sys = msgs.find(m => m.role === 'system');
    if (!sys) return null;
    const c = sys.content;
    const text = typeof c === 'string' ? c : Array.isArray(c) ? c.filter(p => p.type === 'text').map(p => p.text).join('\n') : '';
    return text.trim() || null;
}

/** Pick one version per name: the pinned one, else the version head, else the highest. */
function indexTemplates(resources) {
    const out = new Map();
    for (const r of resources || []) {
        if (!r?.name) continue;
        const text = systemTextOf(r.spec);
        if (!text) continue;
        if (PINNED && r.version !== PINNED) continue;
        const prev = out.get(r.name);
        const better = !prev
            || (r.isVersionHead && !prev.head)
            || (!!r.isVersionHead === !!prev.head && compareVersions(r.version, prev.version) > 0);
        if (better) out.set(r.name, { text, version: r.version, head: !!r.isVersionHead });
    }
    return out;
}

async function refresh() {
    if (!ENABLED) return;
    if (loading) return loading;
    loading = (async () => {
        try {
            const { PromptTemplatesApi } = require('@sap-ai-sdk/prompt-registry');
            const res = await PromptTemplatesApi
                .listPromptTemplates({ scenario: SCENARIO, retrieve: 'both', includeSpec: true }, { 'AI-Resource-Group': RESOURCE_GROUP })
                .execute(DESTINATION);
            const next = indexTemplates(res?.resources);
            templates = next;
            loadedAt = Date.now();
            console.log(`[PromptRegistry] loaded ${next.size} template(s) from scenario "${SCENARIO}": ` +
                [...next.entries()].map(([n, t]) => `${n}@${t.version}`).join(', '));
        } catch (err) {
            console.warn(`[PromptRegistry] refresh failed, keeping ${templates.size ? 'previous templates' : 'built-in prompts'}: ${err?.message}`);
        } finally {
            loading = null;
        }
    })();
    return loading;
}

function start() {
    if (!ENABLED || timer) return;
    refresh();
    timer = setInterval(refresh, REFRESH_MS);
    if (typeof timer.unref === 'function') timer.unref();
}

/**
 * System prompt for a category + model. Never throws, never waits.
 * @param {string} category  'general' | 'abap-simple' | 'abap-complex'
 * @param {string} [modelId] 'claude' | 'gpt4o' | 'gemini' | 'perplexity'
 */
function getSystemInstruction(category, modelId) {
    const kind = String(category || '').toLowerCase() === 'general' ? 'general' : 'abap';
    const model = String(modelId || '').toLowerCase();
    // 1. A draft being tried from the admin portal (test-set run only)
    const drafts = require('../usage/usage').getUsageMeta()?.promptDrafts;
    if (drafts) { const d = (model && drafts[`${kind}@${model}`]) || drafts[kind]; if (d) return d; }
    // 2. Published in the admin portal
    const cfg = require('../admin/config');
    const live = (model && cfg.livePrompt(`${kind}@${model}`)) || cfg.livePrompt(kind);
    if (live) return live;
    if (enabled && !ENV_OVERRIDE[kind]) {
        const base = `${kind}-system`;
        const hit = (modelId && templates.get(`${base}-${String(modelId).toLowerCase()}`)) || templates.get(base);
        if (hit) return hit.text;
    }
    return BUILT_IN[kind];
}

/** For /health and logs. */
function status() {
    return {
        enabled: ENABLED, scenario: SCENARIO, pinnedVersion: PINNED || null,
        loadedAt: loadedAt ? new Date(loadedAt).toISOString() : null,
        templates: Object.fromEntries([...templates.entries()].map(([n, t]) => [n, t.version]))
    };
}

/** Test hook. */
function _setTemplatesForTests(resources) { enabled = true; templates = indexTemplates(resources); loadedAt = Date.now(); }

if (process.env.NODE_ENV !== 'test') start();

module.exports = { getSystemInstruction, refresh, status, indexTemplates, systemTextOf, compareVersions, _setTemplatesForTests, ENABLED };
