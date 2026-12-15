'use strict';
/**
 * released_api_lookup — grounding tool backed by SAP's official released-API list.
 * Lets every model look up the release state / successor of an object, or find
 * released objects by keyword, instead of guessing names from memory.
 * Works without an SAP connection.
 */
const { getCloudificationCache } = require('./cloudification-sync');
const { SAP_RELEASE_VERSION } = require('../utils/constants');

const RELEASED_API_TOOL = {
    name: 'released_api_lookup',
    description:
        `Look up SAP's official released-API list (${SAP_RELEASE_VERSION}). ` +
        'Use it BEFORE writing ABAP that uses SAP objects: (a) pass "objects" to get the release state of ' +
        'tables, CDS views, classes, interfaces, BAPIs/function modules and the released successor of classic ones ' +
        '(e.g. MARA → I_PRODUCT); (b) pass "search" with a keyword (e.g. "SALESORDER", "PRODUCT", "JOURNALENTRY") ' +
        'to find released CDS views/classes by name. Only names in this list are allowed in ABAP Cloud.',
    parameters: {
        type: 'object',
        properties: {
            objects: { type: 'array', items: { type: 'string' }, description: 'Object names to check, e.g. ["MARA","BAPI_PO_CREATE1","CL_ABAP_TSTMP"]' },
            search:  { type: 'string', description: 'Keyword to search in released object names, e.g. "SALESORDER"' },
            type:    { type: 'string', description: 'Optional object type filter for search: DDLS (CDS view), CLAS, INTF, TABL, FUNC, BDEF' }
        }
    }
};

const MAX_SEARCH_RESULTS = 30;

function describe(entry) {
    if (!entry) return null;
    return {
        object: entry.object,
        type: entry.type,
        state: entry.state,
        ...(entry.successors?.length ? { releasedSuccessors: entry.successors } : {})
    };
}

function executeReleasedApiLookup(args = {}) {
    const { cacheByName, cloudificationCache } = getCloudificationCache();
    if (!cloudificationCache.length) {
        return JSON.stringify({ error: 'Released-API list is not loaded yet. Try again in a minute.', retryable: true });
    }
    const out = { release: SAP_RELEASE_VERSION };

    const names = Array.isArray(args.objects) ? args.objects.slice(0, 50) : [];
    if (names.length) {
        out.objects = names.map(n => {
            const key = String(n || '').trim().toUpperCase();
            return describe(cacheByName.get(key)) || {
                object: key,
                state: /^[YZ]/.test(key) ? 'CUSTOMER_OBJECT' : 'NOT_IN_LIST',
                note: /^[YZ]/.test(key) ? 'Customer namespace — check it exists on the system.' : 'Not released (or does not exist). Do not use in ABAP Cloud.'
            };
        });
    }

    const q = String(args.search || '').trim().toUpperCase();
    if (q) {
        const terms = q.split(/[\s,]+/).filter(Boolean);
        const type = String(args.type || '').trim().toUpperCase();
        const hits = [];
        for (const e of cloudificationCache) {
            if (e.state !== 'RELEASED') continue;
            if (type && String(e.type || '').toUpperCase() !== type) continue;
            if (terms.every(t => e.object.includes(t))) hits.push(e);
        }
        // Shorter names first: I_SALESORDER before I_SALESORDERITEMPRICINGELEMENT…
        hits.sort((a, b) => a.object.length - b.object.length || a.object.localeCompare(b.object));
        out.search = { query: q, total: hits.length, results: hits.slice(0, MAX_SEARCH_RESULTS).map(e => ({ object: e.object, type: e.type })) };
    }

    if (!names.length && !q) return JSON.stringify({ error: 'Pass "objects" or "search".' });
    return JSON.stringify(out);
}

module.exports = { RELEASED_API_TOOL, executeReleasedApiLookup };
