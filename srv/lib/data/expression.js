'use strict';
/**
 * A small, safe expression language for dataset filters, group keys, metrics
 * and derived columns. The model writes expressions such as
 *
 *     Status == "Open" and Amount > 1000 and contains([Short Text], "error")
 *     month(PostingDate)
 *     if(Qty > 0, Amount / Qty, null)
 *
 * Nothing is ever passed to eval()/Function(): source text is tokenised,
 * parsed into an AST and compiled into plain closures over the table.
 *
 * Column references:  Amount   [Order Amount]   `Order Amount`
 * Literals:           12  3.5  "text"  'text'  true  false  null
 * Operators:          or and not  == != <> = < <= > >=  in  + - * / %  ( )
 *                     (|| && ! also accepted)
 * String equality (==, !=, in) is case-insensitive and trims spaces; use
 * exact(a, b) for a strict comparison.
 */
const { AppError } = require('../utils/errors');

const MAX_EXPR_CHARS = 4_000;
const MAX_DEPTH      = 64;
const MAX_LIKE_CHARS = 500;
const DAY_MS         = 86_400_000;

// ── Value helpers (shared with the query engine) ─────────────────────────────
const isDate = v => v instanceof Date;

const RE_NUM       = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/;
const RE_NUM_COMMA = /^[-+]?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/;
const RE_NUM_SAPNEG = /^\d+(?:\.\d+)?-$/;          // SAP exports negatives as "100.00-"

/** Number for a value, or null when it is not numeric. */
function toNumber(v) {
    if (v === null || v === undefined) return null;
    if (typeof v === 'number') return Number.isFinite(v) ? v : null;
    if (typeof v === 'boolean') return v ? 1 : 0;
    if (isDate(v)) return v.getTime();
    const s = String(v).trim();
    if (!s) return null;
    if (RE_NUM.test(s)) return Number(s);
    if (RE_NUM_COMMA.test(s)) return Number(s.replace(/,/g, ''));
    if (RE_NUM_SAPNEG.test(s)) return -Number(s.slice(0, -1));
    return null;
}

const RE_ISO_DATE = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?(?:Z|[+-]\d{2}:?\d{2})?$/;
const RE_DOT_DATE = /^(\d{1,2})\.(\d{1,2})\.(\d{4})(?: (\d{1,2}):(\d{2})(?::(\d{2}))?)?$/;   // SAP / German dd.mm.yyyy
const RE_DATS     = /^(\d{4})(\d{2})(\d{2})$/;                                                  // SAP DATS yyyymmdd

function utc(y, m, d, hh = 0, mm = 0, ss = 0) {
    if (m < 1 || m > 12 || d < 1 || d > 31 || hh > 23 || mm > 59 || ss > 59) return null;
    const dt = new Date(Date.UTC(y, m - 1, d, hh, mm, ss));
    return dt.getUTCDate() === d ? dt : null;   // rejects 31.02.
}

/** Strict date parser: ISO, dd.mm.yyyy and (optionally) yyyymmdd. Returns Date or null. */
function parseDateString(s, { allowDats = false } = {}) {
    const t = String(s).trim();
    let m = RE_ISO_DATE.exec(t);
    if (m) return utc(+m[1], +m[2], +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0));
    m = RE_DOT_DATE.exec(t);
    if (m) return utc(+m[3], +m[2], +m[1], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0));
    if (allowDats) {
        m = RE_DATS.exec(t);
        if (m && t !== '00000000') return utc(+m[1], +m[2], +m[3]);
    }
    return null;
}

function toDate(v) {
    if (v === null || v === undefined) return null;
    if (isDate(v)) return Number.isNaN(v.getTime()) ? null : v;
    if (typeof v === 'number') return null;   // ambiguous: never silently treat numbers as dates
    return parseDateString(v, { allowDats: true });
}

const pad2 = n => String(n).padStart(2, '0');

function formatDate(d) {
    const date = `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
    const hh = d.getUTCHours(), mi = d.getUTCMinutes(), ss = d.getUTCSeconds();
    return hh || mi || ss ? `${date} ${pad2(hh)}:${pad2(mi)}:${pad2(ss)}` : date;
}

function formatNumber(n) {
    if (!Number.isFinite(n)) return '';
    if (Number.isInteger(n)) return String(n);
    return String(Number(n.toPrecision(12)));   // drop float noise like 0.1+0.2
}

/** Plain text for any value. */
function toText(v) {
    if (v === null || v === undefined) return '';
    if (typeof v === 'string') return v;
    if (typeof v === 'number') return formatNumber(v);
    if (typeof v === 'boolean') return v ? 'true' : 'false';
    if (isDate(v)) return formatDate(v);
    return String(v);
}

function truthy(v) {
    if (v === null || v === undefined) return false;
    if (typeof v === 'boolean') return v;
    if (typeof v === 'number') return v !== 0 && !Number.isNaN(v);
    if (typeof v === 'string') {
        const s = v.trim().toLowerCase();
        return s !== '' && s !== 'false' && s !== '0' && s !== 'no';
    }
    return true;
}

const normStr = v => toText(v).trim().toLowerCase();

/** Loose equality used by == != in. */
function looseEquals(a, b) {
    if (a === null || a === undefined || a === '') return b === null || b === undefined || b === '';
    if (b === null || b === undefined || b === '') return false;
    if (isDate(a) || isDate(b)) {
        const da = toDate(a), db = toDate(b);
        if (da && db) {
            // "2024-03-01" against a datetime compares the calendar day only
            const dayOnly = !isDate(a) || !isDate(b);
            return dayOnly
                ? Math.floor(da.getTime() / DAY_MS) === Math.floor(db.getTime() / DAY_MS)
                : da.getTime() === db.getTime();
        }
    }
    if (typeof a === 'number' || typeof b === 'number') {
        const na = toNumber(a), nb = toNumber(b);
        if (na !== null && nb !== null) return na === nb;
    }
    if (typeof a === 'boolean' || typeof b === 'boolean') return truthy(a) === truthy(b);
    return normStr(a) === normStr(b);
}

/** Ordering: returns <0, 0, >0, or null when not comparable (null involved). */
function compare(a, b) {
    if (a === null || a === undefined || b === null || b === undefined) return null;
    if (isDate(a) || isDate(b)) {
        const da = toDate(a), db = toDate(b);
        if (da && db) return da.getTime() - db.getTime();
    }
    const na = toNumber(a), nb = toNumber(b);
    if (na !== null && nb !== null && (typeof a === 'number' || typeof b === 'number' || (typeof a === 'string' && typeof b === 'string'))) {
        return na - nb;
    }
    const sa = toText(a).toLowerCase(), sb = toText(b).toLowerCase();
    return sa < sb ? -1 : sa > sb ? 1 : 0;
}

// ── Tokeniser ─────────────────────────────────────────────────────────────────
const KEYWORDS = new Set(['and', 'or', 'not', 'in', 'true', 'false', 'null']);

function exprError(msg, src) {
    return new AppError(400, `Expression error: ${msg}${src ? ` — in: ${src.slice(0, 200)}` : ''}`);
}

function tokenize(src) {
    const tokens = [];
    let i = 0;
    while (i < src.length) {
        const c = src[i];
        if (/\s/.test(c)) { i++; continue; }

        if (c === '"' || c === "'") {
            let j = i + 1, s = '';
            while (j < src.length && src[j] !== c) {
                if (src[j] === '\\' && j + 1 < src.length) { s += src[j + 1]; j += 2; continue; }
                s += src[j++];
            }
            if (j >= src.length) throw exprError('unterminated string', src);
            tokens.push({ t: 'str', v: s });
            i = j + 1;
            continue;
        }
        if (c === '[' || c === '`') {
            const close = c === '[' ? ']' : '`';
            const j = src.indexOf(close, i + 1);
            if (j === -1) throw exprError(`missing closing ${close} for a column name`, src);
            tokens.push({ t: 'id', v: src.slice(i + 1, j).trim(), quoted: true });
            i = j + 1;
            continue;
        }
        const num = /^(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/.exec(src.slice(i));
        if (num) { tokens.push({ t: 'num', v: Number(num[0]) }); i += num[0].length; continue; }

        const word = /^[\p{L}_][\p{L}\p{N}_.]*/u.exec(src.slice(i));
        if (word) {
            const lw = word[0].toLowerCase();
            tokens.push(KEYWORDS.has(lw) ? { t: 'kw', v: lw } : { t: 'id', v: word[0] });
            i += word[0].length;
            continue;
        }
        const two = src.slice(i, i + 2);
        if (['==', '!=', '<>', '<=', '>=', '&&', '||'].includes(two)) { tokens.push({ t: 'op', v: two }); i += 2; continue; }
        if ('=<>+-*/%(),!&'.includes(c)) { tokens.push({ t: 'op', v: c }); i++; continue; }
        throw exprError(`unexpected character "${c}"`, src);
    }
    tokens.push({ t: 'eof' });
    return tokens;
}

// ── Parser (precedence climbing) ─────────────────────────────────────────────
function parse(src) {
    if (typeof src !== 'string' || !src.trim()) throw exprError('empty expression');
    if (src.length > MAX_EXPR_CHARS) throw exprError(`expression longer than ${MAX_EXPR_CHARS} characters`);
    const tokens = tokenize(src);
    let p = 0, depth = 0;
    const peek = () => tokens[p];
    const next = () => tokens[p++];
    const isOp = (...vs) => peek().t === 'op' && vs.includes(peek().v);
    const isKw = (...vs) => peek().t === 'kw' && vs.includes(peek().v);
    const expectOp = v => { if (!isOp(v)) throw exprError(`expected "${v}"`, src); next(); };
    const guard = () => { if (++depth > MAX_DEPTH) throw exprError('expression is nested too deeply', src); };

    function parseOr() {
        let left = parseAnd();
        while (isKw('or') || isOp('||')) { next(); left = { k: 'or', a: left, b: parseAnd() }; }
        return left;
    }
    function parseAnd() {
        let left = parseNot();
        while (isKw('and') || isOp('&&')) { next(); left = { k: 'and', a: left, b: parseNot() }; }
        return left;
    }
    function parseNot() {
        if (isKw('not') || isOp('!')) { next(); guard(); const n = { k: 'not', a: parseNot() }; depth--; return n; }
        return parseCmp();
    }
    function parseCmp() {
        const left = parseAdd();
        if (isOp('==', '=', '!=', '<>', '<', '<=', '>', '>=')) {
            let op = next().v;
            if (op === '=') op = '==';
            if (op === '<>') op = '!=';
            return { k: 'cmp', op, a: left, b: parseAdd() };
        }
        const negated = isKw('not') && tokens[p + 1]?.t === 'kw' && tokens[p + 1].v === 'in';
        if (negated) next();
        if (isKw('in')) {
            next();
            expectOp('(');
            const items = [];
            if (!isOp(')')) { do { items.push(parseOr()); } while (isOp(',') && next()); }
            expectOp(')');
            return { k: 'in', a: left, items, negated };
        }
        return left;
    }
    function parseAdd() {
        let left = parseMul();
        while (isOp('+', '-', '&')) { const op = next().v; left = { k: 'bin', op, a: left, b: parseMul() }; }
        return left;
    }
    function parseMul() {
        let left = parseUnary();
        while (isOp('*', '/', '%')) { const op = next().v; left = { k: 'bin', op, a: left, b: parseUnary() }; }
        return left;
    }
    function parseUnary() {
        if (isOp('-')) { next(); guard(); const n = { k: 'neg', a: parseUnary() }; depth--; return n; }
        if (isOp('+')) { next(); return parseUnary(); }
        return parsePrimary();
    }
    function parsePrimary() {
        const tk = next();
        if (tk.t === 'num') return { k: 'lit', v: tk.v };
        if (tk.t === 'str') return { k: 'lit', v: tk.v };
        if (tk.t === 'kw' && tk.v === 'true')  return { k: 'lit', v: true };
        if (tk.t === 'kw' && tk.v === 'false') return { k: 'lit', v: false };
        if (tk.t === 'kw' && tk.v === 'null')  return { k: 'lit', v: null };
        if (tk.t === 'op' && tk.v === '(') {
            guard();
            const e = parseOr();
            expectOp(')');
            depth--;
            return e;
        }
        if (tk.t === 'id') {
            if (!tk.quoted && isOp('(')) {
                next();
                guard();
                const args = [];
                if (!isOp(')')) { do { args.push(parseOr()); } while (isOp(',') && next()); }
                expectOp(')');
                depth--;
                return { k: 'call', name: tk.v.toLowerCase(), args };
            }
            return { k: 'col', name: tk.v };
        }
        if (tk.t === 'eof') throw exprError('expression ended unexpectedly', src);
        throw exprError(`unexpected "${tk.v}"`, src);
    }

    const ast = parseOr();
    if (peek().t !== 'eof') throw exprError(`unexpected "${peek().v}" after the end of the expression`, src);
    return ast;
}

// ── Functions ────────────────────────────────────────────────────────────────
const likeCache = new Map();
function likeRegex(pattern) {
    const key = String(pattern);
    if (key.length > MAX_LIKE_CHARS) throw new AppError(400, `like() pattern longer than ${MAX_LIKE_CHARS} characters`);
    let re = likeCache.get(key);
    if (!re) {
        const body = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '[\\s\\S]*').replace(/_/g, '[\\s\\S]');
        re = new RegExp(`^${body}$`, 'i');
        if (likeCache.size > 500) likeCache.clear();
        likeCache.set(key, re);
    }
    return re;
}

const s = v => toText(v);
const n = v => toNumber(v);
const dateOrNull = v => toDate(v);
const startOfUtcDay = d => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));

function isoWeek(d) {
    const t = startOfUtcDay(d);
    const day = t.getUTCDay() || 7;
    t.setUTCDate(t.getUTCDate() + 4 - day);
    const yearStart = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
    return { year: t.getUTCFullYear(), week: Math.ceil(((t - yearStart) / DAY_MS + 1) / 7) };
}

/** name → [minArgs, maxArgs, fn(...values)] */
const FUNCTIONS = {
    // text
    lower:      [1, 1, a => (a === null ? null : s(a).toLowerCase())],
    upper:      [1, 1, a => (a === null ? null : s(a).toUpperCase())],
    trim:       [1, 1, a => (a === null ? null : s(a).trim())],
    len:        [1, 1, a => (a === null ? 0 : s(a).length)],
    length:     [1, 1, a => (a === null ? 0 : s(a).length)],
    contains:   [2, 2, (a, b) => s(a).toLowerCase().includes(s(b).toLowerCase())],
    startswith: [2, 2, (a, b) => s(a).toLowerCase().startsWith(s(b).toLowerCase())],
    endswith:   [2, 2, (a, b) => s(a).toLowerCase().endsWith(s(b).toLowerCase())],
    like:       [2, 2, (a, b) => likeRegex(s(b)).test(s(a))],
    exact:      [2, 2, (a, b) => s(a) === s(b)],
    left:       [2, 2, (a, b) => s(a).slice(0, Math.max(0, n(b) || 0))],
    right:      [2, 2, (a, b) => { const k = Math.max(0, n(b) || 0); return k ? s(a).slice(-k) : ''; }],
    substr:     [2, 3, (a, b, c) => { const str = s(a); const st = Math.max(0, (n(b) || 1) - 1); return c === undefined ? str.slice(st) : str.substr(st, Math.max(0, n(c) || 0)); }],
    replace:    [3, 3, (a, b, c) => (a === null ? null : s(a).split(s(b)).join(s(c)))],
    concat:     [1, 50, (...xs) => xs.map(s).join('')],
    split_part: [3, 3, (a, b, c) => { const parts = s(a).split(s(b)); const i = (n(c) || 1) - 1; return parts[i] ?? null; }],
    ltrim0:     [1, 1, a => (a === null ? null : s(a).replace(/^0+(?=.)/, ''))],   // SAP ALPHA-out: 000123 → 123
    text:       [1, 1, a => (a === null ? null : s(a))],
    // numbers
    number:     [1, 1, a => n(a)],
    round:      [1, 2, (a, d) => { const x = n(a); if (x === null) return null; const f = 10 ** Math.min(10, Math.max(0, n(d) || 0)); return Math.round(x * f) / f; }],
    floor:      [1, 1, a => { const x = n(a); return x === null ? null : Math.floor(x); }],
    ceil:       [1, 1, a => { const x = n(a); return x === null ? null : Math.ceil(x); }],
    abs:        [1, 1, a => { const x = n(a); return x === null ? null : Math.abs(x); }],
    min:        [1, 50, (...xs) => { const v = xs.map(n).filter(x => x !== null); return v.length ? Math.min(...v) : null; }],
    max:        [1, 50, (...xs) => { const v = xs.map(n).filter(x => x !== null); return v.length ? Math.max(...v) : null; }],
    // logic / null handling
    if:         [2, 3, null],   // lazy, handled in compile()
    coalesce:   [1, 50, null],  // lazy
    isnull:     [1, 1, a => a === null || a === undefined || (typeof a === 'string' && a.trim() === '')],
    isnotnull:  [1, 1, a => !(a === null || a === undefined || (typeof a === 'string' && a.trim() === ''))],
    isnumber:   [1, 1, a => n(a) !== null],
    isdate:     [1, 1, a => dateOrNull(a) !== null],
    // dates
    date:       [1, 1, a => dateOrNull(a)],
    today:      [0, 0, () => startOfUtcDay(new Date())],
    year:       [1, 1, a => { const d = dateOrNull(a); return d ? d.getUTCFullYear() : null; }],
    month:      [1, 1, a => { const d = dateOrNull(a); return d ? d.getUTCMonth() + 1 : null; }],
    day:        [1, 1, a => { const d = dateOrNull(a); return d ? d.getUTCDate() : null; }],
    quarter:    [1, 1, a => { const d = dateOrNull(a); return d ? Math.floor(d.getUTCMonth() / 3) + 1 : null; }],
    weekday:    [1, 1, a => { const d = dateOrNull(a); return d ? (d.getUTCDay() || 7) : null; }],   // 1=Mon … 7=Sun
    week:       [1, 1, a => { const d = dateOrNull(a); return d ? isoWeek(d).week : null; }],
    yearmonth:  [1, 1, a => { const d = dateOrNull(a); return d ? `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}` : null; }],
    yearquarter:[1, 1, a => { const d = dateOrNull(a); return d ? `${d.getUTCFullYear()}-Q${Math.floor(d.getUTCMonth() / 3) + 1}` : null; }],
    yearweek:   [1, 1, a => { const d = dateOrNull(a); if (!d) return null; const w = isoWeek(d); return `${w.year}-W${pad2(w.week)}`; }],
    datediff:   [2, 2, (a, b) => { const x = dateOrNull(a), y = dateOrNull(b); return x && y ? Math.round((startOfUtcDay(x) - startOfUtcDay(y)) / DAY_MS) : null; }],
    adddays:    [2, 2, (a, b) => { const d = dateOrNull(a), k = n(b); return d && k !== null ? new Date(d.getTime() + k * DAY_MS) : null; }]
};

const FUNCTION_NAMES = Object.keys(FUNCTIONS);

// ── Compiler ─────────────────────────────────────────────────────────────────
/**
 * @param {string} src
 * @param {{ resolve(name: string): (i: number) => any }} scope  maps a column name to a row getter
 * @returns {{ fn: (i: number) => any, columns: Set<string> }}
 */
function compile(src, scope) {
    const trimmed = typeof src === 'string' ? src.trim() : src;
    if (trimmed && scope.has && /\s/.test(trimmed) && !/["'()[\]`]/.test(trimmed) && scope.has(trimmed)) {
        const getter = scope.resolve(trimmed);       // "Object Type" → [Object Type]
        return { fn: getter, columns: new Set([getter.columnName || trimmed]) };
    }
    const ast = parse(src);
    const columns = new Set();

    function c(node) {
        switch (node.k) {
            case 'lit': { const v = node.v; return () => v; }
            case 'col': {
                const getter = scope.resolve(node.name);   // throws a helpful error for unknown columns
                columns.add(getter.columnName || node.name);
                return getter;
            }
            case 'not': { const a = c(node.a); return i => !truthy(a(i)); }
            case 'and': { const a = c(node.a), b = c(node.b); return i => truthy(a(i)) && truthy(b(i)); }
            case 'or':  { const a = c(node.a), b = c(node.b); return i => truthy(a(i)) || truthy(b(i)); }
            case 'neg': { const a = c(node.a); return i => { const x = toNumber(a(i)); return x === null ? null : -x; }; }
            case 'in': {
                const a = c(node.a);
                const items = node.items.map(c);
                const neg = node.negated;
                return i => { const v = a(i); const hit = items.some(it => looseEquals(v, it(i))); return neg ? !hit : hit; };
            }
            case 'cmp': {
                const a = c(node.a), b = c(node.b);
                switch (node.op) {
                    case '==': return i => looseEquals(a(i), b(i));
                    case '!=': return i => !looseEquals(a(i), b(i));
                    case '<':  return i => { const r = compare(a(i), b(i)); return r !== null && r < 0; };
                    case '<=': return i => { const r = compare(a(i), b(i)); return r !== null && r <= 0; };
                    case '>':  return i => { const r = compare(a(i), b(i)); return r !== null && r > 0; };
                    case '>=': return i => { const r = compare(a(i), b(i)); return r !== null && r >= 0; };
                }
                break;
            }
            case 'bin': {
                const a = c(node.a), b = c(node.b);
                const op = node.op;
                if (op === '&') return i => toText(a(i)) + toText(b(i));
                return i => {
                    const x = a(i), y = b(i);
                    if (x === null || y === null || x === undefined || y === undefined) {
                        return op === '+' && (typeof x === 'string' || typeof y === 'string') ? toText(x) + toText(y) : null;
                    }
                    // date arithmetic: date - date = days, date ± number = date
                    if (isDate(x) && isDate(y) && op === '-') return Math.round((x - y) / DAY_MS * 1e6) / 1e6;
                    if (isDate(x) && (op === '+' || op === '-')) {
                        const k = toNumber(y);
                        return k === null ? null : new Date(x.getTime() + (op === '+' ? k : -k) * DAY_MS);
                    }
                    const nx = toNumber(x), ny = toNumber(y);
                    if (nx === null || ny === null) return op === '+' ? toText(x) + toText(y) : null;
                    switch (op) {
                        case '+': return nx + ny;
                        case '-': return nx - ny;
                        case '*': return nx * ny;
                        case '/': return ny === 0 ? null : nx / ny;
                        case '%': return ny === 0 ? null : nx % ny;
                    }
                    return null;
                };
            }
            case 'call': {
                const def = FUNCTIONS[node.name];
                if (!def) throw exprError(`unknown function "${node.name}()". Available: ${FUNCTION_NAMES.join(', ')}`);
                const [min, max, impl] = def;
                if (node.args.length < min || node.args.length > max) {
                    throw exprError(`${node.name}() takes ${min === max ? min : `${min}–${max}`} argument(s), got ${node.args.length}`);
                }
                const args = node.args.map(c);
                if (node.name === 'if') {
                    const [cond, yes, no] = args;
                    return i => (truthy(cond(i)) ? yes(i) : (no ? no(i) : null));
                }
                if (node.name === 'coalesce') {
                    return i => { for (const a of args) { const v = a(i); if (v !== null && v !== undefined && v !== '') return v; } return null; };
                }
                switch (args.length) {
                    case 0: return () => impl();
                    case 1: { const [a] = args; return i => impl(a(i)); }
                    case 2: { const [a, b] = args; return i => impl(a(i), b(i)); }
                    default: return i => impl(...args.map(a => a(i)));
                }
            }
        }
        throw exprError('unsupported expression');
    }

    return { fn: c(ast), columns };
}

module.exports = {
    compile, parse,
    toNumber, toDate, toText, truthy, compare, looseEquals,
    parseDateString, formatDate, formatNumber, isDate,
    FUNCTION_NAMES
};
