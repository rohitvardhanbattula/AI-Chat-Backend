'use strict';
const fs       = require('fs');
const pdfParse = require('pdf-parse');
const mammoth  = require('mammoth');
const { AppError } = require('../utils/errors');
const {
    MAX_EXTRACTED_CHARS, EXTRACT_TIMEOUT_MS, MAX_PDF_PAGES, DATASET
} = require('../utils/constants');
const { resolveFileKind, unsupportedTypeError, assertContentMatchesKind, isImageKind } = require('./file-types');
const { saveImage, sniffImage } = require('./images');
const { extractXlsx, extractCsv } = require('./spreadsheet-extractor');
const { scanPII } = require('./pii');
const { parseTabular } = require('../data/parser');
const { buildDatasetText } = require('../data/profile');
const datasetStore = require('../data/store');

const READ_FAILED_MESSAGE =
    'Could not read this file. It may be corrupted, password-protected or in an unsupported format.';
const EMPTY_MESSAGE =
    'No readable text was found in this file. Scanned or image-only documents are not supported.';

function withTimeout(promise, ms) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new AppError(408, 'Reading the file took too long. Try a smaller file.')), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// ── Per-format readers: each returns { text, meta } ───────────────────────────
async function readPdf(buffer) {
    const data = await pdfParse(buffer, { max: MAX_PDF_PAGES });
    return { text: data.text, meta: { pages: data.numpages } };
}

async function readDocx(buffer) {
    const { value } = await mammoth.extractRawText({ buffer });
    return { text: value, meta: {} };
}

/**
 * Spreadsheets: parse EVERY row into a server-side dataset, and give the model
 * either the full data (small files) or a profile + sample (large files) plus
 * the dataset_* tools. Falls back to the old first-N-rows text extraction if
 * the dataset could not be stored (e.g. DB tables not deployed yet).
 */
async function readSpreadsheet(kind, source, fileName, userId) {
    const parsed = await parseTabular(source, kind, fileName);
    const sheets = parsed.tables.map(t => ({ name: t.name, rows: t.rowCount, columns: t.columns.length, truncated: t.truncated }));
    const truncated = parsed.tables.some(t => t.truncated);

    let ds;
    try {
        ds = await datasetStore.saveNew({ userId, fileName, kind, tables: parsed.tables, meta: { hiddenSheets: parsed.hiddenSheets } });
    } catch (err) {
        console.error(`[DocumentExtractor] dataset store unavailable, falling back to text extraction | error="${err?.message}"`);
        const buffer = Buffer.isBuffer(source) ? source : await fs.promises.readFile(source);
        const legacy = kind === 'xlsx' ? await extractXlsx(buffer, fileName) : extractCsv(buffer, fileName);
        return { text: legacy.text, meta: legacy.meta };
    }

    const { text, inline } = buildDatasetText(ds);
    return {
        text,
        meta: {
            sheets, hiddenSheets: parsed.hiddenSheets, truncated,
            dataset: {
                id: ds.id,
                rows: sheets.reduce((n, s) => n + s.rows, 0),
                columns: sheets.reduce((n, s) => Math.max(n, s.columns), 0),
                inline,
                expiresInDays: DATASET.TTL_DAYS
            }
        }
    };
}

function normaliseText(text) {
    return (text || '')
        .replace(/\0/g, '')
        .replace(/\n{3,}/g, '\n\n')
        .replace(/[ \t]+/g, ' ')
        .trim();
}

/** Cut to the character budget on a line boundary so a table row is never split mid-cell. */
function capLength(text) {
    if (text.length <= MAX_EXTRACTED_CHARS) return { text, truncated: false };
    const marker = `\n\n[DOCUMENT TRUNCATED — file is larger than the ${MAX_EXTRACTED_CHARS.toLocaleString('en-US')} character limit]`;
    const budget = MAX_EXTRACTED_CHARS - marker.length;   // keep the marker inside the limit applied downstream
    const cut    = text.lastIndexOf('\n', budget);
    return { text: text.slice(0, cut > 0 ? cut : budget) + marker, truncated: true };
}

async function readHead(file, bytes = 8192) {
    if (file.buffer) return file.buffer.subarray(0, bytes);
    const fh = await fs.promises.open(file.path, 'r');
    try {
        const buf = Buffer.alloc(bytes);
        const { bytesRead } = await fh.read(buf, 0, bytes, 0);
        return buf.subarray(0, bytesRead);
    } finally { await fh.close(); }
}

/**
 * Turn an uploaded file into model-ready text plus a PII review list.
 *
 * @param {{ path?: string, buffer?: Buffer, originalname: string, mimetype: string }} file
 *        multer file (disk storage → path, memory storage → buffer)
 * @param {{ userId?: string }} [opts]  owner of the dataset created for spreadsheets
 * @returns {Promise<{ text: string, piiList: Array, piiOverflow: number, meta: object }>}
 * @throws {AppError} with a user-safe message for every expected failure
 */
async function extractDocument(file, { userId } = {}) {
    const kind = resolveFileKind(file.originalname, file.mimetype);
    if (!kind) throw unsupportedTypeError(file.originalname);
    assertContentMatchesKind(kind, await readHead(file));

    const started = Date.now();

    // Images: stored for vision input; the text is just a marker the providers resolve.
    if (isImageKind(kind)) {
        if (!userId) throw new AppError(401, 'Authentication required.');
        const buffer = file.buffer || await fs.promises.readFile(file.path);
        const actual = sniffImage(buffer) || kind;               // trust the bytes, not the extension
        const img = await saveImage({ userId, fileName: file.originalname, kind: actual, buffer });
        console.log(`[DocumentExtractor] image | file="${file.originalname}" bytes=${buffer.length} id=${img.id} ms=${Date.now() - started}`);
        return {
            text: `[[image:${img.id}]] Image attached: "${String(file.originalname).replace(/"/g, '')}" (the image itself is provided to you directly).`,
            piiList: [], piiOverflow: 0,
            meta: { kind: 'image', chars: 0, truncated: false, image: { id: img.id, mimeType: img.mimeType } }
        };
    }

    const tabular = kind === 'xlsx' || kind === 'csv';
    let raw;
    try {
        if (tabular) {
            if (!userId) throw new AppError(401, 'Authentication required.');
            raw = await withTimeout(readSpreadsheet(kind, file.path || file.buffer, file.originalname, userId), DATASET.PARSE_TIMEOUT_MS);
        } else {
            const buffer = file.buffer || await fs.promises.readFile(file.path);
            raw = await withTimeout(kind === 'pdf' ? readPdf(buffer) : readDocx(buffer), EXTRACT_TIMEOUT_MS);
        }
    } catch (err) {
        if (err instanceof AppError) throw err;
        console.error(`[DocumentExtractor] parse failed | kind=${kind} file="${file.originalname}" error="${err?.message}"`);
        throw new AppError(422, READ_FAILED_MESSAGE);
    }

    // Dataset text is already compact and must keep its table layout / marker line intact.
    const normalised = raw.meta?.dataset ? raw.text.trim() : normaliseText(raw.text);
    if (!normalised) throw new AppError(422, EMPTY_MESSAGE);

    const capped  = capLength(normalised);
    const scanned = scanPII(capped.text, { tabular });

    const meta = {
        kind,
        chars: scanned.text.length,
        ...raw.meta,
        truncated: capped.truncated || !!raw.meta?.truncated
    };

    console.log(
        `[DocumentExtractor] ok | kind=${kind} file="${file.originalname}" bytes=${file.size ?? file.buffer?.length} ` +
        `chars=${meta.chars} truncated=${meta.truncated} dataset=${meta.dataset?.id || '-'} rows=${meta.dataset?.rows ?? '-'} ` +
        `pii=${scanned.piiList.length} piiOverflow=${scanned.piiOverflow} ms=${Date.now() - started}`
    );

    return { text: scanned.text, piiList: scanned.piiList, piiOverflow: scanned.piiOverflow, meta };
}

module.exports = { extractDocument };
