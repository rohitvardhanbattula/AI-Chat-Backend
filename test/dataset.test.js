'use strict';
/**
 * Large-dataset pipeline, end to end on an in-memory SQLite DB:
 * upload → parse 1.2 lakh rows → profile → dataset_* tools → export → reload
 * from DB → AI row job (LLM mocked). Run: npm test
 */
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ExcelJS = require('exceljs');

// ── Mock the LLM used by the AI row job (must happen before the tools load) ──
const llmCalls = [];
const httpClientPath = require.resolve('@sap-cloud-sdk/http-client');
require.cache[httpClientPath] = {
    id: httpClientPath, filename: httpClientPath, loaded: true,
    exports: {
        executeHttpRequest: async (_dest, req) => {
            const rows = JSON.parse(req.data.messages[0].content).rows;
            llmCalls.push(rows.length);
            const results = rows.map(r => ({ id: r.id, value: /obsolete/i.test(r['Message Text'] || '') ? 'Obsolete' : 'Other' }));
            return { data: { content: [{ type: 'text', text: JSON.stringify({ results }) }] } };
        }
    }
};

const cds = require('@sap/cds');
const ROOT = path.join(__dirname, '..');
const N = 120_000;
const USER = 'user-1';
let tmp, xlsxPath, csvPath, tools, store, extractDocument, ctx;

async function makeFiles() {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dataset-test-'));
    xlsxPath = path.join(tmp, 'atc.xlsx');
    csvPath = path.join(tmp, 'atc.csv');
    const wb = new ExcelJS.stream.xlsx.WorkbookWriter({ filename: xlsxPath, useStyles: true });
    const ws = wb.addWorksheet('ATC Findings');
    ws.addRow(['ATC Report - System S4D']).commit();             // title above the header
    ws.addRow([]).commit();
    ws.addRow(['Object Name', 'Object Type', 'Priority', 'Message Text', 'Created On', 'Amount', 'Material', 'Owner Email']).commit();
    const csv = ['Object Name;Object Type;Priority;Message Text;Created On;Amount;Material;Owner Email'];
    const types = ['CLAS', 'PROG', 'FUGR', 'TABL', 'DDLS'];
    for (let i = 0; i < N; i++) {
        const d = new Date(Date.UTC(2023, i % 24, 1 + (i % 28)));
        const msg = i % 7 === 0 ? `Statement "MOVE" is obsolete; line ${i % 500}` : `Finding ${i}\nsecond line`;
        const row = [`ZOBJ_${String(i % 9000).padStart(5, '0')}`, types[i % 5], 1 + (i % 3), msg, d, (i % 1000) * 1.25,
            String(i % 50000).padStart(18, '0'), `user${i % 300}@answerthink.com`];
        ws.addRow(row).commit();
        csv.push(row.map(v => {
            const s = v instanceof Date ? `${String(v.getUTCDate()).padStart(2, '0')}.${String(v.getUTCMonth() + 1).padStart(2, '0')}.${v.getUTCFullYear()}` : String(v);
            return /[";\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
        }).join(';'));
    }
    ws.commit();
    await wb.commit();
    fs.writeFileSync(csvPath, csv.join('\r\n'));
}

// Brute-force expectations straight from the generator's formulas
const expected = (() => {
    let p1Clas = 0, p1ClasAmount = 0, obsolete = 0;
    for (let i = 0; i < N; i++) {
        if (1 + (i % 3) === 1 && i % 5 === 0) { p1Clas++; p1ClasAmount += (i % 1000) * 1.25; }
        if (i % 7 === 0) obsolete++;
    }
    return { p1Clas, p1ClasAmount, obsolete };
})();

before(async () => {
    cds.env.requires.db = { kind: 'sqlite', credentials: { url: ':memory:' } };
    const csn = await cds.load(path.join(ROOT, 'db'));
    cds.db = await cds.connect.to('db');
    await cds.deploy(csn).to(cds.db);
    await makeFiles();
    ({ extractDocument } = require('../srv/lib/files/document-extractor'));
    tools = require('../srv/lib/data/tools');
    store = require('../srv/lib/data/store');
});

const tool = async (name, args) => tools.executeDatasetTool(ctx, name, args);

test('xlsx upload: every row is parsed, prompt text stays small', async () => {
    const started = Date.now();
    const res = await extractDocument(
        { path: xlsxPath, originalname: 'atc.xlsx', mimetype: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', size: fs.statSync(xlsxPath).size },
        { userId: USER }
    );
    console.log(`  upload+parse+store: ${Date.now() - started} ms, prompt text ${res.text.length} chars`);
    assert.equal(res.meta.dataset.rows, N);
    assert.equal(res.meta.dataset.inline, false);
    assert.ok(res.text.length < 20_000, 'profile must fit in every model context');
    assert.match(res.text, /^\[\[dataset:[0-9a-f-]{36}\]\]/);
    assert.match(res.text, /1,20,000/);
    // User keeps one email visible; the others must be masked in tool output.
    const keptEmail = 'user0@answerthink.com';
    const { runWithDatasetContext, getDatasetContext } = require('../srv/lib/data/context');
    const spec = res.text.split('user1@answerthink.com').join('[REDACTED_EMAIL]');
    ctx = await runWithDatasetContext({ userId: USER, specText: spec }, () => getDatasetContext());
    assert.ok(ctx.keptPii.has(keptEmail));
    assert.ok(!ctx.keptPii.has('user1@answerthink.com'));
});

test('aggregate is exact over all rows', async () => {
    const out = await tool('dataset_aggregate', {
        where: 'Priority == 1 and [Object Type] == "clas"',          // case-insensitive equality
        metrics: [{ op: 'count' }, { op: 'sum', expr: 'Amount', as: 'total' }]
    });
    assert.match(out, new RegExp(`\\|${expected.p1Clas}\\|${expected.p1ClasAmount}\\|`));
});

test('group by with date bucket, having and sort', async () => {
    const out = await tool('dataset_aggregate', {
        groupBy: ['yearquarter([Created On])', 'Object Type'],
        metrics: [{ op: 'count' }, { op: 'avg', expr: 'Amount', as: 'avg' }],
        having: '[count] > 4000', sort: ['[count] desc'], limit: 3
    });
    assert.match(out, /group\(s\)/);
    assert.ok(!/error/.test(out), out);
});

test('query returns real Excel row numbers, keeps leading zeros, masks PII', async () => {
    const out = await tool('dataset_query', {
        where: 'contains([Message Text], "obsolete") and [Created On] >= "2024-06-01"',
        columns: ['Object Name', 'Material', 'Owner Email', 'Amount * 2 as Double'], sort: ['Amount desc'], limit: 5
    });
    assert.match(out, /rows match/);
    assert.match(out, /\|0000000000000\d{5}\|/, 'material number keeps leading zeros');
    assert.ok(!/user[1-9]\d*@answerthink\.com/.test(out), 'unreviewed emails are redacted');
    const first = /\n\|(\d+)\|/.exec(out.split('\n').slice(3).join('\n'));
    assert.ok(first && Number(first[1]) > 3, 'row numbers count from the real header row');
});

test('helpful errors for unknown columns and bad expressions', async () => {
    const bad = JSON.parse(await tool('dataset_query', { where: 'Amout > 5' }));
    assert.match(bad.error, /Unknown column "Amout".*Did you mean: Amount/);
    const syntax = JSON.parse(await tool('dataset_aggregate', { where: 'Amount >' }));
    assert.match(syntax.error, /Expression error/);
});

test('derived column is persisted and survives a reload from the DB', async () => {
    const add = await tool('dataset_add_column', { name: 'Risk', expr: 'if(Priority == 1 and Amount > 1000, "HIGH", "LOW")' });
    assert.match(add, /Added column "Risk"/);
    store.evict(ctx.datasetId);                                // as if another app instance served the next turn
    const reloaded = await store.get(ctx.datasetId, USER);
    assert.ok(reloaded.table().columns.some(c => c.name === 'Risk' && c.derived));
    assert.equal(reloaded.table().rowCount, N);
    const agg = await tool('dataset_aggregate', { groupBy: ['Risk'] });
    assert.match(agg, /HIGH/);
});

test('other users cannot read the dataset', async () => {
    const out = JSON.parse(await tools.executeDatasetTool({ ...ctx, userId: 'intruder' }, 'dataset_describe', {}));
    assert.match(out.error, /no longer available/);
});

test('export creates a downloadable xlsx with all matching rows', async () => {
    const out = await tool('dataset_export', { where: 'Priority == 1', columns: ['Object Name', 'Material', 'Amount', 'Created On'], fileName: 'p1' });
    const id = /\/odata\/datasets\/files\/([0-9a-f-]{36})/.exec(out)[1];
    const file = await store.getFile(id, USER);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(file.buffer);
    const ws = wb.worksheets[0];
    assert.equal(ws.rowCount - 1, N / 3);
    assert.equal(ws.getRow(2).getCell(2).value, '000000000000000000');
    await assert.rejects(() => store.getFile(id, 'intruder'), /expired/);
});

test('csv: ; delimiter, dd.mm.yyyy dates, quoted multi-line cells', async () => {
    const res = await extractDocument({ path: csvPath, originalname: 'atc.csv', mimetype: 'text/csv', size: 1 }, { userId: USER });
    assert.equal(res.meta.dataset.rows, N);
    const { runWithDatasetContext, getDatasetContext } = require('../srv/lib/data/context');
    const c2 = await runWithDatasetContext({ userId: USER, specText: res.text }, () => getDatasetContext());
    const out = await tools.executeDatasetTool(c2, 'dataset_aggregate', {
        where: 'contains([Message Text], "obsolete")', metrics: [{ op: 'count' }, { op: 'min', expr: '[Created On]' }]
    });
    assert.match(out, new RegExp(`\\|${expected.obsolete}\\|2023-01-01\\|`));
    const d = await tools.executeDatasetTool(c2, 'dataset_describe', { columns: ['Created On', 'Message Text'] });
    assert.match(d, /\|Created On\|date\|/);
});

test('AI row job: asks for confirmation, then writes a new column', async () => {
    const args = { where: 'Priority == 2', instruction: 'Classify the message', inputColumns: ['Message Text'],
        outputColumn: 'AI Class', outputType: 'category', categories: ['Obsolete', 'Other'], maxRows: 600 };
    const pending = JSON.parse(await tool('dataset_ai_process', args));
    assert.equal(pending.needsConfirmation, true);
    assert.equal(pending.rowsToProcess, 600);
    assert.equal(llmCalls.length, 0);

    const started = JSON.parse(await tool('dataset_ai_process', { ...args, confirmed: true }));
    assert.equal(started.started, true);
    let status;
    for (let k = 0; k < 100; k++) {
        await new Promise(r => setTimeout(r, 50));
        status = JSON.parse(await tool('dataset_job_status', { jobId: started.jobId }));
        if (status.status !== 'running') break;
    }
    assert.equal(status.status, 'done');
    assert.equal(status.processed, 600);
    const agg = await tool('dataset_aggregate', { where: 'isnotnull([AI Class])', groupBy: ['AI Class'] });
    assert.match(agg, /Obsolete/);
    assert.match(agg, /Computed over 600 of/);
});
