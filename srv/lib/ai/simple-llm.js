'use strict';
/**
 * One-shot text completion for background work (conversation memory, AI row
 * jobs): Claude via GenAI Hub with retries, GPT as fallback. Never streams.
 */
const { executeHttpRequest } = require('@sap-cloud-sdk/http-client');
const { GENHUB_CLAUDE_DEPLOYMENT, GENHUB_GPT_DEPLOYMENT, GENHUB_GPT_API_VERSION } = require('../utils/constants');

const TIMEOUT_MS = 120_000;
const TRANSIENT = new Set([408, 429, 500, 502, 503, 504, 529]);
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function callClaude(system, user, maxTokens) {
    const res = await executeHttpRequest(
        { destinationName: 'GENERATIVE_AI_HUB' },
        {
            method: 'POST',
            url: `/inference/deployments/${GENHUB_CLAUDE_DEPLOYMENT}/invoke`,
            headers: { 'Content-Type': 'application/json', 'AI-Resource-Group': 'default' },
            data: { anthropic_version: 'bedrock-2023-05-31', system, max_tokens: maxTokens, temperature: 0, messages: [{ role: 'user', content: user }] },
            timeout: TIMEOUT_MS
        },
        { fetchCsrfToken: false }
    );
    return (res.data?.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
}

async function callGpt(system, user) {
    const res = await executeHttpRequest(
        { destinationName: 'GENERATIVE_AI_HUB' },
        {
            method: 'POST',
            url: `/inference/deployments/${GENHUB_GPT_DEPLOYMENT}/chat/completions?api-version=${GENHUB_GPT_API_VERSION}`,
            headers: { 'Content-Type': 'application/json', 'AI-Resource-Group': 'default' },
            data: { model: 'gpt-5.2', messages: [{ role: 'system', content: system }, { role: 'user', content: user }] },
            timeout: TIMEOUT_MS
        },
        { fetchCsrfToken: false }
    );
    return res.data?.choices?.[0]?.message?.content || '';
}

/** @returns {Promise<string>} */
async function completeText(system, user, { maxTokens = 4_000 } = {}) {
    let lastErr;
    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            const text = await callClaude(system, user, maxTokens);
            if (text) return text;
            throw new Error('Empty response');
        } catch (err) {
            lastErr = err;
            const status = err?.response?.status ?? err?.cause?.response?.status;
            if (status && !TRANSIENT.has(status)) break;
            await sleep(1_500 * (attempt + 1) + Math.floor(Math.random() * 500));
        }
    }
    try {
        return await callGpt(system, user);
    } catch (err) {
        throw lastErr || err;
    }
}

module.exports = { completeText };
