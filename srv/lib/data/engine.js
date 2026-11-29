'use strict';
/**
 * Exact computations over a Table — the model never has to "read" 1 lakh rows.
 * All user input arrives as expressions (see expression.js) and is compiled
 * against the table before any row is touched, so errors come back immediately
 * with a message the model can act on.
 */
const { AppError } = require('../utils/errors');
const { compile, compare, toNumber, toText, truthy } = require('./expression');
const { Column, Table } = require('./table');

// ── Filtering & sorting ──────────────────────────────────────────────────────
/** Row indices matching `where` (all rows when empty). */
function filterRows(table, where) {
    const n = table.rowCount;
    if (!where || !String(where).trim()) {
        const all = new Uint32Array(n);
        for (let i = 0; i < n; i++) all[i] = i;
        return all;
    }
    const { fn } = compile(String(where), table.scope());
    const out = new Uint32Array(n);
    let k = 0;
    for (let i = 0; i < n; i++) if (truthy(fn(i))) out[k++] = i;
    return out.subarray(0, k);
}

/** "Amount desc", "month(Date)", "[Created On] asc" → { expr, desc } */
function parseSortSpec(spec) {
    const str = String(spec).trim();
    const m = /^(.*?)\s+(asc|desc|ascending|descending)$/i.exec(str);
    return m ? { expr: m[1], desc: m[2].toLowerCase().startsWith('desc') } : { expr: str, desc: false };
}

function sortRows(table, indices, sort) {
    const specs = (Array.isArray(sort) ? sort : sort ? [sort] : []).filter(Boolean).map(parseSortSpec);
    if (specs.length === 0 || indices.length < 2) return indices;
    const getters = specs.map(s => compile(s.expr, table.scope()).fn);
    const keys = specs.map((_, k) => {
        const arr = new Array(indices.length);
        for (let j = 0; j < indices.length; j++) arr[j] = getters[k](indices[j]);
        return arr;
    });
    const order = Array.from({ length: indices.length }, (_, j) => j);
    order.sort((x, y) => {
        for (let k = 0; k < specs.length; k++) {
            const a = keys[k][x], b = keys[k][y];
            const aNull = a === null || a === undefined || a === '';
            const bNull = b === null || b === undefined || b === '';
            if (aNull || bNull) { if (aNull && bNull) continue; return aNull ? 1 : -1; }   // empties always last
            const r = compare(a, b);
            if (r) return specs[k].desc ? -r : r;
        }
        return x - y;   // stable
    });
    const out = new Uint32Array(indices.length);
    for (let j = 0; j < order.length; j++) out[j] = indices[order[j]];
    return out;
}

// ── Aggregation ──────────────────────────────────────────────────────────────
const OPS = ['count', 'count_distinct', 'sum', 'avg', 'min', 'max', 'median', 'percentile', 'stddev', 'first', 'last', 'distinct_values', 'share'];

function percentile(sorted, p) {
    if (sorted.length === 0) return null;
    const rank = (p / 100) * (sorted.length - 1);
    const lo = Math.floor(rank), hi = Math.ceil(rank);
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (rank - lo);
}

function makeAccumulator(op) {
    switch (op) {
        case 'count': case 'share': return { n: 0, add() { this.n++; }, value() { return this.n; } };
        case 'count_distinct': return { s: new Set(), add(v) { this.s.add(toText(v).trim().toLowerCase()); }, value() { return this.s.size; } };
        case 'sum': return { t: 0, n: 0, add(x) { this.t += x; this.n++; }, value() { return this.n ? this.t : 0; }, numeric: true };
        case 'avg': return { t: 0, n: 0, add(x) { this.t += x; this.n++; }, value() { return this.n ? this.t / this.n : null; }, numeric: true };
        case 'min': return { v: null, add(v) { if (this.v === null || compare(v, this.v) < 0) this.v = v; }, value() { return this.v; } };
        case 'max': return { v: null, add(v) { if (this.v === null || compare(v, this.v) > 0) this.v = v; }, value() { return this.v; } };
        case 'median': case 'percentile':
            return { a: [], add(x) { this.a.push(x); }, value(p) { this.a.sort((x, y) => x - y); return percentile(this.a, op === 'median' ? 50 : p); }, numeric: true };
        case 'stddev':
            return { n: 0, mean: 0, m2: 0, add(x) { this.n++; const d = x - this.mean; this.mean += d / this.n; this.m2 += d * (x - this.mean); }, value() { return this.n > 1 ? Math.sqrt(this.m2 / (this.n - 1)) : null; }, numeric: true };
        case 'first': return { v: undefined, add(v) { if (this.v === undefined) this.v = v; }, value() { return this.v ?? null; } };
        case 'last':  return { v: null, add(v) { this.v = v; }, value() { return this.v; } };
        case 'distinct_values':
            return { s: new Map(), more: 0, add(v) { const k = toText(v); if (this.s.has(k)) return; if (this.s.size < 25) this.s.set(k, true); else this.more++; },
                value() { const list = [...this.s.keys()].join(', '); return this.more ? `${list} (+${this.more} more)` : list; } };
    }
    throw new AppError(400, `Unknown metric op "${op}". Use one of: ${OPS.join(', ')}`);
}

function metricLabel(m) {
    if (m.as) return String(m.as).slice(0, 80);
    if ((m.op === 'count' || m.op === 'share') && !m.expr) return m.op === 'share' ? 'share %' : 'count';
    if (m.op === 'percentile') return `p${m.p ?? 90}(${m.expr})`;
    return `${m.op}(${m.expr})`;
}

/**
 * Group-by + metrics.
 * @param {Table} table
 * @param {{ where?, groupBy?: string[], metrics: Array<{op, expr?, as?, p?}>, having?, sort?, limit? }} opts
 * @returns {{ headers: string[], rows: any[][], totalGroups: number, matchedRows: number, notes: string[] }}
 */
function aggregate(table, opts) {
    const groupBy = (opts.groupBy || []).filter(g => g !== null && g !== undefined && String(g).trim());
    const metrics = (opts.metrics && opts.metrics.length ? opts.metrics : [{ op: 'count' }]).map(m => ({
        op: String(m.op || 'count').toLowerCase(),
        expr: m.expr ?? m.column ?? null,
        as: m.as,
        p: m.p !== undefined ? Number(m.p) : undefined
    }));
    for (const m of metrics) {
        if (!OPS.includes(m.op)) throw new AppError(400, `Unknown metric op "${m.op}". Use one of: ${OPS.join(', ')}`);
        if (m.op !== 'count' && m.op !== 'share' && !m.expr) throw new AppError(400, `Metric "${m.op}" needs an "expr" (a column name or expression).`);
        if (m.op === 'percentile' && (!(m.p >= 0 && m.p <= 100))) m.p = 90;
    }

    const rows = filterRows(table, opts.where);
    const scope = table.scope();
    const keyFns = groupBy.map(g => compile(String(g), scope).fn);
    const metricFns = metrics.map(m => (m.expr ? compile(String(m.expr), scope).fn : null));

    const groups = new Map();
    const skipped = new Array(metrics.length).fill(0);
    for (let j = 0; j < rows.length; j++) {
        const i = rows[j];
        let keyVals, key;
        if (keyFns.length === 0) { key = ''; keyVals = []; }
        else {
            keyVals = keyFns.map(f => f(i));
            key = keyVals.map(v => (v === null || v === undefined ? '\u0000' : toText(v))).join('\u0001');
        }
        let g = groups.get(key);
        if (!g) { g = { keyVals, accs: metrics.map(m => makeAccumulator(m.op)) }; groups.set(key, g); }
        for (let k = 0; k < metrics.length; k++) {
            const acc = g.accs[k];
            if (!metricFns[k]) { acc.add(1); continue; }
            const v = metricFns[k](i);
            if (v === null || v === undefined || v === '') continue;
            if (acc.numeric) {
                const x = toNumber(v);
                if (x === null) { skipped[k]++; continue; }
                acc.add(x);
            } else acc.add(v);
        }
    }
    if (groups.size === 0 && keyFns.length === 0) {
        groups.set('', { keyVals: [], accs: metrics.map(m => makeAccumulator(m.op)) });
    }

    const headers = [...groupBy.map(g => String(g)), ...metrics.map(metricLabel)];
    let out = [...groups.values()].map(g => [
        ...g.keyVals.map(v => (v === undefined ? null : v)),
        ...g.accs.map((a, k) => a.value(metrics[k].p))
    ]);
    // share = percentage of all matched rows
    metrics.forEach((m, k) => {
        if (m.op !== 'share') return;
        const col = groupBy.length + k;
        for (const r of out) r[col] = rows.length ? Math.round((r[col] / rows.length) * 10000) / 100 : 0;
    });

    // having / sort run on the result as a small table so they can use metric aliases
    const resultTable = new Table('result', headers.map((h, c) => Column.fromValues(h, out.map(r => r[c]))), out.length);
    let idx = filterRows(resultTable, opts.having);
    const defaultSort = groupBy.length ? [`[${headers[groupBy.length]}] desc`] : [];
    idx = sortRows(resultTable, idx, opts.sort && opts.sort.length ? opts.sort : defaultSort);
    const totalGroups = idx.length;
    const limit = Math.max(1, Math.min(Number(opts.limit) || 100, opts.maxLimit || 500));
    out = Array.from(idx.subarray(0, limit), i => out[i]);

    const notes = [];
    skipped.forEach((n, k) => { if (n) notes.push(`${metricLabel(metrics[k])}: ${n.toLocaleString('en-IN')} non-numeric values were ignored.`); });
    return { headers, rows: out, totalGroups, matchedRows: rows.length, notes };
}

// ── Profiling ────────────────────────────────────────────────────────────────
/** Per-column statistics, optionally over a filtered subset. */
function describeColumns(table, { where, columns, topN = 5 } = {}) {
    const rows = filterRows(table, where);
    const cols = columns && columns.length ? columns.map(c => table.column(c)) : table.columns;
    const all = rows.length === table.rowCount;

    return {
        matchedRows: rows.length,
        columns: cols.map(col => {
            const st = { name: col.name, type: col.type, filled: 0, empty: 0 };
            if (col.type === 'number' || col.type === 'date') {
                const vals = new Float64Array(rows.length);
                let k = 0;
                for (let j = 0; j < rows.length; j++) { const x = col.data[rows[j]]; if (!Number.isNaN(x)) vals[k++] = x; }
                st.filled = k; st.empty = rows.length - k;
                if (k) {
                    const v = vals.subarray(0, k).sort();
                    let sum = 0; for (let j = 0; j < k; j++) sum += v[j];
                    let distinct = 1; for (let j = 1; j < k; j++) if (v[j] !== v[j - 1]) distinct++;
                    st.distinct = distinct;
                    if (col.type === 'number') {
                        Object.assign(st, { min: v[0], max: v[k - 1], sum, avg: sum / k, median: percentile(v, 50) });
                        if (distinct <= 12) st.top = topValues(rows, j => col.get(j), topN);
                    } else {
                        Object.assign(st, { min: new Date(v[0]), max: new Date(v[k - 1]) });
                    }
                }
            } else if (col.type === 'boolean') {
                let t = 0, f = 0;
                for (let j = 0; j < rows.length; j++) { const x = col.data[rows[j]]; if (x === 2) t++; else if (x === 1) f++; }
                Object.assign(st, { filled: t + f, empty: rows.length - t - f, distinct: (t ? 1 : 0) + (f ? 1 : 0), top: [['true', t], ['false', f]].filter(x => x[1]) });
            } else {
                const counts = new Uint32Array(col.dict.length + 1);
                for (let j = 0; j < rows.length; j++) counts[col.codes[rows[j]]]++;
                st.empty = counts[0]; st.filled = rows.length - counts[0];
                let distinct = 0, maxLen = 0, totalLen = 0;
                for (let c = 1; c < counts.length; c++) {
                    if (!counts[c]) continue;
                    distinct++;
                    const len = col.dict[c - 1].length;
                    maxLen = Math.max(maxLen, len); totalLen += len * counts[c];
                }
                st.distinct = distinct;
                st.maxLength = maxLen;
                st.avgLength = st.filled ? Math.round(totalLen / st.filled) : 0;
                const top = [];
                for (let c = 1; c < counts.length; c++) if (counts[c]) top.push([c, counts[c]]);
                top.sort((a, b) => b[1] - a[1]);
                st.top = top.slice(0, topN).map(([c, cnt]) => [col.dict[c - 1], cnt]);
                st.unique = distinct === st.filled && st.filled > 1;
            }
            if (!all) st.ofFilteredRows = true;
            return st;
        })
    };
}

function topValues(rows, get, n) {
    const m = new Map();
    for (let j = 0; j < rows.length; j++) { const v = get(rows[j]); if (v === null) continue; const k = toText(v); m.set(k, (m.get(k) || 0) + 1); }
    return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n);
}

/** Evaluate an expression for every row into a new typed column. */
function computeColumn(table, name, expr, type) {
    const { fn } = compile(String(expr), table.scope());
    const values = new Array(table.rowCount);
    for (let i = 0; i < table.rowCount; i++) {
        const v = fn(i);
        values[i] = v === undefined ? null : v;
    }
    const col = Column.fromValues(name, values, type || undefined);
    col.derived = true;
    col.expression = String(expr);
    return col;
}

module.exports = { filterRows, sortRows, aggregate, describeColumns, computeColumn, parseSortSpec, OPS };
