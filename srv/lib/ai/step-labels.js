'use strict';
/**
 * Plain-language labels for the live progress trail in the UI.
 * "Reading ZCL_SALES_UTIL" says more to a user than "getObjectSource".
 */

const q = s => (s ? `"${String(s).slice(0, 60)}"` : '');

/** Object name from an ADT URL like /sap/bc/adt/oo/classes/zcl_x/source/main. */
function nameFromUrl(url) {
    const m = String(url || '').match(/\/(?:classes|interfaces|programs|includes|ddic\/ddl\/sources|bo\/behaviordefinitions|functions\/groups)\/([^/?#]+)/i);
    return m ? decodeURIComponent(m[1]).toUpperCase() : null;
}

function objectOf(args = {}) {
    return args.objectName || args.name || nameFromUrl(args.objectUrl || args.url || args.objectSourceUrl || args.mainUrl) || null;
}

/** Label for a tool call that is about to run. */
function describeTool(name, args = {}) {
    const obj = objectOf(args);
    switch (name) {
        case 'released_api_lookup': {
            const objs = Array.isArray(args.objects) ? args.objects.slice(0, 4).map(o => String(o).toUpperCase()) : [];
            if (objs.length && args.search) return `Checking released APIs for ${objs.join(', ')} and ${q(args.search)}`;
            if (objs.length) return `Checking release status of ${objs.join(', ')}`;
            return `Searching released APIs for ${q(args.search)}`;
        }
        case 'web_search':         return `Searching the web for ${q(args.query)}`;
        case 'searchObject':       return `Searching the SAP system for ${q(args.query || args.name)}`;
        case 'getObjectSource':    return obj ? `Reading ${obj} from the SAP system` : 'Reading source from the SAP system';
        case 'objectStructure':    return obj ? `Reading the structure of ${obj}` : 'Reading an object structure';
        case 'ddicElement':        return `Looking up ${args.path || 'a dictionary element'}`;
        case 'tableContents':      return `Reading table ${String(args.ddicEntityName || args.table || '').toUpperCase() || 'contents'}`;
        case 'runQuery':           return 'Running a query on the SAP system';
        case 'dumps':              return 'Reading short dumps (ST22)';
        case 'feeds':              return 'Reading system feeds';
        case 'usageReferences':    return obj ? `Finding where ${obj} is used` : 'Running a where-used list';
        case 'usageReferenceSnippets': return 'Reading the places where it is used';
        case 'revisions':          return obj ? `Reading version history of ${obj}` : 'Reading version history';
        case 'unitTestRun':        return obj ? `Running unit tests of ${obj}` : 'Running unit tests';
        case 'syntaxCheckCode':    return 'Compiling on the SAP system';
        case 'transportInfo':
        case 'userTransports':     return 'Reading transport requests';
        case 'atcWorklists':
        case 'createAtcRun':       return 'Reading ATC results';
        case 'classComponents':    return obj ? `Reading the components of ${obj}` : 'Reading class components';
        case 'packageSearchHelp':  return 'Searching packages';
        default:
            if (/^dataset|^query_|^describe_|^aggregate|^export/i.test(name)) return 'Querying your uploaded data';
            return `Using ${name}`;
    }
}

/** Short result detail for a finished tool call (error text, or nothing). */
function describeOutcome(resultText) {
    try {
        const p = JSON.parse(resultText);
        if (p && p.error) return String(p.error).slice(0, 200);
    } catch { /* not JSON */ }
    return undefined;
}

module.exports = { describeTool, describeOutcome, nameFromUrl };
