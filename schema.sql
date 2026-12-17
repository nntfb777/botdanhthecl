CREATE TABLE IF NOT EXISTS groups (
  chat_id INTEGER PRIMARY KEY,
  title TEXT,
  card_minutes INTEGER NOT NULL DEFAULT 5,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS active_sessions (
  chat_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  user_name TEXT NOT NULL,
  card_minutes INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING', -- 'PENDING' | 'ACTIVE'
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  tg_started_at INTEGER, -- Mốc thời gian gốc từ Telegram để chống lệch khi biến động mạng
  reply_message_id INTEGER,
  warned INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (chat_id, user_id)
);

CREATE TABLE IF NOT EXISTS shift_stats (
  chat_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  user_name TEXT NOT NULL,
  date_key TEXT NOT NULL, -- YYYY-MM-DD (GMT+7)
  shift_key TEXT NOT NULL, -- 'day' | 'night'
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (chat_id, user_id, date_key, shift_key)
);

CREATE TABLE IF NOT EXISTS overtime_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  user_name TEXT NOT NULL,
  card_minutes INTEGER NOT NULL,
  actual_minutes INTEGER NOT NULL,
  month_key TEXT NOT NULL, -- YYYY-MM (GMT+7)
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS retry_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL DEFAULT 'normal', -- 'normal' | 'warn_30s'
  method TEXT NOT NULL,                 -- 'sendMessage' | 'editMessageText'
  chat_id INTEGER,
  user_id INTEGER,
  payload_json TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_retry_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_retry_queue_due
  ON retry_queue(next_retry_at, expires_at);
CREATE INDEX IF NOT EXISTS idx_active_sessions_status ON active_sessions(status);
CREATE INDEX IF NOT EXISTS idx_overtime_logs_chat_month ON overtime_logs(chat_id, month_key);