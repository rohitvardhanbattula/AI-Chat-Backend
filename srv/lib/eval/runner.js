'use strict';
/**
 * Fixed ABAP test set → each model → verification outcome. One EvalRuns row per model.
 *
 *   EVAL_MODELS=claude,gpt4o     models to run (default: claude,gpt4o)
 *   EVAL_DAILY_AT=02:30          run once a day at this UTC time (default: off)
 *
 * Runs without an SAP connection, so "clean" means: released APIs only and no parser
 * errors. Runs on one instance; a second request while running is refused.
 */
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { runWithUsage } = require('../usage/usage');

const TESTSET_PATH = path.join(__dirname, 'abap-testset.json');
const MODELS = String(process.env.EVAL_MODELS || 'claude,gpt4o').split(',').map(s => s.trim()).filter(Boolean);

let current = null;   // { runId, startedAt, done, total, model }

const builtInTestset = () => JSON.parse(fs.readFileSync(TESTSET_PATH, 'utf8'));
/** The test set edited in the admin portal, else the built-in one. */
const loadTestset = () => {
    const saved = require('../admin/config').get('eval.testset');
    return Array.isArray(saved) && saved.length ? saved : builtInTestset();
};
const status = () => current;

/** Run one prompt; resolves to { id, outcome, attempts, latencyMs, error? }. */
async function runOne(generate, modelId, item, promptDrafts) {
    const result = { id: item.id, outcome: 'error', attempts: 0, latencyMs: 0 };
    const started = Date.now();
    try {
        await runWithUsage({ userId: 'eval', route: 'eval', promptDrafts, onResult: u => { result.outcome = u.outcome; result.attempts = u.attempts; } },
            () => generate(null, modelId, item.prompt, [], item.category, null));
    } catch (err) {
        result.outcome = 'error';
        result.error = String(err?.message || err).slice(0, 200);
    }
    result.latencyMs = Date.now() - started;
    return result;
}

function summarise(results) {
    const count = o => results.filter(r => r.outcome === o).length;
    const ok = results.filter(r => r.outcome !== 'error');
    return {
        total: results.length,
        clean: count('clean') + count('no-abap'),
        fixed: count('fixed'),
        issues: count('issues'),
        errors: count('error'),
        avgLatency: ok.length ? Math.round(ok.reduce((n, r) => n + r.latencyMs, 0) / ok.length) : 0,
    };
}

/**
 * Start a run in the background. Returns the runId, or null if one is already running.
 * @param {Function} generate  generateWithValidation (injected for tests)
 */
function startRun(generate, { models = MODELS, testset = loadTestset(), save = true, promptDrafts = null, label = null } = {}) {
    if (current && !current.finishedAt) return null;
    const runId = crypto.randomUUID();
    current = { runId, label, startedAt: new Date().toISOString(), done: 0, total: models.length * testset.length, model: null, finishedAt: null };
    const promise = (async () => {
        const summaries = [];
        for (const modelId of models) {
            current.model = modelId;
            const results = [];
            for (const item of testset) {
                results.push(await runOne(generate, modelId, item, promptDrafts));
                current.done++;
            }
            const sum = summarise(results);
            summaries.push({ modelId, ...sum, results });
            console.log(`[eval] ${runId} ${modelId}: ${JSON.stringify(sum)}`);
            if (save) {
                // CAP queries are thenables without .catch(), so wrap in a real promise.
                await Promise.resolve(INSERT.into('sap.aigateway.EvalRuns').entries({
                    ID: crypto.randomUUID(), runId, modelId: label ? `${modelId} (${label})`.slice(0, 50) : modelId,
                    ...sum, details: JSON.stringify(results),
                })).catch(err => console.error('[eval] save failed:', err?.message));
            }
        }
        current.finishedAt = new Date().toISOString();
        current.model = null;
        return summaries;
    })();
    promise.catch(err => { console.error('[eval] run failed:', err?.message); if (current) current.finishedAt = new Date().toISOString(); });
    return { runId, promise };
}

/** Optional daily schedule (EVAL_DAILY_AT=HH:MM, UTC). */
function scheduleDaily(generate) {
    const at = String(process.env.EVAL_DAILY_AT || '').trim();
    const m = /^(\d{1,2}):(\d{2})$/.exec(at);
    if (!m) return null;
    const [hh, mm] = [Number(m[1]), Number(m[2])];
    let lastDay = null;
    const timer = setInterval(() => {
        const now = new Date();
        const day = now.toISOString().slice(0, 10);
        if (now.getUTCHours() === hh && now.getUTCMinutes() === mm && lastDay !== day) {
            lastDay = day;
            const started = startRun(generate);
            console.log(`[eval] scheduled run ${started ? started.runId : 'skipped (already running)'}`);
        }
    }, 30_000);
    timer.unref?.();
    console.log(`[eval] daily test-set run scheduled at ${at} UTC for ${MODELS.join(', ')}`);
    return timer;
}

module.exports = { startRun, status, scheduleDaily, summarise, loadTestset, builtInTestset, MODELS };
