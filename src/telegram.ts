export interface Env {
  DB: D1Database;
  BOT_TOKEN: string;
  WEBHOOK_SECRET: string;
  AUTO_CONFIRM_USER_ID?: string;
}

export async function callTg(
  token: string,
  method: string,
  payload: Record<string, unknown>,
) {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return res.json() as Promise<{
    ok: boolean;
    result?: any;
    description?: string;
    error_code?: number;
  }>;
}

export function escapeHtml(str: string): string {
  return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function mentionHtml(userId: number, name: string): string {
  return `<a href="tg://user?id=${userId}">${escapeHtml(name)}</a>`;
}

export function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

// Lấy thông tin ngày/tháng hiện tại theo múi giờ Việt Nam (UTC+7)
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

  return { year, month, day, hour, minute, monthKey, prevMonthKey, timeStr };
}

export async function isChatAdmin(
  token: string,
  chatId: number,
  userId: number,
): Promise<boolean> {
  const res = await callTg(token, "getChatMember", {
    chat_id: chatId,
    user_id: userId,
  });
  if (!res.ok || !res.result) return false;
  return ["creator", "administrator"].includes(res.result.status);
}
