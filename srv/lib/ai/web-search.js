'use strict';
/**
 * web_search tool, backed by the Perplexity (Sonar) deployment that already
 * exists in GenAI Hub (cds.requires.perplexity) — no extra API key needed.
 * Offered to the models only when the user switched "Web search" on.
 */
const cds = require('@sap/cds');
const { executeHttpRequest } = require('@sap-cloud-sdk/http-client');

// Same deployment the app already uses for Perplexity (package.json → cds.requires.perplexity).
const perplexityPath = () => cds.env.requires?.perplexity?.credentials?.path || process.env.PERPLEXITY_DEPLOYMENT_PATH;

const MAX_RESULT_CHARS = 8_000;
const TIMEOUT_MS = 60_000;

const WEB_SEARCH_TOOL = {
    name: 'web_search',
    description: 'Search the web for current information: SAP notes and help pages, release/version details, error messages, ' +
        'documentation, news, prices. Returns a short factual answer with source links. Use specific queries; ' +
        'call several times for different sub-questions. Cite the sources in your reply as markdown links.',
    parameters: {
        type: 'object',
        properties: {
            query: { type: 'string', description: 'The search question, e.g. "SAP note BAPI_PO_CREATE1 successor S/4HANA Cloud".' }
        },
        required: ['query']
    }
};

function formatSources(res) {
    const list = [];
    if (Array.isArray(res?.search_results)) {
        for (const r of res.search_results) if (r?.url) list.push({ title: r.title || r.url, url: r.url, date: r.date });
    } else if (Array.isArray(res?.citations)) {
        for (const u of res.citations) if (typeof u === 'string') list.push({ title: u, url: u });
    }
    return list.slice(0, 10).map((s, i) => `${i + 1}. [${String(s.title).replace(/[[\]]/g, '')}](${s.url})${s.date ? ` (${s.date})` : ''}`).join('\n');
}

async function executeWebSearch(args = {}) {
    const query = String(args?.query || '').trim().slice(0, 1_000);
    if (!query) return JSON.stringify({ error: 'query is required.' });
    const started = Date.now();
    try {
        const path = perplexityPath();
        if (!path) throw new Error('Perplexity deployment is not configured (cds.requires.perplexity.credentials.path)');
        const response = await executeHttpRequest(
            { destinationName: cds.env.requires?.perplexity?.credentials?.destination || 'GENERATIVE_AI_HUB' },
            {
                method: 'POST',
                url: `${path}/chat/completions?api-version=2024-02-15-preview`,
                headers: { 'AI-Resource-Group': 'default', 'Content-Type': 'application/json' },
                timeout: TIMEOUT_MS,
                data: {
                    model: 'sonar', max_tokens: 1_500, temperature: 0.2,
                    messages: [
                        { role: 'system', content: 'You are a research assistant. Answer factually and concisely, include versions/dates when relevant, and rely on the sources you found.' },
                        { role: 'user', content: query }
                    ]
                }
            },
            { fetchCsrfToken: false }
        );
        const res = response.data;
        const answer = res?.choices?.[0]?.message?.content || '';
        const sources = formatSources(res);
        const out = `Web search: "${query}"\n\n${answer}${sources ? `\n\nSources:\n${sources}` : ''}`;
        console.log(`[WebSearch] ok | ms=${Date.now() - started} chars=${out.length}`);
        return out.length > MAX_RESULT_CHARS ? `${out.slice(0, MAX_RESULT_CHARS)}\n[truncated]` : out;
    } catch (err) {
        console.error(`[WebSearch] failed | ms=${Date.now() - started} error="${err?.message}"`);
        return JSON.stringify({ error: 'Web search is unavailable right now.', retryable: false });
    }
}

module.exports = { WEB_SEARCH_TOOL, executeWebSearch };
