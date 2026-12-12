-- 1. Quản lý cấu hình từng nhóm
CREATE TABLE IF NOT EXISTS groups (
    chat_id INTEGER PRIMARY KEY,
    title TEXT,
    max_limit INTEGER DEFAULT 2,
    updated_at INTEGER NOT NULL
);

-- 2. Danh sách người đang chờ duyệt (PENDING) hoặc đang ra ngoài (ACTIVE)
CREATE TABLE IF NOT EXISTS active_sessions (
    chat_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    user_name TEXT NOT NULL,
    card_minutes INTEGER NOT NULL,      -- 5, 10, 30
    status TEXT NOT NULL,               -- 'PENDING' | 'ACTIVE'
    is_force INTEGER DEFAULT 0,         -- 0: trong giới hạn, 1: xin đi vượt giới hạn
    warned INTEGER DEFAULT 0,           -- 0: chưa nhắc 30s, 1: đã nhắc
    reply_message_id INTEGER,           -- ID tin nhắn của bot để sửa/xóa khi cần
    created_at INTEGER NOT NULL,        -- Unix timestamp (giây) tạo lệnh
    started_at INTEGER,                 -- Unix timestamp (giây) bắt đầu tính giờ
    PRIMARY KEY (chat_id, user_id)
);

-- 3. Thống kê lượt đi trong ca hiện tại (reset lúc 07:50 và 19:50)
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

-- 4. Lịch sử lố giờ (lưu theo tháng để báo cáo & tự động dọn dẹp)
CREATE TABLE IF NOT EXISTS overtime_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    user_name TEXT NOT NULL,
    card_minutes INTEGER NOT NULL,
    actual_minutes INTEGER NOT NULL,
    month_key TEXT NOT NULL,            -- Định dạng 'YYYY-MM' (VD: '2026-12')
    created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_status ON active_sessions(status, started_at, created_at);
CREATE INDEX IF NOT EXISTS idx_overtime_chat_month ON overtime_logs(chat_id, month_key);