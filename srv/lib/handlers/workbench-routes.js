'use strict';
/**
 * Workbench endpoints (all require login; the tables are not exposed through OData):
 *
 *   POST   /odata/arena/vote          which answer the user kept on the comparison screen
 *   GET    /odata/arena/leaderboard   wins per model and category (all users)
 *   GET    /odata/snippets            ?scope=mine|team&q=
 *   POST   /odata/snippets            save a snippet { title, objectName, objectType, source, note, shared }
 *   DELETE /odata/snippets/:id        own snippets only
 *   POST   /odata/plan                spec-to-code: propose the development objects for a spec
 */
const crypto = require('crypto');
const { isUuid } = require('../utils/validation');

const MODELS = new Set(['claude', 'gpt4o', 'gemini', 'perplexity']);
const CATEGORIES = new Set(['general', 'abap-simple', 'abap-complex']);
const OBJECT_TYPES = new Set(['CLAS', 'INTF', 'PROG', 'DDLS', 'BDEF', 'SRVD', 'SRVB', 'DCLS', 'SNIPPET', 'FUGR', 'TABL', 'DTEL']);
const MAX_SNIPPET_CHARS = 100_000;
const MAX_SPEC_CHARS = 60_000;

const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** Wins / losses per model per category. */
function leaderboard(rows) {
    const byCat = {};
    for (const r of rows) {
        for (const cat of [r.category || 'general', 'all']) {
            const c = byCat[cat] || (byCat[cat] = {});
            const w = c[r.winnerModel] || (c[r.winnerModel] = { model: r.winnerModel, wins: 0, losses: 0 });
            const l = c[r.loserModel] || (c[r.loserModel] = { model: r.loserModel, wins: 0, losses: 0 });
            w.wins++; l.losses++;
        }
    }
    const out = {};
    for (const [cat, models] of Object.entries(byCat)) {
        out[cat] = Object.values(models)
            .map(m => ({ ...m, games: m.wins + m.losses, winRate: m.wins + m.losses ? m.wins / (m.wins + m.losses) : 0 }))
            .sort((a, b) => b.winRate - a.winRate || b.games - a.games);
    }
    return out;
}

/** Pull the JSON array out of a model answer (it may wrap it in ```json fences or prose). */
function parsePlan(text) {
    const m = String(text || '').match(/\[[\s\S]*\]/);
    if (!m) return [];
    let arr;
    try { arr = JSON.parse(m[0]); } catch { return []; }
    if (!Array.isArray(arr)) return [];
    return arr.slice(0, 25).map(o => ({
        name: str(o?.name, 40).toUpperCase().replace(/[^A-Z0-9_/]/g, ''),
        type: OBJECT_TYPES.has(String(o?.type || '').toUpperCase()) ? String(o.type).toUpperCase() : 'CLAS',
        purpose: str(o?.purpose, 300),
    })).filter(o => o.name);
}

const PLAN_SYSTEM = [
    'You are an SAP ABAP architect. Given a functional specification, list the development objects needed to implement it',
    'in ABAP Cloud (RAP where it fits): CDS view entities (DDLS), behaviour definitions (BDEF), classes (CLAS), interfaces (INTF),',
    'service definitions (SRVD), service bindings (SRVB), access controls (DCLS), tables (TABL), data elements (DTEL).',
    'Use the customer namespace Z, names of at most 30 characters, and SAP naming conventions (ZI_ for interface views, ZC_ for projections,',
    'ZBP_ for behaviour pools, ZCL_ for classes). Prefer released SAP APIs over new tables where they cover the need.',
    'Answer with ONLY a JSON array, no prose: [{"name":"ZI_TRAVEL","type":"DDLS","purpose":"Root view entity for travels"}, ...].',
].join(' ');

function register(app, { requireAuth, limiter, completeText }) {
    // ── Arena ──────────────────────────────────────────────────────────────
    app.post('/odata/arena/vote', requireAuth, async (req, res) => {
        const { category, winner, loser, blind, promptChars } = req.body || {};
        if (!MODELS.has(winner) || !MODELS.has(loser) || winner === loser) return res.status(400).json({ error: 'winner and loser must be two different models.' });
        try {
            await INSERT.into('sap.aigateway.Preferences').entries({
                ID: crypto.randomUUID(), userId: String(req.user.userId),
                category: CATEGORIES.has(category) ? category : 'general',
                winnerModel: winner, loserModel: loser, blind: !!blind,
                promptChars: Number.isFinite(Number(promptChars)) ? Math.min(1e7, Math.max(0, Math.round(Number(promptChars)))) : null,
            });
            res.json({ ok: true });
        } catch (err) {
            console.error('[arena] vote failed:', err?.message);
            res.status(500).json({ error: 'Could not record the choice.' });
        }
    });

    app.get('/odata/arena/leaderboard', requireAuth, async (_req, res) => {
        try {
            const rows = await SELECT.from('sap.aigateway.Preferences').columns('category', 'winnerModel', 'loserModel');
            res.json({ total: rows.length, categories: leaderboard(rows) });
        } catch (err) {
            console.error('[arena] leaderboard failed:', err?.message);
            res.status(500).json({ error: 'Could not load the leaderboard.' });
        }
    });

    // ── Snippets ───────────────────────────────────────────────────────────
    app.get('/odata/snippets', requireAuth, async (req, res) => {
        const scope = req.query.scope === 'team' ? 'team' : 'mine';
        const q = str(req.query.q, 80).toLowerCase();
        try {
            const where = scope === 'team' ? { shared: true } : { userId: String(req.user.userId) };
            let rows = await SELECT.from('sap.aigateway.Snippets')
                .columns('ID', 'userId', 'ownerName', 'title', 'objectName', 'objectType', 'source', 'note', 'shared', 'createdAt')
                .where(where).orderBy('createdAt desc').limit(200);
            if (q) rows = rows.filter(r => [r.title, r.objectName, r.note, r.ownerName].some(v => String(v || '').toLowerCase().includes(q)));
            res.json({ value: rows.map(r => ({ ...r, mine: r.userId === String(req.user.userId), userId: undefined })) });
        } catch (err) {
            console.error('[snippets] list failed:', err?.message);
            res.status(500).json({ error: 'Could not load snippets.' });
        }
    });

    app.post('/odata/snippets', requireAuth, async (req, res) => {
        const b = req.body || {};
        const source = typeof b.source === 'string' ? b.source : '';
        const title = str(b.title, 200);
        if (!title || !source.trim()) return res.status(400).json({ error: 'A title and the source are required.' });
        if (source.length > MAX_SNIPPET_CHARS) return res.status(413).json({ error: 'The snippet is too long (100,000 characters at most).' });
        const type = String(b.objectType || '').toUpperCase();
        const row = {
            ID: crypto.randomUUID(), userId: String(req.user.userId), ownerName: str(req.user.username, 255) || null,
            title, objectName: str(b.objectName, 60).toUpperCase() || null, objectType: OBJECT_TYPES.has(type) ? type : 'SNIPPET',
            source, note: str(b.note, 1000) || null, shared: !!b.shared,
        };
        try {
            await INSERT.into('sap.aigateway.Snippets').entries(row);
            res.status(201).json({ ...row, userId: undefined, mine: true });
        } catch (err) {
            console.error('[snippets] save failed:', err?.message);
            res.status(500).json({ error: 'Could not save the snippet.' });
        }
    });

    app.delete('/odata/snippets/:id', requireAuth, async (req, res) => {
        if (!isUuid(req.params.id)) return res.status(404).json({ error: 'Snippet not found.' });
        try {
            const n = await DELETE.from('sap.aigateway.Snippets').where({ ID: req.params.id, userId: String(req.user.userId) });
            if (!n) return res.status(404).json({ error: 'Snippet not found.' });
            res.status(204).end();
        } catch (err) {
            console.error('[snippets] delete failed:', err?.message);
            res.status(500).json({ error: 'Could not delete the snippet.' });
        }
    });

    // ── Spec to code: object plan ──────────────────────────────────────────
    app.post('/odata/plan', requireAuth, limiter, async (req, res) => {
        const spec = str(req.body?.spec, MAX_SPEC_CHARS);
        if (spec.length < 20) return res.status(400).json({ error: 'Paste or attach a specification first (at least a few sentences).' });
        try {
            const text = await completeText(require('../admin/config').livePrompt('planner') || PLAN_SYSTEM, `Functional specification:\n\n${spec}`, { maxTokens: 2_000 });
            const objects = parsePlan(text);
            if (!objects.length) return res.status(502).json({ error: 'The model did not return a usable object list. Try again.' });
            res.json({ objects });
        } catch (err) {
            console.error('[plan] failed:', err?.message);
            res.status(502).json({ error: 'Could not propose objects right now. Try again.' });
        }
    });
}

module.exports = { PLAN_SYSTEM, register, leaderboard, parsePlan };
