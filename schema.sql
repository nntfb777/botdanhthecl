CREATE TABLE IF NOT EXISTS groups (
    chat_id INTEGER PRIMARY KEY,
    title TEXT,
    max_limit INTEGER DEFAULT 2,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS active_sessions (
    chat_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    user_name TEXT NOT NULL,
    card_minutes INTEGER NOT NULL,
    status TEXT NOT NULL,          -- 'PENDING' | 'ACTIVE'
    is_force INTEGER DEFAULT 0,    -- 0 | 1
    warned INTEGER DEFAULT 0,      -- 0 | 1
    reply_chat_id INTEGER,
    reply_message_id INTEGER,
    command_message_id INTEGER,
    created_at INTEGER NOT NULL,
    started_at INTEGER,
    PRIMARY KEY (chat_id, user_id)
);

CREATE TABLE IF NOT EXISTS shift_stats (
    chat_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    user_name TEXT NOT NULL,
    card_5 INTEGER DEFAULT 0,
    card_10 INTEGER DEFAULT 0,
    card_30 INTEGER DEFAULT 0,
    total INTEGER DEFAULT 0,
    PRIMARY KEY (chat_id, user_id)
);

CREATE TABLE IF NOT EXISTS overtime_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    user_name TEXT NOT NULL,
    card_minutes INTEGER NOT NULL,
    actual_minutes INTEGER NOT NULL,
    month_key TEXT NOT NULL,
    created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_status ON active_sessions(status, started_at, created_at);
CREATE INDEX IF NOT EXISTS idx_overtime_chat_month ON overtime_logs(chat_id, month_key);