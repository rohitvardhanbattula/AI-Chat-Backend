'use strict';
/**
 * Released-API data from SAP's official repo (github.com/SAP/abap-atc-cr-cv-s4hc).
 *
 *   objectReleaseInfo_<release>.json   Tier 1: released / deprecated / notToBeReleased(+Stable)
 *   objectClassifications_SAP.json     Classic APIs (Tier 2)
 *
 * Release is configurable: SAP_RELEASE_VERSION=PCELatest | BTPLatest | PCE2025_2 | …
 */
const { GITHUB_BASE, SAP_RELEASE_VERSION } = require('../utils/constants');

let cloudificationCache = [];
let syncInProgress      = false;
let syncCompletedAt     = null;
const SYNC_TTL_MS       = 6 * 60 * 60 * 1000;   // the files change a few times a year

let cacheByName    = new Map();
let successorNames = new Set();

async function fetchJSON(url, timeoutMs = 30_000) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
        const response = await fetch(url, { signal: ac.signal });
        if (!response.ok) throw new Error(`Failed to fetch ${url}: ${response.status}`);
        return await response.json();
    } finally {
        clearTimeout(timer);
    }
}

/** Map SAP's state strings to ours. Unknown states are never treated as released. */
function normaliseState(raw) {
    const s = String(raw || '').toLowerCase().replace(/[\s_-]/g, '');
    if (s === 'released')                 return 'RELEASED';
    if (s === 'deprecated')               return 'DEPRECATED';
    if (s.startsWith('nottobereleased'))  return 'NOT_TO_BE_RELEASED';   // notToBeReleased + notToBeReleasedStable
    if (s === 'classicapi')               return 'CLASSIC_API';
    if (s === 'noapi')                    return 'NO_API';
    return 'UNKNOWN';
}

function successorsOf(item) {
    return (item.successors || [])
        .map(s => (s.objectKey || s.tadirObjName || '').toUpperCase())
        .filter(Boolean);
}

function parseEntries(items, tier, defaultState) {
    const out = [];
    for (const item of items || []) {
        const name = (item.objectKey || item.tadirObjName || '').toUpperCase();
        if (!name) continue;
        const state = item.state ? normaliseState(item.state) : defaultState;
        const successors = successorsOf(item);
        out.push({
            object: name,
            successor: successors[0] || null,
            successors,
            type: item.objectType || item.tadirObject,
            state,
            tier
        });
    }
    return out;
}

async function syncCloudificationData() {
    if (syncInProgress) return;
    syncInProgress = true;
    try {
        console.log(`syncCloudificationData: fetching release info for ${SAP_RELEASE_VERSION}…`);
        const [tier1, classic] = await Promise.allSettled([
            fetchJSON(`${GITHUB_BASE}/objectReleaseInfo_${SAP_RELEASE_VERSION}.json`),
            fetchJSON(`${GITHUB_BASE}/objectClassifications_SAP.json`)
        ]);

        const entries = [];
        if (tier1.status === 'fulfilled') {
            entries.push(...parseEntries(tier1.value?.objectReleaseInfo || tier1.value, 1, 'UNKNOWN'));
        } else {
            console.error('syncCloudificationData: release info failed:', tier1.reason?.message);
        }

        if (classic.status === 'fulfilled') {
            const tier1Names = new Set(entries.map(e => e.object));
            const items = classic.value?.objectClassifications || classic.value?.objectReleaseInfo || classic.value;
            for (const e of parseEntries(items, 2, 'CLASSIC_API')) {
                if (!tier1Names.has(e.object)) entries.push(e);
            }
        } else {
            console.error('syncCloudificationData: classic API list failed:', classic.reason?.message);
        }

        // Keep the previous data if both downloads failed.
        if (entries.length > 0) {
            cloudificationCache = entries;
            rebuildCacheLookups();
            syncCompletedAt = Date.now();
        }
        const byState = entries.reduce((a, e) => (a[e.state] = (a[e.state] || 0) + 1, a), {});
        console.log(`syncCloudificationData: loaded ${entries.length} entries ${JSON.stringify(byState)}`);
    } finally {
        syncInProgress = false;
    }
}

function rebuildCacheLookups() {
    cacheByName = new Map(cloudificationCache.map(e => [e.object, e]));
    successorNames = new Set(cloudificationCache.flatMap(e => e.successors || []));
}

function getCloudificationCache() {
    if (syncCompletedAt && (Date.now() - syncCompletedAt > SYNC_TTL_MS)) {
        syncCloudificationData().catch(err =>
            console.error('syncCloudificationData background refresh failed:', err?.message)
        );
    }
    return { cloudificationCache, cacheByName, successorNames };
}

/** Test hook: load entries without the network. */
function _setCacheForTests(entries) {
    cloudificationCache = entries;
    rebuildCacheLookups();
    syncCompletedAt = Date.now();
}

if (process.env.NODE_ENV !== 'test') {
    syncCloudificationData().catch(err => console.error('Initial cloudification load failed:', err?.message));
}

module.exports = { syncCloudificationData, getCloudificationCache, normaliseState, _setCacheForTests };
