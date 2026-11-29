'use strict';
/**
 * Row-by-row AI processing for tasks no formula can do: classify free text,
 * extract fields, translate, summarise, map to categories…
 *
 * Runs as a background job (1 lakh rows ≈ 2,000-4,000 LLM calls), batches many
 * rows per call, runs a few calls in parallel, and writes the answers into a
 * new column of the dataset — which can then be filtered, aggregated and
 * exported like any other column.
 */
const crypto = require('crypto');
const { AppError } = require('../utils/errors');
const { DATASET } = require('../utils/constants');
const { completeText } = require('../ai/simple-llm');
const { redactExcept } = require('../files/pii');
const { filterRows } = require('./engine');
const { Column } = require('./table');
const { toText } = require('./expression');
const store = require('./store');

const T_JOBS = 'sap.aigateway.DatasetJobs';
const cds = () => require('@sap/cds');

const jobs = new Map();                 // id → job (this instance)
const OUTPUT_TYPES = { text: 'string', category: 'string', number: 'number', boolean: 'boolean', date: 'date' };


// ── LLM call: shared helper (Claude via GenAI Hub, GPT fallback, retries) ─────
const callLLM = (system, user) => completeText(system, user, { maxTokens: 8_000 });

/** Pull {"results":[{id,value}]} out of a model reply, tolerating code fences / chatter. */
function parseResults(text) {
    const s = String(text || '');
    const start = s.indexOf('{'), end = s.lastIndexOf('}');
    if (start === -1 || end <= start) return null;
    try {
        const obj = JSON.parse(s.slice(start, end + 1));
        return Array.isArray(obj.results) ? obj.results : null;
    } catch { return null; }
}

function systemPrompt({ instruction, outputType, categories }) {
    const typeRule = {
        text: 'value is a string',
        category: `value is EXACTLY one of: ${JSON.stringify(categories || [])}`,
        number: 'value is a JSON number (or null if it cannot be determined)',
        boolean: 'value is true or false',
        date: 'value is a date string YYYY-MM-DD (or null)'
    }[outputType];
    return [
        'You process spreadsheet rows in bulk. Apply the instruction to EVERY row independently.',
        `Instruction: ${instruction}`,
        `Reply with ONLY a JSON object: {"results":[{"id":<row id>,"value":<answer>}, ...]} — one entry per input row, same ids; ${typeRule}.`,
        'No explanations, no markdown.'
    ].join('\n');
}

// ── Job lifecycle ────────────────────────────────────────────────────────────
async function persist(job, fields = {}) {
    Object.assign(job, fields);
    try {
        const { UPSERT } = cds().ql;
        await cds().run(UPSERT.into(T_JOBS).entries({
            ID: job.id, dataset_ID: job.datasetId, userId: job.userId,
            sheet: job.sheet, outputColumn: job.outputColumn, status: job.status,
            total: job.total, processed: job.processed, failed: job.failed,
            message: (job.message || '').slice(0, 1000),
            startedAt: job.startedAt, finishedAt: job.finishedAt || null,
            modifiedAt: new Date().toISOString(), modifiedBy: job.userId
        }));
    } catch (err) {
        console.warn(`[AiBatch] could not persist job ${job.id}: ${err?.message}`);
    }
}

/**
 * Validate and (when confirmed) start a job. Returns a plain object for the tool result.
 */
async function startJob(ctx, ds, table, args) {
    const instruction = String(args.instruction || '').trim();
    if (!instruction) throw new AppError(400, '"instruction" is required: what to do with each row.');
    if (instruction.length > 4000) throw new AppError(400, '"instruction" is too long (max 4,000 characters).');
    const outputColumn = String(args.outputColumn || '').trim().slice(0, 100);
    if (!outputColumn) throw new AppError(400, '"outputColumn" is required: the name of the new column for the answers.');
    const outputType = OUTPUT_TYPES[args.outputType] ? args.outputType : 'text';
    const categories = Array.isArray(args.categories) ? args.categories.map(String).slice(0, 200) : null;
    if (outputType === 'category' && (!categories || categories.length < 2)) {
        throw new AppError(400, 'outputType "category" needs a "categories" list with at least 2 values.');
    }
    const inputCols = (Array.isArray(args.inputColumns) && args.inputColumns.length ? args.inputColumns : table.columns.map(c => c.name))
        .map(name => table.column(name));
    const existing = table.indexOf(outputColumn);
    if (existing !== -1 && !table.columns[existing].derived) {
        throw new AppError(400, `"${outputColumn}" is an existing source column. Choose a new column name.`);
    }

    let rows = filterRows(table, args.where);
    const cap = Math.min(DATASET.AI_MAX_ROWS, Number(args.maxRows) > 0 ? Number(args.maxRows) : DATASET.AI_MAX_ROWS);
    const totalMatched = rows.length;
    if (rows.length > cap) rows = rows.subarray(0, cap);
    if (rows.length === 0) throw new AppError(400, 'No rows match the "where" filter — nothing to process.');

    const batchRows = Math.max(1, Math.min(DATASET.AI_BATCH_MAX_ROWS, Number(args.batchSize) || DATASET.AI_BATCH_MAX_ROWS));
    const estCalls = Math.ceil(rows.length / batchRows);
    const estMinutes = Math.max(1, Math.round((estCalls * 8) / DATASET.AI_CONCURRENCY / 60));

    if (args.confirmed !== true) {
        return {
            needsConfirmation: true,
            rowsToProcess: rows.length,
            rowsMatchingFilter: totalMatched,
            ...(totalMatched > rows.length ? { cappedAt: cap } : {}),
            estimatedLlmCalls: estCalls,
            estimatedMinutes: estMinutes,
            message: 'Nothing has run yet. Tell the user how many rows will be processed and the estimated time, ' +
                'ask them to confirm, and only then call dataset_ai_process again with the same arguments and "confirmed": true. ' +
                'Suggest testing on a small sample first (e.g. maxRows 20) if they have not done so.'
        };
    }

    for (const j of jobs.values()) {
        if (j.userId === ctx.userId && j.status === 'running') {
            throw new AppError(409, `Job ${j.id} is still running (${j.processed}/${j.total} rows). Wait for it to finish or cancel it with dataset_job_status.`);
        }
    }

    const job = {
        id: crypto.randomUUID(), userId: ctx.userId, datasetId: ds.id, sheet: table.name,
        outputColumn, outputType, status: 'running', total: rows.length, processed: 0, failed: 0,
        startedAt: new Date().toISOString(), cancel: false, message: ''
    };
    jobs.set(job.id, job);
    await persist(job);
    setImmediate(() => runJob(job, ctx, ds, table, { rows, inputCols, instruction, outputType, categories, batchRows })
        .catch(err => console.error(`[AiBatch] job ${job.id} crashed: ${err?.message}`)));

    return {
        started: true, jobId: job.id, rowsToProcess: rows.length, estimatedMinutes: estMinutes,
        message: `Started. The answers will appear in a new column "${outputColumn}" in sheet "${table.name}". ` +
            'Tell the user the job id and that they can ask for progress at any time (dataset_job_status).'
    };
}

async function runJob(job, ctx, ds, table, { rows, inputCols, instruction, outputType, categories, batchRows }) {
    const started = Date.now();
    const values = new Array(table.rowCount).fill(null);
    const system = systemPrompt({ instruction, outputType, categories });
    const catLookup = categories ? new Map(categories.map(c => [c.toLowerCase().trim(), c])) : null;
    const redact = s => (DATASET.REDACT_PII ? redactExcept(s, ctx.keptPii || new Set()) : s);

    // Greedy batches bounded by rows and characters
    const batches = [];
    let cur = [], chars = 0;
    for (const i of rows) {
        const rec = { id: i + 1 };
        for (const col of inputCols) {
            const v = col.get(i);
            if (v !== null) rec[col.name] = redact(toText(v).slice(0, DATASET.AI_CELL_CHARS));
        }
        const size = JSON.stringify(rec).length;
        if (cur.length && (cur.length >= batchRows || chars + size > DATASET.AI_BATCH_MAX_CHARS)) { batches.push(cur); cur = []; chars = 0; }
        cur.push(rec); chars += size;
    }
    if (cur.length) batches.push(cur);

    let next = 0, batchesDone = 0;
    const accept = v => {
        if (v === null || v === undefined) return null;
        if (catLookup) return catLookup.get(toText(v).toLowerCase().trim()) ?? toText(v);
        return v;
    };

    async function processBatch(batch, depth = 0) {
        const reply = await callLLM(system, JSON.stringify({ rows: batch }));
        const results = parseResults(reply);
        const got = new Map((results || []).map(r => [Number(r?.id), r?.value]));
        const missing = batch.filter(r => !got.has(r.id));
        for (const r of batch) if (got.has(r.id)) values[r.id - 1] = accept(got.get(r.id));
        if (missing.length && depth === 0 && missing.length < batch.length) return processBatch(missing, 1);     // one retry for gaps
        if (missing.length && depth === 0 && !results) return processBatch(batch, 1);                         // unparseable → retry once
        return missing.length;
    }

    async function worker() {
        while (!job.cancel) {
            const b = next++;
            if (b >= batches.length) return;
            let failed;
            try { failed = await processBatch(batches[b]); }
            catch (err) {
                failed = batches[b].length;
                job.message = `Some batches failed: ${String(err?.message || err).slice(0, 200)}`;
            }
            job.processed += batches[b].length;
            job.failed += failed;
            if (++batchesDone % 10 === 0) await persist(job);
        }
    }

    await Promise.all(Array.from({ length: Math.min(DATASET.AI_CONCURRENCY, batches.length) }, worker));

    // Write whatever we have — even a cancelled job keeps its finished rows.
    try {
        const col = Column.fromValues(job.outputColumn, values, OUTPUT_TYPES[outputType]);
        col.derived = true;
        col.expression = `AI: ${instruction.slice(0, 300)}`;
        table.addColumn(col);
        await store.update(ds);
    } catch (err) {
        job.message = `Could not save the results: ${err?.message}`;
        await persist(job, { status: 'failed', finishedAt: new Date().toISOString() });
        return;
    }
    const status = job.cancel ? 'cancelled' : job.failed === job.total ? 'failed' : 'done';
    await persist(job, { status, finishedAt: new Date().toISOString() });
    console.log(`[AiBatch] job ${job.id} ${status} | rows=${job.total} failed=${job.failed} ms=${Date.now() - started}`);
}

async function jobStatus(ctx, jobId, { cancel = false } = {}) {
    let job = jobs.get(jobId);
    if (job && job.userId !== ctx.userId) job = null;
    if (!job) {
        const { SELECT } = cds().ql;
        const row = await cds().run(SELECT.one.from(T_JOBS).where({ ID: jobId, userId: ctx.userId }));
        if (!row) throw new AppError(404, `No job ${jobId} found.`);
        if (row.status === 'running') {
            return { ...row, note: 'This job was running on an app instance that restarted; it will not finish. Rows completed before the restart were not saved. Start it again.' };
        }
        return row;
    }
    if (cancel && job.status === 'running') job.cancel = true;
    const pct = job.total ? Math.round((job.processed / job.total) * 100) : 0;
    return {
        jobId: job.id, status: job.cancel && job.status === 'running' ? 'cancelling' : job.status,
        processed: job.processed, total: job.total, percent: pct, failedRows: job.failed,
        sheet: job.sheet, outputColumn: job.outputColumn, message: job.message || undefined,
        elapsedSeconds: Math.round((Date.now() - new Date(job.startedAt).getTime()) / 1000)
    };
}

module.exports = { startJob, jobStatus, parseResults };
