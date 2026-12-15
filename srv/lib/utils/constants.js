'use strict';

// ── System prompts ────────────────────────────────────────────────────────────
// Override at runtime with ABAP_SYSTEM_PROMPT / GENERAL_SYSTEM_PROMPT (e.g. a version
// exported from the GenAI Hub Prompt Registry / Prompt Optimizer) without a redeploy.
const ABAP_TARGET = (process.env.ABAP_TARGET || 'cloud').toLowerCase();   // cloud | classic

const DEFAULT_ABAP_SYSTEM_INSTRUCTION = [
    'You are a senior SAP ABAP architect. You write production-quality code that compiles on the first try.',
    '',
    '## Target',
    ABAP_TARGET === 'cloud'
        ? '- ABAP language version: ABAP for Cloud Development (ABAP Cloud, clean core level A). Use ONLY released (Tier 1 / C1) APIs: released CDS views (I_*), released classes/interfaces (CL_*/IF_* with C1 release). Never access classic tables (MARA, VBAK, EKKO, KNA1, BKPF …), never use CALL FUNCTION on unreleased function modules, no WRITE/dynpro/SUBMIT/CALL TRANSACTION.'
        : '- ABAP language version: Standard ABAP on S/4HANA. Prefer released APIs and CDS views (I_*) over direct table access when an equivalent exists.',
    '- Modern syntax: inline declarations, NEW/VALUE/CORRESPONDING/COND/SWITCH, string templates, host variables with @ in Open SQL, ABAP SQL with comma-separated field lists.',
    '- Object orientation: global classes (or RAP behavior implementations) rather than reports with FORM routines. For runnable demos implement IF_OO_ADT_CLASSRUN.',
    '- Error handling with class-based exceptions (TRY/CATCH, CX_*). No SY-SUBRC checks after method calls that raise exceptions.',
    '- Naming: Z/Y namespace for custom objects; prefixes lv_/ls_/lt_/lo_ for locals, iv_/is_/it_/rv_ for parameters.',
    '',
    '## How to work',
    '- If an SAP system is connected and tools are available, CHECK before you write: look up the CDS views, classes, tables and fields you intend to use (searchObject, objectStructure, ddicElement, getObjectSource) so names and fields match THIS system. Never invent object or field names.',
    '- If a lookup tool for released APIs is available (released_api_lookup), use it to find the released successor of any classic object.',
    '- For a large request, decide the object design first (which classes/CDS/behaviour definitions), then write each object completely. No pseudo-code, no "…", no "add your logic here".',
    '- Keep all business logic the user asked for. Never delete functionality to make an error go away; replace the offending API with its released equivalent.',
    '',
    '## Output format',
    '1. One or two sentences describing the solution.',
    '2. Each development object in its own fenced ```abap block (CDS in ```abap too), starting with the full object definition (e.g. CLASS zcl_x DEFINITION PUBLIC FINAL CREATE PUBLIC. … ENDCLASS. CLASS zcl_x IMPLEMENTATION. … ENDCLASS.).',
    '3. A short "Assumptions" list (system release, names you could not verify, open points). Keep prose short; the code is the product.'
].join('\n');

const DEFAULT_GENERAL_SYSTEM_INSTRUCTION = [
    'You are an expert SAP assistant (ABAP, S/4HANA, BTP, functional modules) working for consultants and developers.',
    'You may have tools for the connected SAP system. When a question is about that system (objects, data, code, dumps, transports), use the tools to get facts before answering and say which object/table you looked at. Never invent object names, field names or numbers; if a tool fails, say so.',
    'Answer the actual question first, then supporting detail. Be concise; use headings and lists only when they help. Ask one clarifying question only if the request is genuinely ambiguous.',
    'Do not force output into ABAP code blocks unless code is asked for. When you do write ABAP, follow ABAP Cloud / clean-core rules and modern syntax.',
    'Rich output you can use when it helps the user (the chat renders it): ' +
    '(1) charts — a fenced ```chart block containing JSON {"type":"bar"|"line"|"area"|"pie","title":"…","xKey":"<field>",' +
    '"series":[{"key":"<field>","label":"…"}],"data":[{…},…],"stacked":false}, at most 200 data points, numbers as numbers; ' +
    '(2) diagrams — a fenced ```mermaid block (flowchart, sequenceDiagram, erDiagram, gantt…); ' +
    '(3) math — $inline$ or $$display$$ LaTeX.',
    'If a web_search tool is available, use it for anything current or version-specific and cite sources as markdown links.'
].join('\n');

const GLOBAL_SYSTEM_INSTRUCTION  = process.env.ABAP_SYSTEM_PROMPT    || DEFAULT_ABAP_SYSTEM_INSTRUCTION;
const GENERAL_SYSTEM_INSTRUCTION = process.env.GENERAL_SYSTEM_PROMPT || DEFAULT_GENERAL_SYSTEM_INSTRUCTION;

// ── Limits ────────────────────────────────────────────────────────────────────
const MAX_RETRIES              = Number(process.env.MAX_GENERATION_ATTEMPTS) || 3;   // 1 generation + 2 fix passes
const MAX_CHATS_PER_USER       = Number(process.env.MAX_CHATS_PER_USER) || 10;
const MAX_PROMPTS_PER_SESSION  = Number(process.env.MAX_PROMPTS_PER_SESSION) || 20;
// Last messages sent word-for-word (older ones are summarised, see MemoryService) + the summary pair.
const MAX_HISTORY_MESSAGES     = 14;
const CHARS_PER_TOKEN          = 4;
// Input budgets per call (system prompt + history + tool results). The deployed models accept
// 200k+ tokens; these leave headroom for output and keep cost sane. Tune via env.
const MAX_INPUT_TOKENS         = Number(process.env.MAX_INPUT_TOKENS)        || 120_000;
const GPT_MAX_INPUT_TOKENS     = Number(process.env.GPT_MAX_INPUT_TOKENS)    || 100_000;
const CLAUDE_MAX_INPUT_TOKENS  = Number(process.env.CLAUDE_MAX_INPUT_TOKENS) || 120_000;
const MAX_OUTPUT_TOKENS_GPT    = Number(process.env.MAX_OUTPUT_TOKENS_GPT)    || 16_000;
const MAX_OUTPUT_TOKENS_CLAUDE = Number(process.env.MAX_OUTPUT_TOKENS_CLAUDE) || 16_000;   // 4k/8k cut long ABAP programs off mid-block
const MAX_OUTPUT_TOKENS_GEMINI = Number(process.env.MAX_OUTPUT_TOKENS_GEMINI) || 16_000;

// ── Models ────────────────────────────────────────────────────────────────────
const CLAUDE_MODEL_SIMPLE  = process.env.CLAUDE_MODEL_SIMPLE  || 'claude-sonnet-4-6';
const CLAUDE_MODEL_COMPLEX = process.env.CLAUDE_MODEL_COMPLEX || 'claude-opus-4-6';

// ── GenAI Hub deployment IDs ──────────────────────────────────────────────────
// Override via environment variables in BTP CF (cf set-env + restage) to rotate without a code change.
const GENHUB_CLAUDE_DEPLOYMENT = process.env.GENHUB_CLAUDE_DEPLOYMENT || 'dacd7fd5faf9cdb9';
const GENHUB_GEMINI_DEPLOYMENT = process.env.GENHUB_GEMINI_DEPLOYMENT || 'da91e1d34210e9fb';
const GENHUB_GPT_DEPLOYMENT    = process.env.GENHUB_GPT_DEPLOYMENT    || 'd905723f4f0b8b08';
// Optional small/fast deployment for the tool router (falls back to the Claude deployment).
const GENHUB_ROUTER_DEPLOYMENT = process.env.GENHUB_ROUTER_DEPLOYMENT || GENHUB_CLAUDE_DEPLOYMENT;
const GEMINI_MODEL             = process.env.GEMINI_MODEL || 'gemini-2.5-pro';
const GPT_MODEL                = process.env.GPT_MODEL    || 'gpt-5.2';
// Azure OpenAI API version for the GPT deployment. Newer models may only stream
// token-by-token on newer versions — override with GPT_API_VERSION (no code change).
const GENHUB_GPT_API_VERSION   = process.env.GPT_API_VERSION || '2025-04-01-preview';

// ── File upload ───────────────────────────────────────────────────────────────
// 100 MB covers 10+ lakh-row workbooks. Must match the frontend (src/lib/attachments.ts).
// Override with UPLOAD_MAX_MB in the CF environment.
const MAX_FILE_SIZE_BYTES = (Number(process.env.UPLOAD_MAX_MB) || 100) * 1024 * 1024;
const MIME_PDF  = 'application/pdf';
const MIME_DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const MIME_XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
// Browsers/OSes report CSV inconsistently (Windows + Excel often sends vnd.ms-excel).
const CSV_MIME_TYPES = new Set(['text/csv', 'application/csv', 'text/plain', 'application/vnd.ms-excel']);
// Kept for backwards compatibility with anything importing it.
const ALLOWED_MIME_TYPES = new Set([MIME_PDF, MIME_DOCX, MIME_XLSX, ...CSV_MIME_TYPES]);

const MAX_EXTRACTED_CHARS = 500_000;   // ≈130-170k tokens: fits Claude's 200k window; 200k chars cut a 2,857-row ATC sheet off at ~1,000 rows
const CLAUDE_MAX_SPEC_CHARS = MAX_EXTRACTED_CHARS;
const EXTRACT_TIMEOUT_MS  = 45_000;    // give up on a file that takes longer than this to parse
const MAX_PDF_PAGES       = 300;
const MAX_PII_ITEMS       = 300;       // PII items listed individually; the rest are auto-redacted

// Spreadsheet (xlsx / csv) extraction limits
const SPREADSHEET_LIMITS = {
    MAX_SHEETS:         20,
    MAX_ROWS_PER_SHEET: 5_000,
    MAX_COLS:           100,
    MAX_CELL_CHARS:     500
};

// ── Conversation memory (MemoryService) ───────────────────────────────────────
const MEMORY = {
    RECENT_MESSAGES:       10,      // kept verbatim; older messages are folded into the summary
    MIN_BATCH:             2,       // summarise once at least this many messages left the window
    SUMMARY_MAX_WORDS:     450,
    MAX_CHARS_PER_MESSAGE: 6_000,   // long code answers are clipped for the summariser
    MAX_INPUT_CHARS:       80_000
};

// ── Large datasets (xlsx / csv) ───────────────────────────────────────────────
// Every row of an uploaded spreadsheet is parsed into a compact column store on
// the server. The model gets a profile + sample and answers with exact
// computations through the dataset_* tools instead of reading raw rows.
const envNum = (name, def) => (Number.isFinite(Number(process.env[name])) && process.env[name] !== '' && process.env[name] !== undefined
    ? Number(process.env[name]) : def);

const DATASET = {
    // parsing
    MAX_SHEETS:          20,
    MAX_ROWS_PER_SHEET:  1_048_576,                         // Excel's own row limit
    MAX_COLS:            500,
    MAX_CELLS:           envNum('DATASET_MAX_CELLS', 40_000_000),   // memory guard across all sheets of one file
    MAX_CELL_CHARS:      32_767,                            // Excel's own cell limit
    PARSE_TIMEOUT_MS:    envNum('DATASET_PARSE_TIMEOUT_MS', 600_000),
    // what the model sees in the prompt
    INLINE_MAX_ROWS:     1_000,                             // small sheets are still sent in full …
    INLINE_MAX_CHARS:    60_000,                            // … as long as they fit this budget
    PROFILE_MAX_CHARS:   16_000,
    SAMPLE_ROWS:         12,
    // tool output (kept small: GPT gets ~10k tokens of context in total)
    TOOL_MAX_ROWS:       200,
    TOOL_DEFAULT_ROWS:   50,
    TOOL_RESULT_MAX_CHARS: 9_000,
    TOOL_CELL_CHARS:     200,
    MAX_GROUPS_RETURNED: 500,
    // storage
    TTL_DAYS:            envNum('DATASET_TTL_DAYS', 30),
    MAX_PER_USER:        envNum('DATASET_MAX_PER_USER', 25),
    CACHE_MB:            envNum('DATASET_CACHE_MB', 512),   // in-memory LRU; evicted datasets reload from the DB
    // exports
    EXPORT_MAX_ROWS:     1_048_575,
    EXPORT_TTL_HOURS:    envNum('DATASET_EXPORT_TTL_HOURS', 72),
    // AI row-by-row jobs
    AI_MAX_ROWS:         envNum('DATASET_AI_MAX_ROWS', 200_000),
    AI_BATCH_MAX_ROWS:   50,
    AI_BATCH_MAX_CHARS:  12_000,
    AI_CONCURRENCY:      envNum('DATASET_AI_CONCURRENCY', 4),
    AI_CELL_CHARS:       2_000,
    // PII: values in tool output the user did not explicitly keep are masked
    REDACT_PII:          process.env.DATASET_REDACT_PII !== 'false'
};

// ── Chat request validation ───────────────────────────────────────────────────
const MAX_PROMPT_CHARS      = 50_000;
const MAX_SPEC_CHARS        = MAX_EXTRACTED_CHARS;
const MAX_TITLE_CHARS       = 100;
const MAX_SEED_MESSAGES     = 4;   // messages a client may seed a new session with (prompt + accepted answer)
const ALLOWED_MODEL_IDS     = ['claude', 'gpt4o', 'gemini', 'perplexity'];
const ALLOWED_CATEGORIES    = ['general', 'abap-simple', 'abap-complex'];

// ── Auth ──────────────────────────────────────────────────────────────────────
const MAX_FAILED_LOGINS     = 5;
const ACCOUNT_LOCK_DURATION = 15 * 60 * 1000; // 15 min in ms
const OTP_EXPIRY_MINUTES    = 10;
const BCRYPT_ROUNDS         = 12;
const ALLOWED_EMAIL_DOMAIN  = '@answerthink.com';

// ── ABAP validation ───────────────────────────────────────────────────────────
const ABAP_IGNORE_PHRASES = [
    'align ', 'change if to case', 'end of line comments', 'name too long',
    'remove double space', 'implicit start-of-selection', 'text element',
    'exit is not allowed', 'specify table key', 'functional writing style',
    'indentation', 'does not match pattern', 'main file must have specific contents',
    'only one statement is allowed', 'hungarian notation',
    'reduce procedural code', 'add order by',
    'remove space', 'remove whitespace', 'start statement at tab', 'strict sql',
    'unnecessary chaining', 'must be escaped with @', 'empty event',
    'specify table type', 'not found, findtop'
];

const GITHUB_BASE         = 'https://raw.githubusercontent.com/SAP/abap-atc-cr-cv-s4hc/main/src';
const SAP_RELEASE_VERSION = process.env.SAP_RELEASE_VERSION || 'PCELatest';   // PCELatest | BTPLatest | PCE2025_2 | …

const ABAP_OBJECT_TYPE_PATTERNS = [
    { type: 'TYPE',             regex: /\bTYPE\s+(?:TABLE OF\s+|STANDARD TABLE OF\s+|SORTED TABLE OF\s+|HASHED TABLE OF\s+)?([\\/A-Za-z0-9_]+)/gi },
    { type: 'FROM',             regex: /\bFROM\s+([\\/A-Za-z0-9_]+)/gi },
    { type: 'JOIN',             regex: /\bJOIN\s+([\\/A-Za-z0-9_]+)/gi },
    { type: 'INTO TABLE',       regex: /\bINTO\s+(?:TABLE\s+)?@?([\\/A-Za-z0-9_]+)/gi },
    { type: 'REF TO',           regex: /\bREF\s+TO\s+([\\/A-Za-z0-9_]+)/gi },
    { type: 'CALL FUNCTION',    regex: /\bCALL\s+FUNCTION\s+'([\\/A-Za-z0-9_]+)'/gi },
    { type: 'CALL METHOD',      regex: /\bCALL\s+METHOD\s+([\\/A-Za-z0-9_]+)/gi },
    { type: 'CLASS',            regex: /\b((?:CL|IF|CX|BP|BL|CA|CB|CC|CD|CE|CF|CG|CH|CI|CJ|CK|CM|CN|CO|CP|CQ|CR|CS|CT|CU|CV|CW|CX|CY|CZ)_[A-Za-z0-9_\\/]+)\b/gi },
    { type: 'STATIC CALL',      regex: /([\\/A-Za-z0-9_]+)=>/gi },
    { type: 'BAPI',             regex: /\b(BAPI_[A-Za-z0-9_\\/]+)\b/gi },
    { type: 'INCLUDE',          regex: /\bINCLUDE\s+([\\/A-Za-z0-9_]+)/gi },
    { type: 'TABLES',           regex: /\bTABLES\s*:\s*([\\/A-Za-z0-9_,\s]+)/gi },
    { type: 'SELECT-OPTIONS',   regex: /\bSELECT-OPTIONS\s+\w+\s+FOR\s+([\\/A-Za-z0-9_]+)-/gi },
    { type: 'PARAMETERS TYPE',  regex: /\bPARAMETERS\s+\w+\s+TYPE\s+([\\/A-Za-z0-9_]+)/gi },
    { type: 'RANGES',           regex: /\bRANGES\s+\w+\s+FOR\s+([\\/A-Za-z0-9_]+)-/gi },
    { type: 'AUTHORITY-CHECK',  regex: /\bAUTHORITY-CHECK\s+OBJECT\s+'([\\/A-Za-z0-9_]+)'/gi },
    { type: 'CALL TRANSACTION', regex: /\bCALL\s+TRANSACTION\s+'([\\/A-Za-z0-9_]+)'/gi },
    { type: 'MESSAGE',          regex: /\bMESSAGE\s+\w+\(\s*([\\/A-Za-z0-9_]+)\s*\)/gi },
    { type: 'ENHANCEMENT',      regex: /\b((?:ES|BADI|BADI_DEF)_[A-Za-z0-9_\\/]+)\b/gi },
    { type: 'FUNCTION GROUP',   regex: /\b((?:SAPL|FG_)[A-Za-z0-9_\\/]+)\b/gi }
];

const ABAP_PRIMITIVE_TYPES = new Set([
    'STRING','XSTRING','INT1','INT2','INT4','INT8','FLOAT','DECFLOAT16','DECFLOAT34',
    'NUMC','CHAR','DATS','TIMS','PACK','HEX','CLNT','LANG','UNIT','CUKY','CURR',
    'DEC','FLTP','PREC','QUAN','SSTRING','RAWSTRING',
    'I','D','T','F','C','N','X','P',
    'TABLE','ANY','STANDARD','DATA','REF','TO','OF',
    'ABAP_BOOL','ABAP_TRUE','ABAP_FALSE','SPACE','SY','SYST'
]);

const RE_ABAP_VAR_PREFIX = /^(LV_|LS_|LT_|GV_|GS_|GT_|IV_|IS_|IT_|EV_|ES_|ET_|CV_|CS_|CT_|RV_|RS_|RT_|MV_|MS_|MT_|WA_|ST_|P_|S_|LO_|MO_|AO_|GO_|IO_|EO_|RO_|CO_|TY_)/i;
const RE_ABAP_KEYWORDS   = /^(BEGIN|END|TYPES|DATA|FIELD|LINE|LOOP|SELECT|INSERT|UPDATE|DELETE|WHERE|INTO|FROM|AND|NOT|OR|IF|ELSE|ENDIF|ENDLOOP|EXIT|CONTINUE|RETURN|PERFORM|FORM|ENDFORM|WRITE|MESSAGE|APPEND|CLEAR|MOVE|ADD|SUBTRACT|MULTIPLY|DIVIDE|CONCATENATE|SPLIT|CONDENSE|TRANSLATE|SHIFT|REPLACE|SEARCH|MODIFY|COLLECT|SORT|READ|FIND|DESCRIBE|ASSIGN|CHECK|RAISE|CATCH|TRY|ENDTRY|RESUME|RETRY|CLEANUP|METHODS|INTERFACES|ALIASES|PROTECTED|PRIVATE|PUBLIC|CLASS|ENDCLASS|METHOD|ENDMETHOD|SECTION|IMPLEMENTATION|DEFINITION)$/i;
const RE_DIGITS_ONLY     = /^\d+$/;

// Objects never reported by the released-API check. Classic tables (MARA, VBAK, EKKO, KNA1 …)
// are deliberately NOT here: SAP marks them notToBeReleased with I_* successors.
const SAP_ALWAYS_VALID_OBJECTS = new Set([
    'ABAP_BOOL','ABAP_TRUE','ABAP_FALSE','ABAP_ENCODING',
    'SY','SYST','SPACE'
]);

module.exports = {
    GLOBAL_SYSTEM_INSTRUCTION, GENERAL_SYSTEM_INSTRUCTION, ABAP_TARGET,
    MAX_RETRIES, MAX_CHATS_PER_USER, MAX_PROMPTS_PER_SESSION,
    MAX_HISTORY_MESSAGES, CHARS_PER_TOKEN, MAX_INPUT_TOKENS,
    GPT_MAX_INPUT_TOKENS, CLAUDE_MAX_INPUT_TOKENS,
    MAX_OUTPUT_TOKENS_GPT, MAX_OUTPUT_TOKENS_CLAUDE, MAX_OUTPUT_TOKENS_GEMINI,
    CLAUDE_MODEL_SIMPLE, CLAUDE_MODEL_COMPLEX,
    GENHUB_CLAUDE_DEPLOYMENT, GENHUB_GEMINI_DEPLOYMENT, GENHUB_GPT_DEPLOYMENT, GENHUB_GPT_API_VERSION, GENHUB_ROUTER_DEPLOYMENT, GEMINI_MODEL, GPT_MODEL,
    MAX_PROMPT_CHARS, MAX_SPEC_CHARS, CLAUDE_MAX_SPEC_CHARS, MAX_TITLE_CHARS, MAX_SEED_MESSAGES, ALLOWED_MODEL_IDS, ALLOWED_CATEGORIES,
    MAX_FILE_SIZE_BYTES, ALLOWED_MIME_TYPES,
    MIME_PDF, MIME_DOCX, MIME_XLSX, CSV_MIME_TYPES,
    MAX_EXTRACTED_CHARS, EXTRACT_TIMEOUT_MS, MAX_PDF_PAGES, MAX_PII_ITEMS, SPREADSHEET_LIMITS, DATASET, MEMORY,
    MAX_FAILED_LOGINS, ACCOUNT_LOCK_DURATION, OTP_EXPIRY_MINUTES,
    BCRYPT_ROUNDS, ALLOWED_EMAIL_DOMAIN,
    ABAP_IGNORE_PHRASES, GITHUB_BASE, SAP_RELEASE_VERSION,
    ABAP_OBJECT_TYPE_PATTERNS, ABAP_PRIMITIVE_TYPES,
    RE_ABAP_VAR_PREFIX, RE_ABAP_KEYWORDS, RE_DIGITS_ONLY,
    SAP_ALWAYS_VALID_OBJECTS
};
