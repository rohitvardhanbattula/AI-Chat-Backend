'use strict';
/**
 * Build downloadable .xlsx / .csv files from dataset rows or aggregate results.
 * Uses ExcelJS's streaming writer so a 10-lakh-row export does not need a full
 * in-memory workbook model.
 */
const { PassThrough } = require('stream');
const ExcelJS = require('exceljs');
const { toText, formatNumber, formatDate } = require('./expression');

const MAX_SHEET_NAME = 31;
const safeSheetName = (s, i) => (String(s || `Sheet${i + 1}`).replace(/[\\/?*[\]:]/g, ' ').trim() || `Sheet${i + 1}`).slice(0, MAX_SHEET_NAME);

/**
 * @param {Array<{ name: string, headers: string[], rowCount: number, getRow: (j: number) => any[] }>} sheets
 * @returns {Promise<Buffer>}
 */
async function buildXlsx(sheets) {
    const out = new PassThrough();
    const parts = [];
    out.on('data', c => parts.push(c));
    const done = new Promise((resolve, reject) => { out.on('end', resolve); out.on('error', reject); });

    const wb = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: out, useStyles: true, useSharedStrings: false });
    const used = new Set();
    for (const [i, sh] of sheets.entries()) {
        let name = safeSheetName(sh.name, i), k = 2;
        while (used.has(name.toLowerCase())) name = `${safeSheetName(sh.name, i).slice(0, 27)} (${k++})`;
        used.add(name.toLowerCase());

        const ws = wb.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] });
        ws.columns = sh.headers.map(h => ({ header: String(h), key: String(h), width: Math.min(60, Math.max(10, String(h).length + 2)) }));
        ws.getRow(1).font = { bold: true };
        ws.getRow(1).commit();
        for (let j = 0; j < sh.rowCount; j++) {
            const values = sh.getRow(j).map(v => (v === undefined ? null : v));
            const row = ws.addRow(values);
            values.forEach((v, c) => { if (v instanceof Date) row.getCell(c + 1).numFmt = v.getUTCHours() || v.getUTCMinutes() ? 'yyyy-mm-dd hh:mm' : 'yyyy-mm-dd'; });
            row.commit();
            if (j % 20_000 === 19_999) await new Promise(r => setImmediate(r));   // let the event loop breathe
        }
        ws.commit();
    }
    await wb.commit();
    await done;
    return Buffer.concat(parts);
}

function csvCell(v) {
    let s = v instanceof Date ? formatDate(v) : typeof v === 'number' ? formatNumber(v) : toText(v);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;          // CSV/formula injection guard when opened in Excel
    return /[",\n\r;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** CSV (UTF-8 with BOM so Excel opens non-ASCII text correctly). Only the first sheet. */
async function buildCsv(sheet) {
    const chunks = ['﻿' + sheet.headers.map(csvCell).join(',')];
    for (let j = 0; j < sheet.rowCount; j++) {
        chunks.push(sheet.getRow(j).map(csvCell).join(','));
        if (j % 50_000 === 49_999) await new Promise(r => setImmediate(r));
    }
    return Buffer.from(chunks.join('\r\n') + '\r\n', 'utf8');
}

module.exports = { buildXlsx, buildCsv };
