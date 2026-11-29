'use strict';
/**
 * dataset_* tools exposed to every model in agenticToolLoop (Claude, GPT, Gemini).
 * Schemas use only the JSON-schema subset all three providers accept.
 */
const { AppError } = require('../utils/errors');
const { DATASET } = require('../utils/constants');
const { redactExcept } = require('../files/pii');
const { filterRows, sortRows, aggregate, describeColumns, computeColumn, OPS } = require('./engine');
const { compile } = require('./expression');
const { markdownTable, fmtVal, fmtInt, cell } = require('./profile');
const { buildXlsx, buildCsv } = require('./export');
const store = require('./store');
const aiBatch = require('./ai-batch');

const EXPR_HELP =
    'Expressions: columns by name, or [Name With Spaces]; strings in quotes; ' +
    'operators and/or/not, == != < <= > >=, in ("a","b"), not in (...), + - * / %. ' +
    'String == is case-insensitive. Functions: contains, startswith, endswith, like(x,"A%"), lower, upper, trim, len, ' +
    'left, right, substr, replace, concat, split_part, ltrim0, number, round, abs, floor, ceil, min, max, ' +
    'if(cond,a,b), coalesce, isnull, isnotnull, isnumber, date, today(), year, month, day, quarter, week, weekday, ' +
    'yearmonth, yearquarter, yearweek, datediff(a,b), adddays. Dates compare with "YYYY-MM-DD" strings.';

const SHEET = { type: 'string', description: 'Sheet name. Omit to use the largest sheet.' };
const FILE  = { type: 'string', description: 'File name of the spreadsheet, only needed when several are attached (default: the last one).' };
const WHERE = { type: 'string', description: `Optional row filter expression, e.g. Status == "Open" and Amount > 1000. ${EXPR_HELP}` };
const SORT  = { type: 'array', items: { type: 'string' }, description: 'Sort keys, e.g. ["Amount desc", "[Created On] asc"]. Expressions allowed.' };

const TOOLS = [
    {
        name: 'dataset_describe',
        description: 'Schema and statistics for the attached spreadsheet dataset (all rows): per column type, filled/empty counts, ' +
            'distinct count, min/max/sum/avg/median for numbers, date range, most frequent values. Use first when unsure of column names or values.',
        parameters: {
            type: 'object',
            properties: {
                file: FILE, sheet: SHEET, where: WHERE,
                columns: { type: 'array', items: { type: 'string' }, description: 'Only these columns (default: all).' }
            }
        }
    },
    {
        name: 'dataset_query',
        description: `Return matching rows from the attached dataset (all rows are searched; at most ${DATASET.TOOL_MAX_ROWS} returned per call — use offset to page). ` +
            'Also returns the exact total number of matching rows. For counts/totals/top-N per group use dataset_aggregate instead.',
        parameters: {
            type: 'object',
            properties: {
                file: FILE, sheet: SHEET, where: WHERE,
                columns: { type: 'array', items: { type: 'string' }, description: 'Columns to return (default: all). Computed values allowed as "expression as Name".' },
                sort: SORT,
                limit: { type: 'integer', description: `Rows to return, 1-${DATASET.TOOL_MAX_ROWS} (default ${DATASET.TOOL_DEFAULT_ROWS}).` },
                offset: { type: 'integer', description: 'Skip this many matching rows (paging).' }
            }
        }
    },
    {
        name: 'dataset_aggregate',
        description: 'Exact group-by / pivot / totals over ALL rows of the attached dataset. Without groupBy returns one total row. ' +
            `Metric ops: ${OPS.join(', ')} (share = % of matched rows; percentile needs p). Results sorted by the first metric desc unless sort is given.`,
        parameters: {
            type: 'object',
            properties: {
                file: FILE, sheet: SHEET, where: WHERE,
                groupBy: { type: 'array', items: { type: 'string' }, description: 'Group keys: column names or expressions, e.g. ["Region", "yearmonth([Posting Date])"].' },
                metrics: {
                    type: 'array',
                    description: 'Metrics to compute. Default: [{"op":"count"}].',
                    items: {
                        type: 'object',
                        properties: {
                            op: { type: 'string', enum: OPS },
                            expr: { type: 'string', description: 'Column or expression, e.g. "Amount" or "Qty * Price". Not needed for count.' },
                            as: { type: 'string', description: 'Result column name.' },
                            p: { type: 'number', description: 'Percentile 0-100 (op=percentile).' }
                        },
                        required: ['op']
                    }
                },
                having: { type: 'string', description: 'Filter on the result, using group keys / metric names, e.g. [count] > 10.' },
                sort: SORT,
                limit: { type: 'integer', description: `Max groups to return (default 100, max ${DATASET.MAX_GROUPS_RETURNED}). Total group count is always reported.` }
            }
        }
    },
    {
        name: 'dataset_add_column',
        description: 'Add (or replace) a computed column on every row of the dataset, saved for later questions and exports. ' +
            'Use for classifications with if(), date parts, cleaned keys, calculated amounts etc. For tasks that need language understanding per row use dataset_ai_process.',
        parameters: {
            type: 'object',
            properties: {
                file: FILE, sheet: SHEET,
                name: { type: 'string', description: 'New column name.' },
                expr: { type: 'string', description: `Expression evaluated per row. ${EXPR_HELP}` },
                type: { type: 'string', enum: ['number', 'string', 'date', 'boolean'], description: 'Optional result type (default: inferred).' }
            },
            required: ['name', 'expr']
        }
    },
    {
        name: 'dataset_export',
        description: 'Create a downloadable Excel (.xlsx) or CSV file from the dataset — filtered/sorted rows (up to ~10 lakh), ' +
            'or an aggregate (give groupBy/metrics), or all sheets. Returns a markdown download link: include it in your answer exactly as given.',
        parameters: {
            type: 'object',
            properties: {
                file: FILE, sheet: SHEET, where: WHERE,
                columns: { type: 'array', items: { type: 'string' }, description: 'Columns to include (default: all). "expression as Name" allowed.' },
                sort: SORT,
                groupBy: { type: 'array', items: { type: 'string' }, description: 'Export an aggregate instead of rows.' },
                metrics: { type: 'array', items: { type: 'object', properties: { op: { type: 'string', enum: OPS }, expr: { type: 'string' }, as: { type: 'string' }, p: { type: 'number' } }, required: ['op'] } },
                having: { type: 'string' },
                allSheets: { type: 'boolean', description: 'Export every sheet unchanged (ignores the other options).' },
                format: { type: 'string', enum: ['xlsx', 'csv'], description: 'Default xlsx.' },
                fileName: { type: 'string', description: 'File name without extension.' }
            }
        }
    },
    {
        name: 'dataset_ai_process',
        description: 'Run an AI instruction on EACH row (classify, extract, translate, summarise, map to categories, judge…) as a background job; ' +
            'answers are written to a new column usable by the other tools. Expensive: first call without "confirmed" to get the row count and time ' +
            'estimate, tell the user, and call again with "confirmed": true only after they agree. Test with maxRows 10-20 first.',
        parameters: {
            type: 'object',
            properties: {
                file: FILE, sheet: SHEET, where: WHERE,
                instruction: { type: 'string', description: 'What to do with each row, e.g. "Classify the defect text into one of the categories".' },
                inputColumns: { type: 'array', items: { type: 'string' }, description: 'Columns the AI should read (default: all). Fewer = faster and cheaper.' },
                outputColumn: { type: 'string', description: 'Name of the new column for the answers.' },
                outputType: { type: 'string', enum: ['text', 'category', 'number', 'boolean', 'date'] },
                categories: { type: 'array', items: { type: 'string' }, description: 'Allowed values when outputType is category.' },
                maxRows: { type: 'integer', description: `Process at most this many matching rows (cap ${fmtInt(DATASET.AI_MAX_ROWS)}).` },
                batchSize: { type: 'integer', description: `Rows per AI call, 1-${DATASET.AI_BATCH_MAX_ROWS}. Lower it for long outputs.` },
                confirmed: { type: 'boolean', description: 'true only after the user confirmed the estimate.' }
            },
            required: ['instruction', 'outputColumn']
        }
    },
    {
        name: 'dataset_job_status',
        description: 'Progress of a dataset_ai_process job, or cancel it (finished rows are kept).',
        parameters: {
            type: 'object',
            properties: { jobId: { type: 'string' }, cancel: { type: 'boolean' } },
            required: ['jobId']
        }
    }
];

const TOOL_NAMES = new Set(TOOLS.map(t => t.name));
const isDatasetTool = name => TOOL_NAMES.has(name);

// ── helpers ──────────────────────────────────────────────────────────────────
function clampInt(v, min, max, def) {
    const n = Math.floor(Number(v));
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
}

function asArray(v) {
    if (v === undefined || v === null || v === '') return [];
    if (Array.isArray(v)) return v.filter(x => x !== null && x !== undefined && String(x).trim() !== '');
    return [v];
}

/** ["Amount", "Qty * Price as Total"] → [{ label, fn }] */
function projections(table, cols) {
    const list = asArray(cols);
    if (list.length === 0) return table.columns.map(c => ({ label: c.name, fn: i => c.get(i) }));
    return list.map(raw => {
        const s = String(raw).trim();
        const m = /^(.*\S)\s+as\s+(\[[^\]]+\]|`[^`]+`|"[^"]+"|[^\s]+)$/i.exec(s);
        const expr = m ? m[1] : s;
        const label = m ? m[2].replace(/^[[`"]|[\]`"]$/g, '') : s.replace(/^\[|\]$/g, '');
        return { label, fn: compile(expr, table.scope()).fn };
    });
}

/** Fit a markdown table into the char budget by dropping trailing rows. */
function fitTable(headers, rows, budget, cellChars = DATASET.TOOL_CELL_CHARS) {
    let shown = rows.length;
    let md = markdownTable(headers, rows, cellChars);
    while (md.length > budget && shown > 1) {
        shown = Math.max(1, Math.floor(shown * 0.7));
        md = markdownTable(headers, rows.slice(0, shown), cellChars);
    }
    return { md, shown };
}

const describeScope = (table, where) => `sheet "${table.name}"${where ? `, filter: ${where}` : ', no filter'}`;

// ── tool implementations ─────────────────────────────────────────────────────
async function toolDescribe(ds, args) {
    const tables = args.sheet ? [ds.table(args.sheet)] : ds.tables;
    const parts = [];
    for (const table of tables) {
        const res = describeColumns(table, { where: args.where, columns: asArray(args.columns), topN: 8 });
        parts.push(`Sheet "${table.name}": ${fmtInt(res.matchedRows)} of ${fmtInt(table.rowCount)} rows${args.where ? ` match ${args.where}` : ''}; ${table.columns.length} columns.`);
        const headers = ['Column', 'Type', 'Filled', 'Empty', 'Distinct', 'Stats / top values'];
        const rows = res.columns.map(st => {
            let info = '';
            if (st.type === 'number' && st.filled) info = `min ${fmtVal(st.min)}, max ${fmtVal(st.max)}, sum ${fmtVal(st.sum)}, avg ${fmtVal(st.avg)}, median ${fmtVal(st.median)}`;
            else if (st.type === 'date' && st.filled) info = `${fmtVal(st.min)} → ${fmtVal(st.max)}`;
            if (st.top && st.top.length) info += `${info ? '; ' : ''}top: ${st.top.map(([v, c]) => `${cell(v, 40)} (${fmtInt(c)})`).join(', ')}`;
            if (st.unique) info += `${info ? '; ' : ''}unique per row`;
            return [st.name + (table.column(st.name).derived ? ' (computed)' : ''), st.type, fmtInt(st.filled), fmtInt(st.empty), st.distinct !== undefined ? fmtInt(st.distinct) : '', info];
        });
        parts.push(fitTable(headers, rows, DATASET.TOOL_RESULT_MAX_CHARS / tables.length, 400).md);
    }
    return parts.join('\n\n');
}

async function toolQuery(ds, args) {
    const table = ds.table(args.sheet);
    const limit = clampInt(args.limit, 1, DATASET.TOOL_MAX_ROWS, DATASET.TOOL_DEFAULT_ROWS);
    const offset = clampInt(args.offset, 0, Number.MAX_SAFE_INTEGER, 0);
    const proj = projections(table, args.columns);
    let idx = filterRows(table, args.where);
    const matched = idx.length;
    const sort = asArray(args.sort);
    if (sort.length) idx = sortRows(table, idx, sort);
    const page = idx.subarray(offset, offset + limit);
    const rows = Array.from(page, i => proj.map(p => p.fn(i)));

    const { md, shown } = fitTable(['#row', ...proj.map(p => p.label)], rows.map((r, j) => [table.sourceRow(page[j]), ...r]), DATASET.TOOL_RESULT_MAX_CHARS - 600);
    const head = `${fmtInt(matched)} of ${fmtInt(table.rowCount)} rows match (${describeScope(table, args.where)}).` +
        (matched ? ` Showing ${fmtInt(offset + 1)}–${fmtInt(offset + shown)}${sort.length ? `, sorted by ${sort.join(', ')}` : ''}.` : '') +
        (shown < rows.length ? ` Output shortened to fit; request fewer columns or use offset ${offset + shown} for more.` : '') +
        (offset + shown < matched && shown === rows.length ? ` More rows exist: use offset ${offset + shown}, or dataset_export to give the user all of them.` : '') +
        ' (#row = row number in the original sheet)';
    return matched ? `${head}\n${md}` : `${head}\nTip: check exact values with dataset_describe (columns:[...]) — string == ignores case but not spelling.`;
}

async function toolAggregate(ds, args) {
    const table = ds.table(args.sheet);
    const res = aggregate(table, {
        where: args.where, groupBy: asArray(args.groupBy), metrics: asArray(args.metrics),
        having: args.having, sort: asArray(args.sort),
        limit: clampInt(args.limit, 1, DATASET.MAX_GROUPS_RETURNED, 100), maxLimit: DATASET.MAX_GROUPS_RETURNED
    });
    const { md, shown } = fitTable(res.headers, res.rows, DATASET.TOOL_RESULT_MAX_CHARS - 600);
    const groupsInfo = asArray(args.groupBy).length
        ? ` ${fmtInt(res.totalGroups)} group(s)${args.having ? ' after having' : ''}; showing ${fmtInt(shown)}.` +
          (shown < res.totalGroups ? ' Use sort/limit/having to see others, or dataset_export for the full list.' : '')
        : '';
    return [
        `Computed over ${fmtInt(res.matchedRows)} of ${fmtInt(table.rowCount)} rows (${describeScope(table, args.where)}).${groupsInfo}`,
        md,
        ...res.notes
    ].join('\n');
}

async function toolAddColumn(ds, args) {
    const table = ds.table(args.sheet);
    const name = String(args.name || '').trim().slice(0, 100);
    if (!name) throw new AppError(400, '"name" is required.');
    const col = computeColumn(table, name, args.expr, args.type);
    table.addColumn(col);
    await store.update(ds);
    const st = describeColumns(table, { columns: [name], topN: 6 }).columns[0];
    const preview = st.type === 'number'
        ? `min ${fmtVal(st.min)}, max ${fmtVal(st.max)}, sum ${fmtVal(st.sum)}`
        : (st.top || []).map(([v, c]) => `${cell(v, 40)} (${fmtInt(c)})`).join(', ');
    return `Added column "${name}" (${st.type}) to sheet "${table.name}" for all ${fmtInt(table.rowCount)} rows: ` +
        `${fmtInt(st.filled)} filled, ${fmtInt(st.empty)} empty. ${preview}`;
}

async function toolExport(ctx, ds, args) {
    const format = args.format === 'csv' ? 'csv' : 'xlsx';
    const base = String(args.fileName || ds.fileName.replace(/\.[^.]+$/, '') + '-export').replace(/[^\w\- ().]/g, '_').slice(0, 80) || 'export';
    let sheets, description;

    if (args.allSheets) {
        sheets = ds.tables.map(t => ({ name: t.name, headers: t.columns.map(c => c.name), rowCount: t.rowCount, getRow: j => t.columns.map(c => c.get(j)) }));
        description = `all ${ds.tables.length} sheet(s), ${fmtInt(ds.tables.reduce((n, t) => n + t.rowCount, 0))} rows`;
    } else if (asArray(args.groupBy).length || asArray(args.metrics).length) {
        const table = ds.table(args.sheet);
        const res = aggregate(table, {
            where: args.where, groupBy: asArray(args.groupBy), metrics: asArray(args.metrics),
            having: args.having, sort: asArray(args.sort), limit: 1_000_000, maxLimit: 1_000_000
        });
        sheets = [{ name: 'Summary', headers: res.headers, rowCount: res.rows.length, getRow: j => res.rows[j] }];
        description = `${fmtInt(res.rows.length)} group rows from ${fmtInt(res.matchedRows)} matched rows`;
    } else {
        const table = ds.table(args.sheet);
        const proj = projections(table, args.columns);
        let idx = filterRows(table, args.where);
        if (asArray(args.sort).length) idx = sortRows(table, idx, asArray(args.sort));
        if (idx.length > DATASET.EXPORT_MAX_ROWS) idx = idx.subarray(0, DATASET.EXPORT_MAX_ROWS);
        sheets = [{ name: table.name, headers: proj.map(p => p.label), rowCount: idx.length, getRow: j => proj.map(p => p.fn(idx[j])) }];
        description = `${fmtInt(idx.length)} rows × ${proj.length} columns (${describeScope(table, args.where)})`;
    }

    const started = Date.now();
    const buffer = format === 'csv' ? await buildCsv(sheets[0]) : await buildXlsx(sheets);
    const fileName = `${base}.${format}`;
    const fileId = await store.saveFile({
        datasetId: ds.id, userId: ctx.userId, fileName,
        mimeType: format === 'csv' ? 'text/csv' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        buffer
    });
    console.log(`[DatasetTools] export | dataset=${ds.id} file=${fileId} ${description} bytes=${buffer.length} ms=${Date.now() - started}`);
    return `Export ready: ${description}. Give the user this link exactly (valid ${DATASET.EXPORT_TTL_HOURS} h):\n` +
        `[⬇ Download ${fileName}](/odata/datasets/files/${fileId})`;
}

/** The dataset a call refers to: by file name / id when several are attached, else the last one. */
async function resolveDataset(ctx, file) {
    const ids = ctx.datasetIds && ctx.datasetIds.length ? ctx.datasetIds : [ctx.datasetId];
    if (!file || ids.length === 1) return store.get(ctx.datasetId || ids[ids.length - 1], ctx.userId);
    const want = String(file).toLowerCase().trim();
    const all = [];
    for (const id of ids) {
        try { all.push(await store.get(id, ctx.userId)); } catch { /* expired one: skip */ }
    }
    const hit = all.find(d => d.id === want)
        || all.find(d => d.fileName.toLowerCase() === want)
        || all.find(d => d.fileName.toLowerCase().replace(/\.[^.]+$/, '') === want.replace(/\.[^.]+$/, ''))
        || all.find(d => d.fileName.toLowerCase().includes(want));
    if (!hit) throw new AppError(400, `No attached spreadsheet matches "${file}". Attached: ${all.map(d => `"${d.fileName}"`).join(', ')}`);
    return hit;
}

// ── dispatcher ───────────────────────────────────────────────────────────────
/**
 * Execute a dataset tool. Always resolves to a string (errors as {"error": …}
 * so the agentic loop's circuit breaker recognises them).
 */
async function executeDatasetTool(ctx, name, args = {}) {
    const started = Date.now();
    try {
        if (!ctx?.datasetId) throw new AppError(400, 'No dataset is attached to this conversation. Ask the user to attach the Excel/CSV file.');
        const a = args && typeof args === 'object' ? args : {};
        let out;
        if (name === 'dataset_job_status') {
            out = JSON.stringify(await aiBatch.jobStatus(ctx, String(a.jobId || ''), { cancel: a.cancel === true }));
        } else {
            const ds = await resolveDataset(ctx, a.file);
            switch (name) {
                case 'dataset_describe':   out = await toolDescribe(ds, a); break;
                case 'dataset_query':      out = await toolQuery(ds, a); break;
                case 'dataset_aggregate':  out = await toolAggregate(ds, a); break;
                case 'dataset_add_column': out = await toolAddColumn(ds, a); break;
                case 'dataset_export':     out = await toolExport(ctx, ds, a); break;
                case 'dataset_ai_process': out = JSON.stringify(await aiBatch.startJob(ctx, ds, ds.table(a.sheet), a)); break;
                default: throw new AppError(400, `Unknown dataset tool ${name}`);
            }
        }
        if (DATASET.REDACT_PII && name !== 'dataset_export') out = redactExcept(out, ctx.keptPii || new Set());
        console.log(`[DatasetTools] ${name} ok | dataset=${ctx.datasetId} ms=${Date.now() - started} chars=${out.length}`);
        return out;
    } catch (err) {
        const msg = err instanceof AppError ? err.message : 'Internal error while processing the dataset.';
        if (!(err instanceof AppError)) console.error(`[DatasetTools] ${name} failed:`, err?.stack || err?.message);
        else console.warn(`[DatasetTools] ${name} rejected | ${err.message}`);
        return JSON.stringify({ error: msg, hint: 'Fix the arguments (check column names with dataset_describe) and try again.' });
    }
}

module.exports = { DATASET_TOOLS: TOOLS, isDatasetTool, executeDatasetTool, EXPR_HELP };
