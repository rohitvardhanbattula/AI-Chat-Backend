using { cuid, managed } from '@sap/cds/common';

namespace sap.aigateway;

entity Users : cuid, managed {
    username     : String(255);
    passwordHash : String(255);
    otp          : String(6);
    otpExpiry    : Timestamp;
    isVerified   : Boolean default false;
    failedLogins : Integer  default 0;
    lockedUntil  : Timestamp;
    promptCount  : Integer  default 0; // total number of prompts sent by this user
    // Set in the admin portal. Empty = the default for everyone (Settings), 0 = unlimited.
    maxChats     : Integer;
    maxMessages  : Integer;   // messages per chat
    plan         : String(40);  // a named limit plan from Settings
    limitsUntil  : Timestamp; // personal limits/plan end here (temporary boost); empty = no end
    blocked      : Boolean  default false;
    blockedNote  : String(255);
}

entity ChatSessions : cuid, managed {
    userId        : String(255);
    title         : String(100);
    selectedModel : String(50);
    functionalspec: LargeString;  // excluded from service projection list queries
    memorySummary : LargeString;  // running summary of older messages (MemoryService)
    summarizedCount : Integer default 0; // how many of the oldest messages the summary covers
}

entity ChatMessages : cuid, managed {
    session_ID : UUID;            // FK to ChatSessions
    role       : String(20) enum { user; assistant; system; tool };
    content    : LargeString;
    modelId    : String(50);
    latency    : Integer;
}

entity Ratings : cuid, managed {
    userId   : String(255);
    modelId  : String(50);
    category : String(100);
    rating   : Integer;           // 1–5
    messageId : UUID;             // the rated ChatMessages.ID (null for ratings made before this field existed)
}

entity RefreshTokens : cuid, managed {
    userId    : String(255);
    tokenHash : String(255);      // SHA-256 of the refresh token
    expiresAt : Timestamp;
    revoked   : Boolean default false;
}
entity Destinations : cuid, managed {
    name        : String(200) not null; // must match the BTP Destination name exactly
    description : String(255);          // free-text, shown in the dropdown as a hint
    isActive    : Boolean default true;  // inactive destinations are hidden from the dropdown
}
// ── Uploaded spreadsheets (any size) ────────────────────────────────────────
// Internal tables: not exposed through AIService. `content` holds the gzipped
// column store (see srv/lib/data/store.js); 1 lakh rows is typically 1-10 MB.
entity Datasets : cuid, managed {
    userId     : String(255) not null;
    fileName   : String(255);
    kind       : String(10);          // xlsx | csv
    sheetCount : Integer;
    rowCount   : Integer;
    sizeBytes  : Integer;
    content    : LargeBinary;
    expiresAt  : Timestamp;
}

// Generated downloads (dataset_export tool)
entity DatasetFiles : cuid, managed {
    dataset_ID : UUID;
    userId     : String(255) not null;
    fileName   : String(255);
    mimeType   : String(150);
    sizeBytes  : Integer;
    content    : LargeBinary;
    expiresAt  : Timestamp;
}

// Background AI row-processing jobs (dataset_ai_process tool)
entity DatasetJobs : cuid, managed {
    dataset_ID   : UUID;
    userId       : String(255) not null;
    sheet        : String(255);
    outputColumn : String(100);
    status       : String(20);         // running | done | failed | cancelled
    total        : Integer;
    processed    : Integer;
    failed       : Integer;
    message      : String(1000);
    startedAt    : Timestamp;
    finishedAt   : Timestamp;
}

// Images attached to chat messages (vision input). Owner-only, expire after 30 days.
entity ChatImages : cuid, managed {
    userId    : String(255) not null;
    fileName  : String(255);
    mimeType  : String(50);
    sizeBytes : Integer;
    content   : LargeBinary;
    expiresAt : Timestamp;
}

// Which answer a user kept on the comparison screen (model arena / leaderboard).
entity Preferences : cuid, managed {
    userId      : String(255);
    category    : String(100);
    winnerModel : String(50);
    loserModel  : String(50);
    blind       : Boolean default false;   // model names were hidden when the user chose
    promptChars : Integer;
}

// Team snippet library: verified code users saved for reuse.
entity Snippets : cuid, managed {
    userId     : String(255);
    ownerName  : String(255);
    title      : String(200);
    objectName : String(60);
    objectType : String(10);
    source     : LargeString;
    note       : String(1000);
    shared     : Boolean default false;    // visible to every user of the app
}

// One row per generated answer: what it cost (estimated tokens) and how verification went.
entity UsageEvents : cuid, managed {
    userId       : String(255);
    modelId      : String(50);
    category     : String(100);
    route        : String(20);    // stream-chat | stream-compare | eval
    inputTokens  : Integer;       // estimated from characters
    outputTokens : Integer;       // estimated from characters
    latencyMs    : Integer;
    attempts     : Integer;
    outcome      : String(20);    // clean | fixed | issues | no-abap | general | error
    sapStatus    : String(20);    // passed | failed | unavailable | skipped
}

// Results of running the fixed ABAP test set against a model.
entity EvalRuns : cuid, managed {
    runId      : UUID;            // all models of one run share it
    modelId    : String(50);
    total      : Integer;
    clean      : Integer;         // passed every check on the first attempt
    fixed      : Integer;         // passed after a fix pass
    issues     : Integer;         // issues remained
    errors     : Integer;         // the model call failed
    avgLatency : Integer;
    details    : LargeString;     // JSON per prompt
}

// Admin portal storage, one table for three kinds of rows:
//   setting  name = setting name, value = JSON           (one row per key)
//   prompt   name = prompt name, value = text            (one row per saved version)
//   audit    name = action,      value = JSON details    (one row per admin change)
entity AdminData : cuid, managed {
    kind  : String(20);
    name  : String(120);
    value : LargeString;
    note  : String(500);
    actor : String(255);
}
