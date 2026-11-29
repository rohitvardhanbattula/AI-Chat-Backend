'use strict';
/**
 * Streams an .xlsx or .csv file into columnar Tables — every row, not a sample.
 *
 * - XLSX: ExcelJS streaming reader (constant memory for the XML), one Table per visible sheet.
 * - CSV:  own RFC-4180 state machine (quoted fields, embedded newlines, "" escapes),
 *         delimiter auto-detection (, ; TAB |) and encoding detection
 *         (UTF-8, UTF-8 BOM, UTF-16 LE/BE, Windows-1252 as saved by Excel "CSV").
 * - Header row is detected (title rows above the header in SAP / report exports are skipped).
 * - Column types are inferred after all rows are read (see table.js).
 */
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { StringDecoder } = require('string_decoder');
const { TextDecoder } = require('util');
const ExcelJS = require('exceljs');
const { AppError } = require('../utils/errors');
const { Table, RawColumn, columnFromRaw } = require('./table');
const { DATASET } = require('../utils/constants');

const HEADER_SCAN_ROWS = 25;

// ── Row → table builder ──────────────────────────────────────────────────────
function columnLetter(index) {
    let n = index + 1, s = '';
    while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); }
    return s;
}

function cleanHeader(v) {
    if (v === null || v === undefined) return '';
    const t = v instanceof Date ? v.toISOString().slice(0, 10) : String(v);
    return t.replace(/\s+/g, ' ').trim().slice(0, 120);
}

class TableBuilder {
    constructor(name, budget) {
        this.name = name;
        this.budget = budget;          // shared { cells } counter across all sheets of a file
        this.pending = [];             // rows buffered until the header is known
        this.headers = null;
        this.raw = null;               // raw values per column
        this.rowNums = [];             // source row number of each data row (as seen in Excel)
        this.rowCount = 0;
        this.truncated = false;
        this.headerRow = 1;
        this.sourceRow = 0;
    }

    push(cells, rowNumber) {
        this.sourceRow = rowNumber || this.sourceRow + 1;
        if (this.truncated) return;
        let end = cells.length;
        while (end > 0 && (cells[end - 1] === null || cells[end - 1] === undefined || cells[end - 1] === '')) end--;
        if (end === 0) return;                                    // blank row
        if (end > DATASET.MAX_COLS) end = DATASET.MAX_COLS;
        const row = end === cells.length ? cells : cells.slice(0, end);

        if (!this.headers) {
            this.pending.push({ row, at: this.sourceRow });
            if (this.pending.length >= HEADER_SCAN_ROWS) this._initHeader();
            return;
        }
        this._append(row, this.sourceRow);
    }

    _initHeader() {
        const rows = this.pending;
        this.pending = [];
        if (rows.length === 0) { this.headers = []; this.raw = []; return; }

        const filled = r => r.row.filter(v => v !== null && v !== undefined && v !== '').length;
        const widest = Math.max(...rows.map(filled));
        // Header = first wide-enough row that is mostly text (numeric year headers like 2023/2024
        // are allowed). Report titles above it have only one or two filled cells and are skipped.
        const mostlyText = r => {
            const vals = r.row.filter(v => v !== null && v !== undefined && v !== '');
            const text = vals.filter(v => typeof v === 'string').length;
            return vals.length > 0 && !vals.some(v => v instanceof Date) && text / vals.length >= 0.6;
        };
        let h = rows.findIndex(r => filled(r) >= Math.max(1, Math.ceil(widest * 0.5)) && mostlyText(r));
        let generic = false;
        if (h === -1) { h = 0; generic = true; }                  // no header at all → Column_A, Column_B…

        const headerCells = generic ? [] : rows[h].row;
        this.headerRow = generic ? 0 : rows[h].at;
        this.headers = [];
        this.raw = [];
        const width = Math.max(...rows.slice(h).map(r => r.row.length));
        for (let c = 0; c < width; c++) this._addColumn(cleanHeader(headerCells[c]));
        for (const r of rows.slice(generic ? h : h + 1)) this._append(r.row, r.at);
    }

    _addColumn(name) {
        const c = this.headers.length;
        let base = name || `Column_${columnLetter(c)}`;
        const taken = new Set(this.headers.map(x => x.toLowerCase()));
        let unique = base, k = 2;
        while (taken.has(unique.toLowerCase())) unique = `${base}_${k++}`;
        this.headers.push(unique);
        this.raw.push(new RawColumn(this.rowCount));
    }

    _append(row, at) {
        if (this.rowCount >= DATASET.MAX_ROWS_PER_SHEET || this.budget.cells + this.headers.length > DATASET.MAX_CELLS) {
            this.truncated = true;
            return;
        }
        while (row.length > this.headers.length) this._addColumn('');
        const n = this.headers.length;
        for (let c = 0; c < n; c++) {
            let v = c < row.length ? row[c] : null;
            if (typeof v === 'string') {
                if (v.length > DATASET.MAX_CELL_CHARS) v = v.slice(0, DATASET.MAX_CELL_CHARS);
                if (v.trim() === '') v = null;
            }
            this.raw[c].push(v);
        }
        this.rowNums.push(at);
        this.rowCount++;
        this.budget.cells += n;
    }

    finish() {
        if (!this.headers) this._initHeader();
        // Drop columns that are empty in every row and have no header (common in exports).
        const named = c => this.headers[c] && !/^Column_[A-Z]+$/.test(this.headers[c]);
        const kept = [];
        this.headers.forEach((name, c) => {
            if (named(c) || this.raw[c].hasValues()) kept.push(columnFromRaw(name, this.raw[c]));
            this.raw[c] = null;
        });
        this.raw = null;
        const rowNumbers = Uint32Array.from(this.rowNums);
        this.rowNums = null;
        return new Table(this.name, kept, this.rowCount, { truncated: this.truncated, headerRow: this.headerRow, rowNumbers });
    }
}

// ── XLSX ─────────────────────────────────────────────────────────────────────
/** ExcelJS cell value → primitive (string | number | boolean | Date | null). */
function cellValue(v) {
    if (v === null || v === undefined) return null;
    if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v;
    if (typeof v === 'object') {
        if ('result' in v) return cellValue(v.result);                       // formula with cached value
        if ('formula' in v || 'sharedFormula' in v) return null;              // formula, never calculated
        if (Array.isArray(v.richText)) return v.richText.map(r => r.text).join('');
        if ('text' in v) return cellValue(v.text);                            // hyperlink
        if ('error' in v) return String(v.error);
    }
    return null;
}

async function parseXlsx(input, fileName) {
    const source = typeof input === 'string' ? input : Readable.from([input]);
    const reader = new ExcelJS.stream.xlsx.WorkbookReader(source, {
        worksheets: 'emit', sharedStrings: 'cache', hyperlinks: 'ignore', styles: 'cache', entries: 'ignore'
    });

    const budget = { cells: 0 };
    const tables = [];
    let hiddenSheets = 0;

    for await (const ws of reader) {
        if (ws.state && ws.state !== 'visible') {
            hiddenSheets++;
            for await (const _ of ws) { /* drain */ }   // eslint-disable-line no-unused-vars
            continue;
        }
        if (tables.length >= DATASET.MAX_SHEETS) { for await (const _ of ws) { /* drain */ } continue; } // eslint-disable-line no-unused-vars

        const builder = new TableBuilder(ws.name || `Sheet${tables.length + 1}`, budget);
        for await (const row of ws) {
            const values = row.values || [];         // 1-indexed, may be sparse
            const cells = new Array(Math.max(0, values.length - 1));
            for (let c = 1; c < values.length; c++) cells[c - 1] = cellValue(values[c]);
            builder.push(cells, row.number);
        }
        const table = builder.finish();
        if (table.columns.length > 0) tables.push(table);
    }

    return { tables, hiddenSheets, fileName };
}

// ── CSV ──────────────────────────────────────────────────────────────────────
function detectEncoding(head) {
    if (head.length >= 2 && head[0] === 0xff && head[1] === 0xfe) return { encoding: 'utf-16le', bom: 2 };
    if (head.length >= 2 && head[0] === 0xfe && head[1] === 0xff) return { encoding: 'utf-16be', bom: 2 };
    const bom = head.length >= 3 && head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf ? 3 : 0;
    // Excel's "CSV (Comma delimited)" writes Windows-1252, not UTF-8. Check the sample is valid UTF-8.
    let sample = head.subarray(bom);
    let cut = sample.length;                                  // don't fail on a char split at the sample edge
    while (cut > 0 && cut > sample.length - 4 && (sample[cut - 1] & 0xc0) === 0x80) cut--;
    if (cut > 0 && sample[cut - 1] >= 0xc0) cut--;
    sample = sample.subarray(0, cut);
    try {
        new TextDecoder('utf-8', { fatal: true }).decode(sample);
        return { encoding: 'utf-8', bom };
    } catch {
        return { encoding: 'windows-1252', bom: 0 };
    }
}

function detectDelimiter(text) {
    const candidates = [',', ';', '\t', '|'];
    const lines = [];
    let inQ = false, start = 0;
    for (let i = 0; i < text.length && lines.length < 30; i++) {
        const ch = text[i];
        if (ch === '"') inQ = !inQ;
        else if (ch === '\n' && !inQ) { lines.push(text.slice(start, i)); start = i + 1; }
    }
    if (lines.length === 0) lines.push(text);
    let best = ',', bestScore = -1;
    for (const d of candidates) {
        const counts = lines.map(l => {
            let n = 0, q = false;
            for (const ch of l) { if (ch === '"') q = !q; else if (ch === d && !q) n++; }
            return n;
        }).filter((_, i) => i < 20);
        const first = counts[0] || 0;
        if (first === 0) continue;
        const consistent = counts.filter(n => n === first).length;
        const score = consistent * 1000 + first;
        if (score > bestScore) { bestScore = score; best = d; }
    }
    return best;
}

/** Incremental RFC-4180 parser: feed() text chunks, get rows via onRow. */
class CsvParser {
    constructor(delimiter, onRow) {
        this.d = delimiter;
        this.onRow = onRow;
        this.field = '';
        this.row = [];
        this.inQuotes = false;
        this.quotePending = false;   // saw a quote inside quotes; next char decides
        this.lastWasCR = false;
    }

    feed(text) {
        const d = this.d;
        for (let i = 0; i < text.length; i++) {
            const ch = text[i];
            if (this.lastWasCR) { this.lastWasCR = false; if (ch === '\n') continue; }
            if (this.inQuotes) {
                if (this.quotePending) {
                    this.quotePending = false;
                    if (ch === '"') { this.field += '"'; continue; }
                    this.inQuotes = false;     // closing quote; fall through to handle ch normally
                } else if (ch === '"') { this.quotePending = true; continue; }
                else { this.field += ch; continue; }
            }
            if (ch === '"' && this.field === '') { this.inQuotes = true; continue; }
            if (ch === d) { this.row.push(this.field); this.field = ''; continue; }
            if (ch === '\n' || ch === '\r') {
                if (ch === '\r') this.lastWasCR = true;
                this.row.push(this.field); this.field = '';
                this.onRow(this.row); this.row = [];
                continue;
            }
            this.field += ch;
        }
    }

    end() {
        if (this.quotePending) { this.quotePending = false; this.inQuotes = false; }
        if (this.field !== '' || this.row.length > 0) {
            this.row.push(this.field);
            this.onRow(this.row);
        }
        this.row = []; this.field = '';
    }
}

async function readHead(input, bytes) {
    if (Buffer.isBuffer(input)) return input.subarray(0, bytes);
    const fh = await fs.promises.open(input, 'r');
    try {
        const buf = Buffer.alloc(bytes);
        const { bytesRead } = await fh.read(buf, 0, bytes, 0);
        return buf.subarray(0, bytesRead);
    } finally {
        await fh.close();
    }
}

async function parseCsv(input, fileName) {
    const head = await readHead(input, 1024 * 1024);
    const { encoding, bom } = detectEncoding(head);

    const decoder = encoding === 'utf-8' || encoding === 'utf-16le'
        ? new StringDecoder(encoding === 'utf-8' ? 'utf8' : 'utf16le')
        : null;
    const textDecoder = decoder ? null : new TextDecoder(encoding === 'utf-16be' ? 'utf-16be' : 'windows-1252');
    const decode = (chunk, last = false) => (decoder
        ? (last ? decoder.end(chunk) : decoder.write(chunk))
        : textDecoder.decode(chunk, { stream: !last }));

    const name = path.basename(fileName || 'data.csv').replace(/\.csv$/i, '') || 'Data';
    const builder = new TableBuilder(name.slice(0, 31), { cells: 0 });
    let parser = null;
    let pendingText = '';

    const onText = text => {
        if (!parser) {
            pendingText += text;
            if (pendingText.length < 64 * 1024) return;
            parser = new CsvParser(detectDelimiter(pendingText), r => builder.push(r));
            parser.feed(pendingText);
            pendingText = '';
            return;
        }
        parser.feed(text);
    };

    const stream = Buffer.isBuffer(input)
        ? Readable.from([input.subarray(bom)])
        : fs.createReadStream(input, { start: bom, highWaterMark: 1024 * 1024 });

    for await (const chunk of stream) onText(decode(chunk));
    onText(decode(Buffer.alloc(0), true));
    if (!parser) {
        parser = new CsvParser(detectDelimiter(pendingText), r => builder.push(r));
        parser.feed(pendingText);
    }
    parser.end();

    const table = builder.finish();
    return { tables: table.columns.length ? [table] : [], hiddenSheets: 0, fileName, delimiter: parser.d, encoding };
}

/**
 * @param {string|Buffer} input  path to the uploaded temp file, or its bytes
 * @param {'xlsx'|'csv'} kind
 */
async function parseTabular(input, kind, fileName) {
    const result = kind === 'xlsx' ? await parseXlsx(input, fileName) : await parseCsv(input, fileName);
    if (result.tables.length === 0 || result.tables.every(t => t.rowCount === 0 && t.columns.length === 0)) {
        throw new AppError(422, 'No data found in this spreadsheet. It is empty, or every sheet in it is hidden.');
    }
    return result;
}

module.exports = { parseTabular, CsvParser, detectDelimiter, detectEncoding, TableBuilder, cellValue };
