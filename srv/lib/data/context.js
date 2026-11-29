'use strict';
/**
 * Per-request context, carried through the async call chain
 * (ai-service → GenerationHandler → llm-provider → agenticToolLoop) with
 * AsyncLocalStorage so none of the provider signatures have to change.
 *
 * Holds:
 *   datasetIds  spreadsheets referenced by [[dataset:<id>]] markers  → dataset_* tools
 *   images      screenshots referenced by [[image:<id>]] markers      → vision input
 *   webSearch   the user switched web search on for this message      → web_search tool
 *   keptPii     PII values the user allowed the AI to see
 */
const { AsyncLocalStorage } = require('async_hooks');
const { findDatasetIds } = require('./profile');
const { extractPII } = require('../files/pii');
const imageStore = require('../files/images');

const als = new AsyncLocalStorage();

/**
 * @param {{ userId: string, specText?: string, imageText?: string, webSearch?: boolean }} opts
 *   specText   attachment text of this request, or the session's stored spec
 *   imageText  where to look for image markers (defaults to specText)
 */
async function runWithRequestContext({ userId, specText, imageText, webSearch = false }, fn) {
    const datasetIds = userId ? findDatasetIds(specText) : [];
    const imageIds = userId ? imageStore.findImageIds(imageText === undefined ? specText : imageText) : [];
    if (!datasetIds.length && !imageIds.length && !webSearch) return fn();

    const images = imageIds.length ? await imageStore.loadImages(imageIds, userId) : [];
    // The frontend replaces every PII value the user did NOT tick "keep" with
    // [REDACTED_…]; whatever is still present is exactly what the user allowed.
    const keptPii = new Set(extractPII(specText || '', { tabular: true }).map(p => p.value));
    const store = {
        userId, datasetIds, images, webSearch: !!webSearch, keptPii,
        datasetId: datasetIds[datasetIds.length - 1] || null    // default dataset = the last attached
    };
    return als.run(store, fn);
}

/** Back-compat name used by older callers/tests. */
const runWithDatasetContext = (opts, fn) => runWithRequestContext(opts, fn);

const getRequestContext = () => als.getStore() || null;
const getDatasetContext = () => {
    const ctx = als.getStore();
    return ctx && ctx.datasetIds.length ? ctx : null;
};

module.exports = { runWithRequestContext, runWithDatasetContext, getRequestContext, getDatasetContext };
