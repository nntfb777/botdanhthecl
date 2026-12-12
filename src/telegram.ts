export interface Env {
  DB: D1Database;
  BOT_TOKEN: string;
  WEBHOOK_SECRET?: string;
  AUTO_CONFIRM_USER_ID?: string;
}

export const CARD_TYPES: Record<string, number> = {
  "1": 5,
  "2": 10,
  "3": 30,
};

export const WARNING_BEFORE = 0.5;
export const LIMIT_AFTER = 5;
export const DEFAULT_LIMIT = 2;
export const SHIFT_RESET_TIMES = ["07:50", "19:50"] as const;

export const FORCE_BUTTON = "⚠️ Xác nhận bàn giao và xin phép";
export const CANCEL_BUTTON = "❌ Tôi không đi";

export function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

// Giữ nguyên công thức trừ 30 giây từ utils.elapsed_minutes trong repo gốc
export function elapsedMinutes(startedAtSec: number, ts = nowSec()): number {
  const seconds = ts - startedAtSec - 30;
  return Math.max(0, Math.floor(seconds / 60));
}

export function escapeHtml(str: string): string {
  return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function mentionHtml(userId: number, name: string): string {
  return `<a href="tg://user?id=${userId}">${escapeHtml(name)}</a>`;
}

export function getVnTimeInfo(unixSec = nowSec()) {
  const vnDate = new Date((unixSec + 7 * 3600) * 1000);
  const year = vnDate.getUTCFullYear();
  const month = vnDate.getUTCMonth() + 1;
  const day = vnDate.getUTCDate();
  const hour = vnDate.getUTCHours();
  const minute = vnDate.getUTCMinutes();

  const monthKey = `${year}-${String(month).padStart(2, "0")}`;
  const prevMonthDate = new Date(Date.UTC(year, month - 2, 1));
  const prevMonthKey = `${prevMonthDate.getUTCFullYear()}-${String(prevMonthDate.getUTCMonth() + 1).padStart(2, "0")}`;

  const timeStr = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
  const dateTimeStr = `${String(day).padStart(2, "0")}/${String(month).padStart(2, "0")}/${year} ${timeStr}`;

  return {
    year,
    month,
    day,
    hour,
    minute,
    monthKey,
    prevMonthKey,
    timeStr,
    dateTimeStr,
  };
}

export function getVnShiftRange(unixSec = nowSec()) {
  const info = getVnTimeInfo(unixSec);
  const nowMinOfDay = info.hour * 60 + info.minute;
  const t1 = 7 * 60 + 50; // 07:50
  const t2 = 19 * 60 + 50; // 19:50

  // Tính mốc bắt đầu ca theo giờ VN (trả về chuỗi DD/MM/YYYY HH:MM giống utils.get_shift_range)
  const vnNow = new Date((unixSec + 7 * 3600) * 1000);
  let startSec: number;
  if (nowMinOfDay >= t1 && nowMinOfDay < t2) {
    startSec = Math.floor(
      Date.UTC(
        vnNow.getUTCFullYear(),
        vnNow.getUTCMonth(),
        vnNow.getUTCDate(),
        0,
        50,
        0,
      ) / 1000,
    );
  } else if (nowMinOfDay >= t2) {
    startSec = Math.floor(
      Date.UTC(
        vnNow.getUTCFullYear(),
        vnNow.getUTCMonth(),
        vnNow.getUTCDate(),
        12,
        50,
        0,
      ) / 1000,
    );
  } else {
    startSec = Math.floor(
      Date.UTC(
        vnNow.getUTCFullYear(),
        vnNow.getUTCMonth(),
        vnNow.getUTCDate() - 1,
        12,
        50,
        0,
      ) / 1000,
    );
  }

  return {
    startStr: getVnTimeInfo(startSec).dateTimeStr,
    nowStr: info.dateTimeStr,
  };
}

export async function callTg(
  token: string,
  method: string,
  payload: Record<string, unknown>,
) {
  if (!token) {
    console.error(`[callTg:${method}] Thiếu BOT_TOKEN`);
    return { ok: false, description: "Missing BOT_TOKEN" };
  }
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  try {
    const json = JSON.parse(text);
    if (!res.ok || !json.ok) {
      console.error(`[callTg:${method}] HTTP ${res.status}:`, json);
    }
    return json as {
      ok: boolean;
      result?: any;
      description?: string;
      error_code?: number;
    };
  } catch {
    console.error(`[callTg:${method}] HTTP ${res.status} non-JSON:`, text);
    return { ok: false, description: text, error_code: res.status };
  }
}
