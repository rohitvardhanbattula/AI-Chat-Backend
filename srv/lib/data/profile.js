'use strict';
/**
 * The text that goes into the prompt for an uploaded spreadsheet.
 *
 * Small sheets  → full data as a Markdown table (as before) + tool access.
 * Large sheets  → a profile (schema + column statistics) and a short sample,
 *                 with explicit instructions to compute answers via the tools.
 *
 * The first line carries a marker `[[dataset:<uuid>]]`. It travels with the
 * extracted text into the chat request and the session's stored spec, which is
 * how follow-up turns find the dataset again without any frontend changes.
 */
const { DATASET } = require('../utils/constants');
const { describeColumns } = require('./engine');
const { toText, formatNumber, formatDate } = require('./expression');

const MARKER_RE = /\[\[dataset:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\]\]/gi;

/** Every dataset id referenced in a text, in order (deduplicated). */
function findDatasetIds(text) {
    if (!text || typeof text !== 'string') return [];
    const ids = [];
    for (const m of text.matchAll(MARKER_RE)) { const id = m[1].toLowerCase(); if (!ids.includes(id)) ids.push(id); }
    return ids;
}

/** Last dataset id referenced in a text, or null. */
const findDatasetId = text => { const ids = findDatasetIds(text); return ids[ids.length - 1] || null; };

const fmtInt = n => Number(n).toLocaleString('en-IN');   // 1,00,000 — matches how the users count

function fmtVal(v) {
    if (v === null || v === undefined) return '';
    if (v instanceof Date) return formatDate(v);
    if (typeof v === 'number') return formatNumber(v);
    return toText(v);
}

function cell(v, max = 60) {
    const s = fmtVal(v).replace(/\s+/g, ' ').trim().replace(/\|/g, '\\|');
    return s.length > max ? `${s.slice(0, max)}…` : s;
}

function markdownTable(headers, rows, maxCell) {
    return [
        `|${headers.map(h => cell(h, 80)).join('|')}|`,
        `|${headers.map(() => '---').join('|')}|`,
        ...rows.map(r => `|${r.map(v => cell(v, maxCell)).join('|')}|`)
    ].join('\n');
}

function columnSummary(st) {
    if (st.filled === 0) return 'always empty';
    const parts = [];
    if (st.type === 'number') {
        parts.push(`min ${fmtVal(st.min)}`, `max ${fmtVal(st.max)}`, `sum ${fmtVal(st.sum)}`, `avg ${fmtVal(Math.round(st.avg * 100) / 100)}`);
    } else if (st.type === 'date') {
        parts.push(`${fmtVal(st.min)} → ${fmtVal(st.max)}`);
    } else if (st.top && st.top.length) {
        if (st.unique) parts.push(`unique per row, e.g. ${cell(st.top[0][0], 40)}`);
        else if (st.distinct > st.filled * 0.5) parts.push(`mostly unique text (avg ${st.avgLength} chars), e.g. ${cell(st.top[0][0], 50)}`);
        else parts.push(`top: ${st.top.slice(0, 4).map(([v, c]) => `${cell(v, 30)} (${fmtInt(c)})`).join(', ')}`);
    }
    return parts.join('; ');
}

function sheetProfile(table, { full }) {
    const stats = describeColumns(table, { topN: 4 }).columns;
    const lines = [];
    lines.push(`## Sheet "${table.name}": ${fmtInt(table.rowCount)} rows × ${table.columns.length} columns${table.truncated ? ' (TRUNCATED at the size limit)' : ''}`);

    const maxDetailed = 60;
    lines.push('| Column | Type | Filled | Distinct | Summary |', '|---|---|---|---|---|');
    stats.slice(0, maxDetailed).forEach(st => {
        lines.push(`|${cell(st.name, 60)}|${st.type}|${fmtInt(st.filled)}|${st.distinct !== undefined ? fmtInt(st.distinct) : ''}|${cell(columnSummary(st), 160)}|`);
    });
    if (stats.length > maxDetailed) {
        lines.push(`More columns: ${stats.slice(maxDetailed).map(s => s.name).join(', ')}`);
    }

    const take = full ? table.rowCount : Math.min(DATASET.SAMPLE_ROWS, table.rowCount);
    const rows = [];
    for (let i = 0; i < take; i++) rows.push(table.columns.map(c => c.get(i)));
    lines.push('', full ? `### Full data (all ${fmtInt(table.rowCount)} rows)` : `### Sample: first ${take} of ${fmtInt(table.rowCount)} rows (NOT the full data)`);
    lines.push(markdownTable(table.columns.map(c => c.name), rows, full ? 200 : 60));
    return lines.join('\n');
}

/**
 * @returns {{ text: string, inline: boolean }}
 */
function buildDatasetText(ds) {
    const totalRows = ds.tables.reduce((n, t) => n + t.rowCount, 0);

    // Try the full-data version first for small files.
    if (totalRows <= DATASET.INLINE_MAX_ROWS) {
        const text = [
            header(ds, totalRows, true),
            ...ds.tables.map(t => sheetProfile(t, { full: true }))
        ].join('\n\n');
        if (text.length <= DATASET.INLINE_MAX_CHARS) return { text, inline: true };
    }

    let text = [header(ds, totalRows, false), ...ds.tables.map(t => sheetProfile(t, { full: false }))].join('\n\n');
    if (text.length > DATASET.PROFILE_MAX_CHARS) {
        const cut = text.lastIndexOf('\n', DATASET.PROFILE_MAX_CHARS - 200);
        text = `${text.slice(0, cut > 0 ? cut : DATASET.PROFILE_MAX_CHARS - 200)}\n[profile shortened — call dataset_describe for the remaining sheets/columns]`;
    }
    return { text, inline: false };
}

function header(ds, totalRows, full) {
    const sheets = ds.tables.map(t => `"${t.name}" (${fmtInt(t.rowCount)} rows)`).join(', ');
    return [
        `[[dataset:${ds.id}]]`,
        `ATTACHED DATASET: "${ds.fileName}" — ${fmtInt(totalRows)} data rows in ${ds.tables.length} sheet(s): ${sheets}.`,
        full
            ? 'The complete data is shown below. For exact counts, sums, filters or exports you can also use the dataset_* tools.'
            : 'Only a column profile and a small sample are shown here; the COMPLETE data is stored on the server. ' +
              'NEVER estimate or extrapolate counts, totals, lists or trends from the sample. ' +
              'Use the dataset_* tools (dataset_query, dataset_aggregate, dataset_describe, dataset_add_column, dataset_export, dataset_ai_process) ' +
              'to compute exact answers over all rows, and say which filters you applied. ' +
              'When a trend or comparison helps, add a ```chart block built from the tool results.'
    ].join('\n');
}

module.exports = { buildDatasetText, findDatasetId, findDatasetIds, markdownTable, fmtVal, fmtInt, cell };
