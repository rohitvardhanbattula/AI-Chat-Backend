#!/usr/bin/env node
'use strict';
/**
 * Seed the GenAI Hub Prompt Registry with the app's current system prompts.
 *
 *   node scripts/push-prompts-to-registry.js [--version 1.0.0] [--scenario ai-chat] [--dry-run]
 *
 * Creates (or adds a version to):
 *   <scenario>/abap-system        system prompt for ABAP categories       (used by the app)
 *   <scenario>/general-system     system prompt for the general category  (used by the app)
 *   genai-optimizations/abap-optimizer-base
 *                                 same ABAP prompt + user "{{?input}}" — the base prompt
 *                                 for a Prompt Optimization run (dataset field "input")
 *
 * Credentials: set AICORE_SERVICE_KEY to the AI Core service key JSON (one line), or run where
 * the GENERATIVE_AI_HUB destination resolves (e.g. `cds bind` / default-env.json).
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'script';
const { GLOBAL_SYSTEM_INSTRUCTION, GENERAL_SYSTEM_INSTRUCTION } = require('../srv/lib/utils/constants');

const arg = (name, def) => {
    const i = process.argv.indexOf(`--${name}`);
    return i > -1 ? process.argv[i + 1] : def;
};
const VERSION  = arg('version', '1.0.0');
const SCENARIO = arg('scenario', process.env.PROMPT_REGISTRY_SCENARIO || 'ai-chat');
const DRY_RUN  = process.argv.includes('--dry-run');
const RESOURCE_GROUP = process.env.AI_RESOURCE_GROUP || 'default';
const destination = process.env.AICORE_SERVICE_KEY ? undefined : { destinationName: process.env.GENAI_HUB_DESTINATION || 'GENERATIVE_AI_HUB' };

const templates = [
    { scenario: SCENARIO, name: 'abap-system', version: VERSION,
      spec: { template: [{ role: 'system', content: GLOBAL_SYSTEM_INSTRUCTION }] } },
    { scenario: SCENARIO, name: 'general-system', version: VERSION,
      spec: { template: [{ role: 'system', content: GENERAL_SYSTEM_INSTRUCTION }] } },
    { scenario: 'genai-optimizations', name: 'abap-optimizer-base', version: VERSION,
      spec: { template: [{ role: 'system', content: GLOBAL_SYSTEM_INSTRUCTION }, { role: 'user', content: '{{?input}}' }] } }
];

(async () => {
    if (DRY_RUN) {
        console.log(JSON.stringify(templates, null, 2));
        return;
    }
    const { PromptTemplatesApi } = require('@sap-ai-sdk/prompt-registry');
    for (const t of templates) {
        const res = await PromptTemplatesApi.createUpdatePromptTemplate(t, { 'AI-Resource-Group': RESOURCE_GROUP }).execute(destination);
        console.log(`✓ ${t.scenario}/${t.name}@${t.version} → id ${res?.id || '?'}`);
    }
    console.log(`\nNext: set PROMPT_REGISTRY=on (and PROMPT_REGISTRY_SCENARIO=${SCENARIO}) on the backend and restage.`);
})().catch(err => {
    console.error('Failed:', err?.cause?.response?.data ? JSON.stringify(err.cause.response.data) : err?.message);
    process.exit(1);
});
