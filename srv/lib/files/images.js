'use strict';
/**
 * Images attached to chat messages (screenshots of SAP GUI dumps, error
 * popups, diagrams…). Stored per user in the DB; the upload returns a
 * `[[image:<uuid>]]` marker that travels in the attachment text exactly like
 * the dataset marker, and the providers send the image to the model as vision input.
 */
const crypto = require('crypto');
const { AppError } = require('../utils/errors');

const T_IMAGES = 'sap.aigateway.ChatImages';
const MAX_IMAGE_BYTES = 3_750_000;            // AWS Bedrock (GenAI Hub Claude) per-image limit; the browser downsizes first
const MAX_IMAGES_PER_REQUEST = 5;
const TTL_DAYS = 30;
const IMAGE_MIME = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };
const MARKER_RE = /\[\[image:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\]\]/gi;

const cds = () => require('@sap/cds');
const cache = new Map();                      // id → { userId, mimeType, base64, fileName }
const CACHE_MAX = 50;

/** Detect an image kind from magic bytes; null when not an image we accept. */
function sniffImage(head) {
    if (head.length >= 8 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) return 'png';
    if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'jpeg';
    if (head.length >= 6 && head.subarray(0, 4).toString('ascii') === 'GIF8') return 'gif';
    if (head.length >= 12 && head.subarray(0, 4).toString('ascii') === 'RIFF' && head.subarray(8, 12).toString('ascii') === 'WEBP') return 'webp';
    return null;
}

async function toBuffer(v) {
    if (!v) return null;
    if (Buffer.isBuffer(v)) return v;
    if (v instanceof Uint8Array) return Buffer.from(v);
    if (typeof v === 'string') return Buffer.from(v, 'base64');
    const parts = [];
    for await (const c of v) parts.push(Buffer.from(c));
    return Buffer.concat(parts);
}

async function saveImage({ userId, fileName, kind, buffer }) {
    if (buffer.length > MAX_IMAGE_BYTES) {
        throw new AppError(413, `Image is ${(buffer.length / 1048576).toFixed(1)} MB — the limit is 3.75 MB. Use a smaller screenshot.`);
    }
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const { INSERT } = cds().ql;
    await cds().run(INSERT.into(T_IMAGES).entries({
        ID: id, userId, fileName: String(fileName || 'image').slice(0, 255), mimeType: IMAGE_MIME[kind],
        sizeBytes: buffer.length, content: buffer,
        expiresAt: new Date(Date.now() + TTL_DAYS * 86_400_000).toISOString(),
        createdAt: now, createdBy: userId, modifiedAt: now, modifiedBy: userId
    }));
    remember(id, { userId, mimeType: IMAGE_MIME[kind], base64: buffer.toString('base64'), fileName });
    return { id, mimeType: IMAGE_MIME[kind] };
}

function remember(id, entry) {
    cache.delete(id);
    cache.set(id, entry);
    while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
}

function findImageIds(text) {
    if (!text || typeof text !== 'string') return [];
    const ids = [];
    for (const m of text.matchAll(MARKER_RE)) { const id = m[1].toLowerCase(); if (!ids.includes(id)) ids.push(id); }
    return ids.slice(-MAX_IMAGES_PER_REQUEST);
}

/** Images the user owns, for the given ids (missing/expired/foreign ones are skipped). */
async function loadImages(ids, userId) {
    const out = [];
    for (const id of ids) {
        let e = cache.get(id);
        if (!e) {
            try {
                const { SELECT } = cds().ql;
                const row = await cds().run(SELECT.one.from(T_IMAGES).columns('ID', 'userId', 'mimeType', 'fileName', 'content', 'expiresAt').where({ ID: id, userId }));
                if (!row || (row.expiresAt && new Date(row.expiresAt) < new Date())) continue;
                e = { userId: row.userId, mimeType: row.mimeType, base64: (await toBuffer(row.content)).toString('base64'), fileName: row.fileName };
                remember(id, e);
            } catch (err) {
                console.warn(`[Images] could not load ${id}: ${err?.message}`);
                continue;
            }
        }
        if (e.userId === userId) out.push({ id, mimeType: e.mimeType, base64: e.base64, fileName: e.fileName });
    }
    return out;
}

async function purgeExpiredImages() {
    const { DELETE } = cds().ql;
    await cds().run(DELETE.from(T_IMAGES).where({ expiresAt: { '<': new Date().toISOString() } }));
}

module.exports = { sniffImage, saveImage, loadImages, findImageIds, purgeExpiredImages, IMAGE_MIME, MAX_IMAGE_BYTES };
