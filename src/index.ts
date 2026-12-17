export interface Env {
  BOT_TOKEN: string;
  DB: D1Database;
  WEBHOOK_SECRET?: string;
  AUTO_CONFIRM_USER_ID?: string;
  ERROR_REPORT_CHAT_ID?: string;
}

export const ERROR_REPORT_CHAT_ID = 5426154256;

export const DEFAULT_LIMIT = 2;
export const LIMIT_AFTER = 5; // Ngưỡng lố giờ tính thêm sau số phút thẻ
export const WARNING_BEFORE = 30; // Cảnh báo 30 giây cuối trước khi hết giờ thẻ
export const SHIFT_RESET_TIMES = ["07:50", "19:50"] as const;

export const CARD_TYPES: Record<string, number> = {
  "1": 5,
  "2": 10,
  "3": 30,
};

export const FORCE_BUTTON = "✅ Vẫn đi ra ngoài";
export const CANCEL_BUTTON = "❌ Hủy yêu cầu";

export interface TgApiResponse<T = any> {
  ok: boolean;
  result?: T;
  description?: string;
  error_code?: number;
  parameters?: {
    retry_after?: number;
  };
}

export function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

/**
 * Giữ công thức trừ 30 giây theo quy ước thời gian của bot, chống số âm khi endTs < startedAtSec.
 */
export function elapsedMinutes(
  startedAtSec: number,
  endTs: number = nowSec(),
): number {
  const start = Number.isFinite(startedAtSec) ? Math.floor(startedAtSec) : 0;
  const rawEnd = Number.isFinite(endTs) ? Math.floor(endTs) : nowSec();
  const safeEnd = Math.max(start, rawEnd);
  const seconds = safeEnd - start - 30;
  return Math.max(0, Math.floor(seconds / 60));
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function mentionHtml(userId: number, name: string): string {
  const safeName = escapeHtml(name || String(userId));
  return `<a href="tg://user?id=${userId}">${safeName}</a>`;
}

/**
 * Trả về thông tin ngày giờ theo múi giờ Việt Nam (GMT+7) từ Unix timestamp (giây).
 */
export function getVnTimeInfo(unixSec: number = nowSec()): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  dateKey: string;
  monthKey: string;
  prevMonthKey: string;
  timeStr: string;
  dateTimeStr: string;
} {
  const vnDate = new Date((unixSec + 7 * 3600) * 1000);
  const year = vnDate.getUTCFullYear();
  const month = vnDate.getUTCMonth() + 1;
  const day = vnDate.getUTCDate();
  const hour = vnDate.getUTCHours();
  const minute = vnDate.getUTCMinutes();
  const second = vnDate.getUTCSeconds();

  const pad2 = (n: number) => String(n).padStart(2, "0");
  const dateKey = `${year}-${pad2(month)}-${pad2(day)}`;
  const monthKey = `${year}-${pad2(month)}`;

  const prevMonthDate = new Date(Date.UTC(year, month - 2, 1));
  const prevMonthKey = `${prevMonthDate.getUTCFullYear()}-${pad2(prevMonthDate.getUTCMonth() + 1)}`;

  const timeStr = `${pad2(hour)}:${pad2(minute)}`;
  const dateTimeStr = `${pad2(day)}/${pad2(month)}/${year} ${timeStr}`;

  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    dateKey,
    monthKey,
    prevMonthKey,
    timeStr,
    dateTimeStr,
  };
}

/**
 * Trả về khoảng thời gian đầu ca (07:50 hoặc 19:50 GMT+7) tới thời điểm hiện tại.
 */
export function getVnShiftRange(unixSec: number = nowSec()): {
  startSec: number;
  nowSec: number;
  startStr: string;
  nowStr: string;
} {
  const info = getVnTimeInfo(unixSec);
  const nowMinOfDay = info.hour * 60 + info.minute;
  const t1 = 7 * 60 + 50; // 07:50
  const t2 = 19 * 60 + 50; // 19:50

  let shiftStartVnMs: number;
  if (nowMinOfDay >= t1 && nowMinOfDay < t2) {
    shiftStartVnMs = Date.UTC(info.year, info.month - 1, info.day, 7, 50, 0);
  } else if (nowMinOfDay >= t2) {
    shiftStartVnMs = Date.UTC(info.year, info.month - 1, info.day, 19, 50, 0);
  } else {
    shiftStartVnMs = Date.UTC(
      info.year,
      info.month - 1,
      info.day - 1,
      19,
      50,
      0,
    );
  }

  const startSec = Math.floor(shiftStartVnMs / 1000) - 7 * 3600;
  const startInfo = getVnTimeInfo(startSec);

  return {
    startSec,
    nowSec: unixSec,
    startStr: startInfo.dateTimeStr,
    nowStr: info.dateTimeStr,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Gọi Telegram Bot API kèm retry nhẹ khi gặp 429, 5xx hoặc lỗi mạng tạm thời,
 * và tự gỡ reply_to_message_id nếu tin nhắn được reply không còn tồn tại.
 */
export async function callTg<T = any>(
  token: string,
  method: string,
  payload: Record<string, unknown> = {},
  maxRetries = 2,
): Promise<TgApiResponse<T>> {
  if (!token) {
    return { ok: false, description: "Missing BOT_TOKEN" };
  }

  const url = `https://api.telegram.org/bot${token}/${method}`;
  let currentPayload: Record<string, unknown> = { ...payload };
  let lastError = "Unknown Telegram API error";

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const resp = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(currentPayload),
      });

      let data: TgApiResponse<T>;
      try {
        data = (await resp.json()) as TgApiResponse<T>;
      } catch {
        lastError = `Invalid JSON response (HTTP ${resp.status})`;
        if (attempt < maxRetries && resp.status >= 500) {
          await sleep(400 * (attempt + 1));
          continue;
        }
        return {
          ok: false,
          error_code: resp.status,
          description: lastError,
        };
      }

      if (data.ok) {
        return data;
      }

      // Nếu tin nhắn được reply không tồn tại thì thử gửi lại không kèm reply_to_message_id
      if (
        method === "sendMessage" &&
        currentPayload.reply_to_message_id &&
        typeof data.description === "string" &&
        data.description.toLowerCase().includes("reply")
      ) {
        const { reply_to_message_id: _ignored, ...rest } = currentPayload;
        currentPayload = rest;
        continue;
      }

      const code = data.error_code ?? resp.status;
      if (code === 403) {
        return data;
      }

      if (code === 429 && attempt < maxRetries) {
        const retryAfterSec =
          typeof data.parameters?.retry_after === "number" &&
          data.parameters.retry_after > 0
            ? Math.min(data.parameters.retry_after, 10)
            : 1;
        await sleep(retryAfterSec * 1000);
        continue;
      }

      if (code >= 500 && attempt < maxRetries) {
        await sleep(400 * (attempt + 1));
        continue;
      }

      return data;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      if (attempt < maxRetries) {
        await sleep(400 * (attempt + 1));
        continue;
      }
    }
  }

  return {
    ok: false,
    description: lastError,
  };
}

/**
 * Gửi thông báo lỗi / đối chiếu về nhóm quản trị (mặc định 5426154256).
 */
export async function notifyErrorGroup(
  token: string,
  tag: string,
  err: unknown,
  meta?: Record<string, unknown>,
  targetChatId: number = ERROR_REPORT_CHAT_ID,
): Promise<void> {
  if (!token) return;
  const rawChatId = meta?.chatId ?? meta?.chat_id;
  if (Number(rawChatId) === targetChatId) return;

  const errMsg =
    err instanceof Error
      ? `${err.name}: ${err.message}`
      : typeof err === "string"
        ? err
        : JSON.stringify(err);

  let text = `🛠️ [${escapeHtml(tag)}]\n${escapeHtml(errMsg)}`;
  if (meta && Object.keys(meta).length > 0) {
    const metaLines = Object.entries(meta)
      .map(([k, v]) => `• ${escapeHtml(k)}: ${escapeHtml(String(v ?? "null"))}`)
      .join("\n");
    text += `\n\n${metaLines}`;
  }

  if (text.length > 4000) {
    text = `${text.slice(0, 3990)}...`;
  }

  try {
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: targetChatId,
        parse_mode: "HTML",
        text,
      }),
    });
  } catch {
    // Tránh ném lỗi ngược làm vỡ luồng chính
  }
}
