'use strict';
/**
 * Dataset persistence.
 *
 *  - Datasets are serialised to a compact binary format (typed arrays + string
 *    dictionaries), gzipped, and stored as a LargeBinary in the app's own DB
 *    (HANA in production, SQLite locally) — so they survive restarts and work
 *    on every app instance, not just the one that received the upload.
 *  - An in-memory LRU cache (DATASET.CACHE_MB) keeps hot datasets ready;
 *    anything evicted is transparently reloaded from the DB.
 *  - Every read checks ownership: a dataset id belonging to another user is
 *    indistinguishable from one that does not exist.
 */
const zlib = require('zlib');
const { promisify } = require('util');
const crypto = require('crypto');
const { AppError } = require('../utils/errors');
const { DATASET } = require('../utils/constants');
const { Column, Table } = require('./table');

const gzip   = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

const T_DATASETS = 'sap.aigateway.Datasets';
const T_FILES    = 'sap.aigateway.DatasetFiles';

const FORMAT_MAGIC = 'DSET1';
const NOT_FOUND = 'This dataset is no longer available (it expired or was removed). Please attach the file again.';

const cds = () => require('@sap/cds');   // lazy: keeps the pure data modules testable without CAP

// ── Serialisation ────────────────────────────────────────────────────────────
function serialiseTables(tables) {
    const buffers = [];
    let offset = 0;
    const put = typed => {
        const b = Buffer.from(typed.buffer, typed.byteOffset, typed.byteLength);
        const pad = (8 - (offset % 8)) % 8;                   // keep Float64 views aligned
        if (pad) { buffers.push(Buffer.alloc(pad)); offset += pad; }
        buffers.push(b);
        const at = offset;
        offset += b.length;
        return [at, b.length];
    };
    const header = {
        magic: FORMAT_MAGIC,
        tables: tables.map(t => ({
            name: t.name, rowCount: t.rowCount, truncated: t.truncated, headerRow: t.headerRow,
            rowNumbers: t.rowNumbers ? put(t.rowNumbers) : undefined,
            columns: t.columns.map(c => ({
                name: c.name, type: c.type, derived: !!c.derived, expression: c.expression,
                data: c.data ? put(c.data) : undefined,
                codes: c.codes ? put(c.codes) : undefined,
                dict: c.dict
            }))
        }))
    };
    const head = Buffer.from(JSON.stringify(header), 'utf8');
    const len = Buffer.alloc(4);
    len.writeUInt32LE(head.length, 0);
    return Buffer.concat([len, head, ...buffers]);
}

function deserialiseTables(buf) {
    const headLen = buf.readUInt32LE(0);
    const header = JSON.parse(buf.subarray(4, 4 + headLen).toString('utf8'));
    if (header.magic !== FORMAT_MAGIC) throw new Error('Unknown dataset format');
    const body = buf.subarray(4 + headLen);
    const view = (Ctor, [at, len]) => {
        const copy = new ArrayBuffer(len);                    // copy → guaranteed alignment
        new Uint8Array(copy).set(body.subarray(at, at + len));
        return new Ctor(copy);
    };
    return header.tables.map(t => new Table(t.name, t.columns.map(c => {
        const col = Object.create(Column.prototype);
        Object.assign(col, { name: c.name, type: c.type, derived: c.derived, expression: c.expression, length: t.rowCount, _index: null });
        if (c.type === 'number' || c.type === 'date') col.data = view(Float64Array, c.data);
        else if (c.type === 'boolean') col.data = view(Uint8Array, c.data);
        else { col.codes = view(Uint32Array, c.codes); col.dict = c.dict; }
        return col;
    }), t.rowCount, { truncated: t.truncated, headerRow: t.headerRow, rowNumbers: t.rowNumbers ? view(Uint32Array, t.rowNumbers) : null }));
}

async function toBuffer(v) {
    if (!v) return null;
    if (Buffer.isBuffer(v)) return v;
    if (v instanceof Uint8Array) return Buffer.from(v);
    if (typeof v === 'string') return Buffer.from(v, 'base64');
    if (typeof v[Symbol.asyncIterator] === 'function') {          // CAP returns LargeBinary as a stream
        const parts = [];
        for await (const chunk of v) parts.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        return Buffer.concat(parts);
    }
    throw new Error('Unsupported binary value from DB');
}

// ── LRU cache ────────────────────────────────────────────────────────────────
class Dataset {
    constructor({ id, userId, fileName, kind, tables, createdAt, meta }) {
        Object.assign(this, { id, userId, fileName, kind, tables, createdAt, meta: meta || {} });
        this.version = 0;
    }

    table(name) {
        if (name === undefined || name === null || name === '') {
            // default: the largest sheet
            return this.tables.reduce((best, t) => (t.rowCount > best.rowCount ? t : best), this.tables[0]);
        }
        const lower = String(name).toLowerCase().trim();
        const t = this.tables.find(x => x.name === name) || this.tables.find(x => x.name.toLowerCase().trim() === lower);
        if (!t) throw new AppError(400, `Unknown sheet "${name}". Sheets: ${this.tables.map(x => `"${x.name}"`).join(', ')}`);
        return t;
    }

    estimateBytes() { return this.tables.reduce((b, t) => b + t.estimateBytes(), 0); }
}

const cache = new Map();          // id → { ds, bytes }
let cachedBytes = 0;
const loading = new Map();        // id → Promise (dedupe concurrent loads)

function cachePut(ds) {
    cacheDrop(ds.id);
    const bytes = ds.estimateBytes();
    cache.set(ds.id, { ds, bytes });
    cachedBytes += bytes;
    const budget = DATASET.CACHE_MB * 1024 * 1024;
    for (const [id, entry] of cache) {                         // Map iterates oldest first
        if (cachedBytes <= budget || cache.size <= 1) break;
        if (id === ds.id) continue;
        cache.delete(id);
        cachedBytes -= entry.bytes;
    }
}

function cacheDrop(id) {
    const e = cache.get(id);
    if (e) { cache.delete(id); cachedBytes -= e.bytes; }
}

function cacheTouch(id) {
    const e = cache.get(id);
    if (e) { cache.delete(id); cache.set(id, e); }
    return e?.ds;
}

// ── Public API ───────────────────────────────────────────────────────────────
const expiry = () => new Date(Date.now() + DATASET.TTL_DAYS * 86_400_000).toISOString();

async function saveNew({ userId, fileName, kind, tables, meta }) {
    const id = crypto.randomUUID();
    const ds = new Dataset({ id, userId, fileName, kind, tables, createdAt: new Date().toISOString(), meta });
    const content = await gzip(serialiseTables(tables), { level: 6 });
    const now = new Date().toISOString();
    await INSERT_ROW(T_DATASETS, {
        ID: id, userId, fileName: String(fileName).slice(0, 255), kind,
        sheetCount: tables.length,
        rowCount: tables.reduce((n, t) => n + t.rowCount, 0),
        sizeBytes: content.length,
        content, expiresAt: expiry(),
        createdAt: now, createdBy: userId, modifiedAt: now, modifiedBy: userId
    });
    cachePut(ds);
    enforceUserQuota(userId).catch(err => console.warn('[DatasetStore] quota cleanup failed:', err?.message));
    console.log(`[DatasetStore] saved | id=${id} user=${userId} sheets=${tables.length} ` +
        `rows=${tables.reduce((n, t) => n + t.rowCount, 0)} gz=${(content.length / 1048576).toFixed(1)}MB ` +
        `mem=${(ds.estimateBytes() / 1048576).toFixed(1)}MB`);
    return ds;
}

async function INSERT_ROW(entity, row) {
    const { INSERT } = cds().ql;
    await cds().run(INSERT.into(entity).entries(row));
}

/** Load a dataset the user owns, from cache or DB. Throws a user-safe 404 otherwise. */
async function get(id, userId) {
    if (!id || !userId) throw new AppError(404, NOT_FOUND);
    const hit = cacheTouch(id);
    if (hit) {
        if (hit.userId !== userId) throw new AppError(404, NOT_FOUND);
        return hit;
    }
    if (!loading.has(id)) {
        loading.set(id, (async () => {
            const { SELECT } = cds().ql;
            const row = await cds().run(
                SELECT.one.from(T_DATASETS)
                    .columns('ID', 'userId', 'fileName', 'kind', 'content', 'expiresAt', 'createdAt')
                    .where({ ID: id })
            );
            if (!row) return null;
            if (row.expiresAt && new Date(row.expiresAt) < new Date()) return null;
            const started = Date.now();
            const tables = deserialiseTables(await gunzip(await toBuffer(row.content)));
            const ds = new Dataset({ id: row.ID, userId: row.userId, fileName: row.fileName, kind: row.kind, tables, createdAt: row.createdAt });
            cachePut(ds);
            console.log(`[DatasetStore] loaded from DB | id=${id} ms=${Date.now() - started}`);
            return ds;
        })().finally(() => loading.delete(id)));
    }
    const ds = await loading.get(id);
    if (!ds || ds.userId !== userId) throw new AppError(404, NOT_FOUND);
    return ds;
}

/** Persist a changed dataset (e.g. after a derived or AI-generated column was added). */
async function update(ds) {
    ds.version++;
    const version = ds.version;
    const content = await gzip(serialiseTables(ds.tables), { level: 6 });
    if (version !== ds.version) return;                         // a newer update already queued
    const { UPDATE } = cds().ql;
    await cds().run(UPDATE(T_DATASETS).set({
        content, sizeBytes: content.length, expiresAt: expiry(),
        modifiedAt: new Date().toISOString(), modifiedBy: ds.userId
    }).where({ ID: ds.id, userId: ds.userId }));
    cachePut(ds);
}

async function enforceUserQuota(userId) {
    const { SELECT, DELETE } = cds().ql;
    const rows = await cds().run(SELECT.from(T_DATASETS).columns('ID').where({ userId }).orderBy('createdAt desc'));
    const extra = rows.slice(DATASET.MAX_PER_USER).map(r => r.ID);
    if (extra.length === 0) return;
    await cds().run(DELETE.from(T_DATASETS).where({ ID: { in: extra } }));
    await cds().run(DELETE.from(T_FILES).where({ dataset_ID: { in: extra } }));
    extra.forEach(cacheDrop);
    console.log(`[DatasetStore] quota: removed ${extra.length} oldest dataset(s) for user=${userId}`);
}

// ── Generated files (exports) ────────────────────────────────────────────────
async function saveFile({ datasetId, userId, fileName, mimeType, buffer }) {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    await INSERT_ROW(T_FILES, {
        ID: id, dataset_ID: datasetId, userId,
        fileName: String(fileName).slice(0, 255), mimeType, sizeBytes: buffer.length,
        content: buffer,
        expiresAt: new Date(Date.now() + DATASET.EXPORT_TTL_HOURS * 3_600_000).toISOString(),
        createdAt: now, createdBy: userId, modifiedAt: now, modifiedBy: userId
    });
    return id;
}

async function getFile(id, userId) {
    const { SELECT } = cds().ql;
    const row = await cds().run(SELECT.one.from(T_FILES).columns('ID', 'userId', 'fileName', 'mimeType', 'content', 'expiresAt').where({ ID: id, userId }));
    if (!row || (row.expiresAt && new Date(row.expiresAt) < new Date())) {
        throw new AppError(404, 'This download has expired. Ask the assistant to export it again.');
    }
    return { fileName: row.fileName, mimeType: row.mimeType, buffer: await toBuffer(row.content) };
}

// ── Housekeeping ─────────────────────────────────────────────────────────────
async function purgeExpired() {
    const { SELECT, DELETE } = cds().ql;
    const now = new Date().toISOString();
    const expired = await cds().run(SELECT.from(T_DATASETS).columns('ID').where({ expiresAt: { '<': now } }));
    if (expired.length) {
        const ids = expired.map(r => r.ID);
        await cds().run(DELETE.from(T_FILES).where({ dataset_ID: { in: ids } }));
        await cds().run(DELETE.from(T_DATASETS).where({ ID: { in: ids } }));
        ids.forEach(cacheDrop);
    }
    await cds().run(DELETE.from(T_FILES).where({ expiresAt: { '<': now } }));
    if (expired.length) console.log(`[DatasetStore] purged ${expired.length} expired dataset(s)`);
}

let housekeeping = null;
function startHousekeeping() {
    if (housekeeping) return;
    housekeeping = setInterval(() => {
        purgeExpired().catch(err => console.error('[DatasetStore] purgeExpired failed:', err?.message));
    }, 60 * 60 * 1000);
    housekeeping.unref?.();
}

module.exports = {
    saveNew, get, update, evict: cacheDrop, saveFile, getFile, purgeExpired, startHousekeeping,
    serialiseTables, deserialiseTables, Dataset, NOT_FOUND
};
