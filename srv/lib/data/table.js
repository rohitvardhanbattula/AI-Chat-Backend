'use strict';
/**
 * Compact, column-oriented in-memory table.
 *
 * 1 lakh rows × 30 columns as plain JS objects costs ~150-300 MB; stored per
 * column as typed arrays + dictionary-encoded strings it is usually 10-30 MB.
 *
 *   number / date : Float64Array (NaN = empty; dates are epoch ms, UTC)
 *   boolean       : Uint8Array   (0 = empty, 1 = false, 2 = true)
 *   string        : Uint32Array codes into a de-duplicated dictionary (0 = empty)
 */
const { AppError } = require('../utils/errors');
const { toNumber, toDate, toText, parseDateString } = require('./expression');

const TYPES = ['number', 'date', 'boolean', 'string'];

// Strings that must stay text even though they look numeric (keeps SAP keys intact).
const RE_LEADING_ZERO = /^[-+]?0\d/;
const MAX_SAFE_DIGITS = 15;

function looksNumeric(s) {
    if (RE_LEADING_ZERO.test(s)) return false;                      // 000123456 material / document numbers
    if (s.replace(/[^0-9]/g, '').length > MAX_SAFE_DIGITS) return false;   // long IDs lose precision as floats
    return toNumber(s) !== null;
}

const BOOL_TRUE  = new Set(['true', 'yes', 'x']);
const BOOL_FALSE = new Set(['false', 'no']);

/** Decide the best storage type for raw parsed values. */
function inferType(values) {
    let num = 0, date = 0, bool = 0, filled = 0, strNum = 0, strDate = 0;
    for (const v of values) {
        if (v === null || v === undefined || v === '') continue;
        filled++;
        if (typeof v === 'number') num++;
        else if (v instanceof Date) date++;
        else if (typeof v === 'boolean') bool++;
        else if (typeof v === 'string') {
            if (looksNumeric(v)) strNum++;
            else if (parseDateString(v)) strDate++;
        }
    }
    if (filled === 0) return 'string';
    if (num + strNum === filled) return 'number';
    if (date + strDate === filled) return 'date';
    if (bool === filled) return 'boolean';
    return 'string';
}

// ── Raw (parse-time) column: 9 bytes per cell + one copy of each distinct string ──
const TAG_NULL = 0, TAG_NUM = 1, TAG_STR = 2, TAG_DATE = 3, TAG_BOOL = 4;

class RawColumn {
    constructor(prefill = 0) {
        this.cap = Math.max(1024, prefill);
        this.tags = new Uint8Array(this.cap);
        this.vals = new Float64Array(this.cap);
        this.length = prefill;                       // leading nulls (column appeared later)
        this.dict = [];
        this.index = new Map();
    }

    push(v) {
        if (this.length === this.cap) {
            this.cap *= 2;
            const t = new Uint8Array(this.cap); t.set(this.tags); this.tags = t;
            const x = new Float64Array(this.cap); x.set(this.vals); this.vals = x;
        }
        const i = this.length++;
        if (v === null || v === undefined || v === '') return;
        if (typeof v === 'number') { if (Number.isFinite(v)) { this.tags[i] = TAG_NUM; this.vals[i] = v; } return; }
        if (typeof v === 'boolean') { this.tags[i] = TAG_BOOL; this.vals[i] = v ? 1 : 0; return; }
        if (v instanceof Date) { const ms = v.getTime(); if (!Number.isNaN(ms)) { this.tags[i] = TAG_DATE; this.vals[i] = ms; } return; }
        const s = String(v);
        let code = this.index.get(s);
        if (code === undefined) { code = this.dict.length; this.dict.push(s); this.index.set(s, code); }
        this.tags[i] = TAG_STR; this.vals[i] = code;
    }

    hasValues() { for (let i = 0; i < this.length; i++) if (this.tags[i]) return true; return false; }
}

/** Typed column from a RawColumn, inferring the type without re-parsing every cell. */
function columnFromRaw(name, raw) {
    const n = raw.length;
    const { tags, vals, dict } = raw;
    raw.index = null;
    // Classify each distinct string once.
    const strKind = new Uint8Array(dict.length);    // 1 numeric, 2 date, 0 text
    let strCells = 0, strNum = 0, strDate = 0, num = 0, date = 0, bool = 0, filled = 0;
    const strCount = new Uint32Array(dict.length);
    for (let i = 0; i < n; i++) {
        const t = tags[i];
        if (!t) continue;
        filled++;
        if (t === TAG_NUM) num++; else if (t === TAG_DATE) date++; else if (t === TAG_BOOL) bool++;
        else { strCells++; strCount[vals[i]]++; }
    }
    if (strCells) {
        for (let c = 0; c < dict.length; c++) {
            if (!strCount[c]) continue;
            if (looksNumeric(dict[c])) { strKind[c] = 1; strNum += strCount[c]; }
            else if (parseDateString(dict[c])) { strKind[c] = 2; strDate += strCount[c]; }
        }
    }
    let type = 'string';
    if (filled && num + strNum === filled) type = 'number';
    else if (filled && date + strDate === filled) type = 'date';
    else if (filled && bool === filled) type = 'boolean';

    const col = new Column(name, type, n);
    if (type === 'number' || type === 'date') {
        for (let i = 0; i < n; i++) {
            const t = tags[i];
            if (t === TAG_NUM || t === TAG_DATE) col.data[i] = vals[i];
            else if (t === TAG_STR) {
                const s = dict[vals[i]];
                col.data[i] = type === 'number' ? toNumber(s) : parseDateString(s).getTime();
            }
        }
    } else if (type === 'boolean') {
        for (let i = 0; i < n; i++) if (tags[i]) col.data[i] = vals[i] ? 2 : 1;
    } else {
        // Reuse the parse dictionary; append text forms of numbers/dates/booleans.
        col.dict = dict;
        col._index = null;
        let extra = null;
        for (let i = 0; i < n; i++) {
            const t = tags[i];
            if (t === TAG_STR) { col.codes[i] = vals[i] + 1; continue; }
            if (!t) continue;
            const s = t === TAG_NUM ? toText(vals[i]) : t === TAG_DATE ? toText(new Date(vals[i])) : (vals[i] ? 'TRUE' : 'FALSE');
            if (!extra) extra = new Map(dict.map((d, k) => [d, k + 1]));
            let code = extra.get(s);
            if (code === undefined) { dict.push(s); code = dict.length; extra.set(s, code); }
            col.codes[i] = code;
        }
    }
    raw.tags = raw.vals = null;
    return col;
}

class Column {
    constructor(name, type, length) {
        this.name = name;
        this.type = type;
        this.derived = false;
        this.length = length;
        if (type === 'number' || type === 'date') this.data = new Float64Array(length).fill(NaN);
        else if (type === 'boolean') this.data = new Uint8Array(length);
        else { this.codes = new Uint32Array(length); this.dict = []; this._index = new Map(); }
    }

    /** Build a typed column from raw values (strings, numbers, Dates, booleans, null). */
    static fromValues(name, values, type = inferType(values)) {
        const col = new Column(name, type, values.length);
        for (let i = 0; i < values.length; i++) col.set(i, values[i]);
        col._index = null;   // only needed while building
        return col;
    }

    set(i, v) {
        if (v === null || v === undefined || v === '') return;
        switch (this.type) {
            case 'number': { const x = toNumber(v); if (x !== null) this.data[i] = x; return; }
            case 'date':   { const d = toDate(v); if (d) this.data[i] = d.getTime(); return; }
            case 'boolean': {
                if (typeof v === 'boolean') { this.data[i] = v ? 2 : 1; return; }
                const t = toText(v).trim().toLowerCase();
                if (BOOL_TRUE.has(t)) this.data[i] = 2; else if (BOOL_FALSE.has(t)) this.data[i] = 1;
                return;
            }
            default: {
                const str = typeof v === 'string' ? v : toText(v);
                if (!this._index) this._index = new Map(this.dict.map((d, k) => [d, k + 1]));
                let code = this._index.get(str);
                if (code === undefined) { this.dict.push(str); code = this.dict.length; this._index.set(str, code); }
                this.codes[i] = code;
            }
        }
    }

    /** Value at row i: number | Date | boolean | string | null. */
    get(i) {
        switch (this.type) {
            case 'number': { const x = this.data[i]; return Number.isNaN(x) ? null : x; }
            case 'date':   { const x = this.data[i]; return Number.isNaN(x) ? null : new Date(x); }
            case 'boolean': { const x = this.data[i]; return x === 0 ? null : x === 2; }
            default: { const c = this.codes[i]; return c === 0 ? null : this.dict[c - 1]; }
        }
    }

    isEmpty(i) {
        switch (this.type) {
            case 'number': case 'date': return Number.isNaN(this.data[i]);
            case 'boolean': return this.data[i] === 0;
            default: return this.codes[i] === 0;
        }
    }

    estimateBytes() {
        if (this.data) return this.data.byteLength;
        let b = this.codes.byteLength;
        for (const d of this.dict) b += 40 + d.length * 2;
        return b;
    }
}

class Table {
    constructor(name, columns, rowCount, extra = {}) {
        this.name = name;
        this.columns = columns;
        this.rowCount = rowCount;
        this.truncated = !!extra.truncated;
        this.headerRow = extra.headerRow || 1;
        this.rowNumbers = extra.rowNumbers || null;    // Uint32Array: original sheet row per data row
        this._byName = null;
    }

    _nameIndex() {
        if (!this._byName) {
            this._byName = new Map();
            this._byLower = new Map();
            this.columns.forEach((c, i) => {
                this._byName.set(c.name, i);
                const k = c.name.toLowerCase().replace(/\s+/g, ' ').trim();
                if (!this._byLower.has(k)) this._byLower.set(k, i);
            });
        }
    }

    /** Column index by name: exact, then case/space-insensitive; -1 when unknown. */
    indexOf(name) {
        this._nameIndex();
        if (this._byName.has(name)) return this._byName.get(name);
        const k = String(name).toLowerCase().replace(/\s+/g, ' ').trim();
        if (this._byLower.has(k)) return this._byLower.get(k);
        const compact = k.replace(/[\s_\-.]/g, '');
        const hit = this.columns.findIndex(c => c.name.toLowerCase().replace(/[\s_\-.]/g, '') === compact);
        return hit;
    }

    column(name) {
        const i = this.indexOf(name);
        if (i === -1) throw unknownColumnError(this, name);
        return this.columns[i];
    }

    /** Expression scope: column name → (row index) => value. */
    scope() {
        return {
            has: name => this.indexOf(name) !== -1,
            resolve: name => {
                const col = this.column(name);
                const getter = i => col.get(i);
                getter.columnName = col.name;
                return getter;
            }
        };
    }

    addColumn(col) {
        const existing = this.indexOf(col.name);
        if (existing !== -1 && this.columns[existing].name === col.name) {
            if (!this.columns[existing].derived) {
                throw new AppError(400, `A source column named "${col.name}" already exists. Choose a different name for the new column.`);
            }
            this.columns[existing] = col;
        } else {
            this.columns.push(col);
        }
        this._byName = null;
    }

    /** Row number as the user sees it in Excel / the CSV. */
    sourceRow(i) { return this.rowNumbers ? this.rowNumbers[i] : i + 2; }

    estimateBytes() { return this.columns.reduce((b, c) => b + c.estimateBytes(), 0) + (this.rowNumbers ? this.rowNumbers.byteLength : 0); }
}

function editDistance(a, b) {
    if (Math.abs(a.length - b.length) > 3) return 99;
    let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
        const cur = [i];
        for (let j = 1; j <= b.length; j++) {
            cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        }
        prev = cur;
    }
    return prev[b.length];
}

function unknownColumnError(table, name) {
    const lower = String(name).toLowerCase();
    const scored = table.columns.map(c => {
        const cl = c.name.toLowerCase();
        const d = cl.includes(lower) || lower.includes(cl) ? 0 : editDistance(lower, cl);
        return { name: c.name, d };
    }).filter(x => x.d <= Math.max(1, Math.min(3, Math.floor(lower.length / 3))));
    const near = scored.sort((a, b) => a.d - b.d).slice(0, 5).map(x => x.name);
    const list = table.columns.slice(0, 60).map(c => c.name).join(', ');
    return new AppError(400,
        `Unknown column "${name}" in sheet "${table.name}".` +
        (near.length ? ` Did you mean: ${near.join(', ')}?` : '') +
        ` Columns: ${list}${table.columns.length > 60 ? ', …' : ''}. Wrap names that contain spaces in [brackets].`);
}

module.exports = { Column, Table, RawColumn, columnFromRaw, inferType, TYPES };
