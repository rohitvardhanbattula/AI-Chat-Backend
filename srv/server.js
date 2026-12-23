'use strict';
const os         = require('os');
const fs         = require('fs');
const path       = require('path');
const crypto     = require('crypto');
const cds        = require('@sap/cds');
const cors       = require('cors');
const express    = require('express');
const multer     = require('multer');
const rateLimit  = require('express-rate-limit');
const { ipKeyGenerator } = rateLimit;
const { requireAuth }     = require('./lib/auth/middleware');
const { MAX_FILE_SIZE_BYTES, DATASET } = require('./lib/utils/constants');
const { AppError, toClientMessage } = require('./lib/utils/errors');
const { parseChatRequest } = require('./lib/utils/validation');
const { resolveFileKind, unsupportedTypeError } = require('./lib/files/file-types');
const { extractDocument } = require('./lib/files/document-extractor');
const datasetStore = require('./lib/data/store');
const { isUuid } = require('./lib/utils/validation');

const IS_PROD    = process.env.NODE_ENV === 'production';
const BODY_LIMIT = process.env.BODY_LIMIT || '5mb';   // a prompt (50k) + spec (200k) + history is well under 1 MB

// ── Multer ────────────────────────────────────────────────────────────────────
// Disk storage: a 100 MB workbook is streamed to a temp file and parsed from
// there instead of being held in memory as one Buffer per concurrent upload.
const UPLOAD_DIR = path.join(os.tmpdir(), 'ai-chat-uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const upload = multer({
    storage: multer.diskStorage({
        destination: UPLOAD_DIR,
        filename: (_req, _file, cb) => cb(null, crypto.randomUUID())   // never trust the client's file name on disk
    }),
    limits: { fileSize: MAX_FILE_SIZE_BYTES, files: 1 },
    fileFilter(_req, file, cb) {
        resolveFileKind(file.originalname, file.mimetype)
            ? cb(null, true)
            : cb(unsupportedTypeError(file.originalname));
    }
});

/**
 * multer reports its own failures (wrong type, too big, malformed form) through
 * next(err), which would otherwise fall through to the generic 500 handler.
 * Translate them into the 4xx the client can act on.
 */
function handleUpload(req, res, next) {
    upload.single('file')(req, res, err => {
        if (!err) return next();
        if (err instanceof AppError) return res.status(err.statusCode).json({ error: err.message });
        if (err instanceof multer.MulterError) {
            if (err.code === 'LIMIT_FILE_SIZE') {
                return res.status(413).json({ error: `File exceeds the ${MAX_FILE_SIZE_BYTES / 1024 / 1024} MB limit.` });
            }
            return res.status(400).json({ error: 'Invalid upload. Send a single file in the "file" field.' });
        }
        return next(err);
    });
}

// ── Rate limiters ─────────────────────────────────────────────────────────────
// Keyed by authenticated user (falling back to IP). Behind the approuter every
// request can arrive from the same proxy IP, so an IP-only key would make the
// whole organisation share one bucket.
function makeRateLimiter(max, windowMs = 60_000) {
    return rateLimit({
        windowMs, max,
        standardHeaders: true, legacyHeaders: false,
        keyGenerator: req => req.user?.userId || ipKeyGenerator(req.ip),
        handler(req, res) {
            console.warn(`[RateLimit] 429 path=${req.path} user=${req.user?.userId || 'anon'}`);
            res.status(429).json({ error: 'Too many requests. Please slow down.' });
        }
    });
}

const uploadLimiter = makeRateLimiter(10);
const streamLimiter = makeRateLimiter(30);

// ── SSE helpers ───────────────────────────────────────────────────────────────
const HEARTBEAT_MS = 15_000;

function initSSE(req, res) {
    res.setHeader('Content-Type',      'text/event-stream');
    res.setHeader('Cache-Control',     'no-cache, no-transform');
    res.setHeader('Connection',        'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof req.setTimeout === 'function') req.setTimeout(600_000);
    if (typeof res.setTimeout === 'function') res.setTimeout(600_000);
    res.flushHeaders();
}

function sendSSE(res, payload) {
    if (!res.writableEnded && !res.destroyed) res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

/**
 * Shared lifecycle for both streaming endpoints:
 * validate → open the stream → run the work → always close it, with
 * user-safe error text and no leaked timers if the browser disconnects.
 */
async function runStream(req, res, tag, { requireSession }, work) {
    let params;
    try {
        params = parseChatRequest(req.body, { requireSession });
    } catch (err) {
        return res.status(err.statusCode || 400).json({ error: toClientMessage(err) });
    }

    // Admin portal switches: maintenance mode and models switched off.
    const adminConfig = require('./lib/admin/config');
    const paused = adminConfig.maintenance();
    if (paused) return res.status(503).json({ error: paused.message, code: 'maintenance' });
    if (adminConfig.isModelDisabled(params.modelId)) {
        return res.status(503).json({ error: 'This model is temporarily switched off by your administrator. Please choose another model.', code: 'model-off' });
    }

    // Optional daily quota (DAILY_TOKEN_QUOTA); off by default.
    try {
        await require('./lib/usage/usage').checkQuota(req.user?.userId);
    } catch (err) {
        return res.status(err.statusCode || 429).json({ error: toClientMessage(err) });
    }

    initSSE(req, res);
    sendSSE(res, { status: 'thinking' });

    const startedAt = Date.now();
    let clientGone = false;
    const heartbeat = setInterval(() => { if (!res.writableEnded && !res.destroyed) res.write(': hb\n\n'); }, HEARTBEAT_MS);
    res.on('close', () => {
        clearInterval(heartbeat);
        if (!res.writableEnded) {
            clientGone = true;
            console.warn(`[${tag}] client disconnected before completion | user=${req.user?.userId} after=${Date.now() - startedAt}ms`);
        }
    });

    console.log(`[${tag}] start | user=${req.user?.userId} model=${params.modelId} category=${params.category || '-'} ` +
        `promptChars=${params.prompt.length} specChars=${params.extractedText?.length || 0}` +
        `${params.regenerate ? ' regenerate' : ''}${params.editMessageId ? ' edit' : ''}${params.webSearch ? ' web' : ''}`);

    try {
        const srv = await cds.connect.to('AIService');
        await work(srv, params,
            chunk => { if (chunk) sendSSE(res, { status: 'chunk', content: chunk }); },
            () => sendSSE(res, { status: 'reset' }),
            step => sendSSE(res, { status: 'step', step }));
        sendSSE(res, { status: 'done' });
        console.log(`[${tag}] done | user=${req.user?.userId} ms=${Date.now() - startedAt} clientGone=${clientGone}`);
    } catch (err) {
        console.error(`[${tag}] failed | user=${req.user?.userId} model=${params.modelId} error="${err?.message}"`);
        sendSSE(res, { status: 'error', message: toClientMessage(err) });
    } finally {
        clearInterval(heartbeat);
        if (!res.writableEnded) res.end();
    }
}

// ── Bootstrap ─────────────────────────────────────────────────────────────────
cds.on('bootstrap', app => {
    app.set('trust proxy', 1);

    // The UI only calls actions; OData $batch would bundle entity requests and is not used.
    app.all(/^\/odata\/v4\/ai\/\$batch/, (_req, res) => res.status(403).json({ error: 'Not available.' }));

    // CORS: the UI is served through the approuter (same origin), so cross-origin
    // access is normally not needed. Set CORS_ORIGINS="https://a.example,https://b.example"
    // to lock this down; without it the previous open behaviour is kept.
    const corsOrigins = (process.env.CORS_ORIGINS || '').split(',').map(o => o.trim()).filter(Boolean);
    if (corsOrigins.length) {
        app.use(cors({ origin: corsOrigins }));
    } else {
        if (IS_PROD) console.warn('[Server] CORS_ORIGINS is not set — allowing all origins. Set it to restrict access.');
        app.use(cors());
    }

    app.use(express.json({ limit: BODY_LIMIT }));

    // Security headers
    app.use((_req, res, next) => {
        res.setHeader('X-Content-Type-Options',  'nosniff');
        res.setHeader('X-Frame-Options',          'DENY');
        res.setHeader('X-XSS-Protection',         '1; mode=block');
        res.setHeader('Referrer-Policy',          'strict-origin-when-cross-origin');
        res.setHeader('Permissions-Policy',       'geolocation=(), microphone=(), camera=()');
        if (IS_PROD) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
        next();
    });

    // ── Document upload (JWT protected) ───────────────────────────────────────
    // Accepts PDF, DOCX, XLSX and CSV. Returns { text, piiList, piiOverflow, meta }.
    // Spreadsheets (any size) are parsed into a server-side dataset; the response
    // text then carries a profile and a [[dataset:<id>]] marker for the tools.
    app.post('/odata/uploadDoc',
        requireAuth,
        uploadLimiter,
        (req, res, next) => {
            // Large workbooks take a while to upload and parse.
            const ms = DATASET.PARSE_TIMEOUT_MS + 120_000;
            if (typeof req.setTimeout === 'function') req.setTimeout(ms);
            if (typeof res.setTimeout === 'function') res.setTimeout(ms);
            next();
        },
        handleUpload,
        async (req, res) => {
            if (!req.file) return res.status(400).json({ error: 'No file uploaded.' });
            console.log(`[uploadDoc] received | user=${req.user?.userId} file="${req.file.originalname}" ` +
                `mime=${req.file.mimetype} bytes=${req.file.size}`);
            try {
                res.json(await extractDocument(req.file, { userId: req.user?.userId }));
            } catch (err) {
                if (err instanceof AppError) {
                    console.warn(`[uploadDoc] rejected | user=${req.user?.userId} status=${err.statusCode} reason="${err.message}"`);
                    return res.status(err.statusCode).json({ error: err.message });
                }
                console.error('[uploadDoc] unexpected failure:', err?.message);
                res.status(500).json({ error: 'Document extraction failed.' });
            } finally {
                if (req.file?.path) fs.promises.unlink(req.file.path).catch(() => {});
            }
        }
    );

    // ── Dataset exports (JWT protected, owner only) ───────────────────────────
    // Links like /odata/datasets/files/<uuid> are produced by the dataset_export tool.
    app.get('/odata/datasets/files/:fileId',
        requireAuth,
        async (req, res) => {
            if (!isUuid(req.params.fileId)) return res.status(404).json({ error: 'File not found.' });
            try {
                const file = await datasetStore.getFile(req.params.fileId, req.user?.userId);
                const ascii = file.fileName.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '');
                res.setHeader('Content-Type', file.mimeType || 'application/octet-stream');
                res.setHeader('Content-Length', file.buffer.length);
                res.setHeader('Content-Disposition', `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(file.fileName)}`);
                res.setHeader('Cache-Control', 'private, no-store');
                res.end(file.buffer);
            } catch (err) {
                if (err instanceof AppError) return res.status(err.statusCode).json({ error: err.message });
                console.error('[datasetFile] failed:', err?.message);
                res.status(500).json({ error: 'Download failed.' });
            }
        }
    );

    // ── Admin dashboard API (XSUAA role collection, via approuter /admin-api/*) ─
    const generateForAdmin = (...a) => require('./lib/handlers/GenerationHandler').generateWithValidation(...a);
    require('./lib/handlers/admin-routes').register(app, { generate: generateForAdmin });
    require('./lib/handlers/admin-portal-routes').register(app, { generate: generateForAdmin });
    require('./lib/handlers/admin-portal-routes').registerAppStatus(app, requireAuth);
    cds.once('served', () => require('./lib/admin/config').start());   // after the database is connected

    // ── Workbench: arena votes, leaderboard, snippets, spec-to-code plan ──────
    require('./lib/handlers/workbench-routes').register(app, {
        requireAuth,
        limiter: makeRateLimiter(10),
        completeText: (...a) => require('./lib/ai/simple-llm').completeText(...a),
    });

    // ── SAP features for the UI (read-only, owner of the connection only) ─────
    // GET /odata/sap/objects?connection=<id>&q=ZCL_SA   → @-mention autocomplete
    // GET /odata/sap/dumps?connection=<id>              → recent short dumps
    const sapGuard = (req, res) => {
        const id = String(req.query.connection || '');
        if (!isUuid(id)) { res.status(400).json({ error: 'connection must be the chat or connection id.' }); return null; }
        const bridge = require('./lib/abap/adt-mcp-bridge');
        if (!bridge.isOwner(id, req.user?.userId)) { res.status(404).json({ error: 'No SAP connection for this chat. Connect SAP first.' }); return null; }
        return id;
    };
    app.get('/odata/sap/objects', requireAuth, async (req, res) => {
        const id = sapGuard(req, res); if (!id) return;
        try {
            const q = String(req.query.q || '').slice(0, 40);
            res.json({ value: await require('./lib/abap/sap-features').searchObjects(id, q, 12) });
        } catch (err) {
            console.warn('[sapObjects] failed:', err?.message);
            res.status(502).json({ error: 'The SAP system did not answer the search. Try again.' });
        }
    });
    app.get('/odata/sap/dumps', requireAuth, async (req, res) => {
        const id = sapGuard(req, res); if (!id) return;
        try {
            res.json({ value: await require('./lib/abap/sap-features').listDumps(id, 20) });
        } catch (err) {
            console.warn('[sapDumps] failed:', err?.message);
            res.status(502).json({ error: 'Could not read short dumps from the SAP system.' });
        }
    });

    // ── Evaluation / Prompt Optimizer dataset (admins only) ───────────────────
    // GET /odata/admin/eval-dataset?format=optimizer|jsonl&kind=abap|general|all&split=train|test|all&model=claude&minRating=4
    // Admins: comma-separated usernames in ADMIN_USERS. PII in prompts/answers is masked.
    app.get('/odata/admin/eval-dataset',
        requireAuth,
        async (req, res) => {
            const admins = String(process.env.ADMIN_USERS || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
            if (!admins.includes(String(req.user?.username || '').toLowerCase())) {
                return res.status(403).json({ error: 'Admins only (set ADMIN_USERS).' });
            }
            try {
                const { loadExamples, toOptimizerFormat, toJsonl } = require('./lib/eval/dataset-export');
                const q = req.query;
                const kind = ['abap', 'general', 'all'].includes(q.kind) ? q.kind : 'abap';
                const split = ['train', 'test', 'all'].includes(q.split) ? q.split : 'all';
                const format = q.format === 'jsonl' ? 'jsonl' : 'optimizer';
                const minRating = Math.min(5, Math.max(1, Number(q.minRating) || 4));
                let examples = await loadExamples({ kind, model: q.model ? String(q.model) : null, minRating });
                if (split !== 'all') examples = examples.filter(e => e.split === split);

                const body = format === 'jsonl' ? toJsonl(examples) : toOptimizerFormat(examples);
                const name = `eval-${kind}-${split}.${format === 'jsonl' ? 'jsonl' : 'json'}`;
                console.log(`[evalDataset] user=${req.user?.username} kind=${kind} split=${split} format=${format} examples=${examples.length}`);
                res.setHeader('Content-Type', format === 'jsonl' ? 'application/x-ndjson' : 'application/json');
                res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
                res.setHeader('X-Example-Count', String(examples.length));
                res.setHeader('Cache-Control', 'private, no-store');
                res.end(body);
            } catch (err) {
                console.error('[evalDataset] failed:', err?.message);
                res.status(500).json({ error: 'Export failed.' });
            }
        }
    );

    // ── Stream chat (JWT protected) ────────────────────────────────────────────
    app.post('/odata/streamChatMessage',
        requireAuth,
        streamLimiter,
        (req, res) => runStream(req, res, 'streamChatMessage', { requireSession: true },
            (srv, p, onChunk, onReset, onStep) => srv.generateStream(
                p.sessionId, p.modelId, p.prompt, p.category, p.extractedText, onChunk, req.user?.userId,
                { onReset, onStep, regenerate: p.regenerate, editMessageId: p.editMessageId, webSearch: p.webSearch }
            ))
    );

    // ── Stream comparison (JWT protected) ──────────────────────────────────────
    app.post('/odata/streamComparison',
        requireAuth,
        streamLimiter,
        (req, res) => runStream(req, res, 'streamComparison', { requireSession: false },
            (srv, p, onChunk, onReset, onStep) => srv.generateStreamNoSession(
                p.modelId, p.prompt, p.category, p.extractedText, onChunk, req.user?.userId, p.connectionId,
                { onReset, onStep, webSearch: p.webSearch }
            ))
    );

    datasetStore.startHousekeeping();
    setInterval(() => require('./lib/files/images').purgeExpiredImages()
        .catch(err => console.error('[Images] purge failed:', err?.message)), 60 * 60 * 1000).unref();

    // ── Health check ───────────────────────────────────────────────────────────
    app.get('/health', (_req, res) => {
        res.json({ status: 'ok', timestamp: new Date().toISOString() });
    });

    // ── Global error handler ───────────────────────────────────────────────────
    // eslint-disable-next-line no-unused-vars
    app.use((err, _req, res, _next) => {
        if (res.headersSent) return;
        if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'Request is too large.' });
        if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: 'Malformed JSON body.' });
        if (err instanceof AppError) return res.status(err.statusCode).json({ error: err.message });
        console.error('[Server] Unhandled error:', err?.message);
        res.status(500).json({ error: 'An unexpected error occurred.' });
    });
});

module.exports = cds.server;
