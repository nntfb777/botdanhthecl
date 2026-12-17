import {
  Env,
  ERROR_REPORT_CHAT_ID,
  callTg,
  notifyErrorGroup,
  nowSec,
} from "./telegram";

export type RetryKind = "normal" | "warn_30s";
export type RetryMethod = "sendMessage" | "editMessageText";

const NORMAL_MAX_RETRY_SEC = 120; // Hủy nếu quá 2 phút (120 giây)
const WARN_30S_MAX_RETRY_SEC = 30; // Hủy nếu quá 30 giây
const BACKOFF_DELAYS_SEC = [2, 5, 10, 20, 30, 30];

function computeNextDelaySec(attempts: number): number {
  const idx = Math.min(Math.max(0, attempts), BACKOFF_DELAYS_SEC.length - 1);
  return BACKOFF_DELAYS_SEC[idx];
}

/**
 * Thử gửi ngay 1 lần; nếu gặp lỗi tạm thời (không phải 403) thì đưa vào bảng tạm retry_queue
 * để xếp hàng xử lý mà không làm kẹt request/cron hiện tại.
 */
export async function sendOrEnqueue(
  env: Env,
  params: {
    kind: RetryKind;
    method: RetryMethod;
    payload: Record<string, unknown>;
    chatId?: number | null;
    userId?: number | null;
    customExpiresAt?: number;
  },
): Promise<{
  ok: boolean;
  queued: boolean;
  result?: any;
  error_code?: number;
  description?: string;
}> {
  const res = await callTg(env.BOT_TOKEN, params.method, params.payload, 1);
  if (res.ok) {
    return { ok: true, queued: false, result: res.result };
  }

  // Bị chặn/kick khỏi nhóm hoặc lỗi không thể phục hồi bằng retry
  if (res.error_code === 403) {
    return {
      ok: false,
      queued: false,
      error_code: res.error_code,
      description: res.description,
    };
  }

  const now = nowSec();
  const ttlSec =
    params.kind === "warn_30s" ? WARN_30S_MAX_RETRY_SEC : NORMAL_MAX_RETRY_SEC;
  const expiresAt =
    typeof params.customExpiresAt === "number"
      ? Math.min(now + ttlSec, params.customExpiresAt)
      : now + ttlSec;

  if (expiresAt <= now) {
    return {
      ok: false,
      queued: false,
      error_code: res.error_code,
      description: res.description,
    };
  }

  const nextRetryAt = Math.min(expiresAt, now + computeNextDelaySec(0));

  try {
    await env.DB.prepare(
      `INSERT INTO retry_queue (
         kind, method, chat_id, user_id, payload_json, attempts, next_retry_at, expires_at, created_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6, ?7, ?8)`,
    )
      .bind(
        params.kind,
        params.method,
        params.chatId ??
          (typeof params.payload.chat_id === "number"
            ? params.payload.chat_id
            : null),
        params.userId ?? null,
        JSON.stringify(params.payload),
        nextRetryAt,
        expiresAt,
        now,
      )
      .run();

    return {
      ok: false,
      queued: true,
      error_code: res.error_code,
      description: res.description,
    };
  } catch (dbErr) {
    console.error("[retryQueue:enqueue] Lỗi ghi bảng tạm retry_queue:", dbErr);
    await notifyErrorGroup(env.BOT_TOKEN, "retryQueue:enqueue", dbErr, {
      kind: params.kind,
      method: params.method,
      chat_id: params.chatId ?? null,
      user_id: params.userId ?? null,
    });
    return {
      ok: false,
      queued: false,
      error_code: res.error_code,
      description: res.description,
    };
  }
}

/**
 * Quét và xử lý các tin nhắn đang xếp hàng trong bảng tạm retry_queue.
 * Gọi trong mỗi lượt cron * * * * *.
 */
export async function flushRetryQueue(env: Env): Promise<void> {
  const now = nowSec();

  // 1. Xóa ngay các bản ghi đã quá hạn (quá 30s với warn_30s, quá 2 phút với normal)
  let expiredRows: Array<{
    id: number;
    kind: string;
    method: string;
    chat_id: number | null;
    user_id: number | null;
    attempts: number;
  }> = [];

  try {
    const expiredRes = await env.DB.prepare(
      `SELECT id, kind, method, chat_id, user_id, attempts
       FROM retry_queue
       WHERE expires_at <= ?1`,
    )
      .bind(now)
      .all<{
        id: number;
        kind: string;
        method: string;
        chat_id: number | null;
        user_id: number | null;
        attempts: number;
      }>();
    expiredRows = expiredRes.results || [];
  } catch (err) {
    console.error("[retryQueue:queryExpired] Lỗi:", err);
  }

  for (const row of expiredRows) {
    try {
      await env.DB.prepare(`DELETE FROM retry_queue WHERE id = ?1`)
        .bind(row.id)
        .run();

      if (row.kind === "normal") {
        await notifyErrorGroup(
          env.BOT_TOKEN,
          "retryQueue:expiredNormal",
          `Hủy gửi ${row.method} sau hơn 2 phút (attempts=${row.attempts})`,
          {
            queue_id: row.id,
            chat_id: row.chat_id,
            user_id: row.user_id,
            method: row.method,
          },
        );
      }
    } catch (err) {
      console.error(`[retryQueue:deleteExpired] Lỗi id=${row.id}:`, err);
    }
  }

  // 2. Lấy các tin đến lượt thử lại và chưa quá hạn (giới hạn mỗi lượt quét để tránh nghẽn)
  let dueRows: Array<{
    id: number;
    kind: RetryKind;
    method: RetryMethod;
    chat_id: number | null;
    user_id: number | null;
    payload_json: string;
    attempts: number;
    expires_at: number;
  }> = [];

  try {
    const dueRes = await env.DB.prepare(
      `SELECT id, kind, method, chat_id, user_id, payload_json, attempts, expires_at
       FROM retry_queue
       WHERE next_retry_at <= ?1 AND expires_at > ?1
       ORDER BY id ASC
       LIMIT 30`,
    )
      .bind(now)
      .all<{
        id: number;
        kind: RetryKind;
        method: RetryMethod;
        chat_id: number | null;
        user_id: number | null;
        payload_json: string;
        attempts: number;
        expires_at: number;
      }>();
    dueRows = dueRes.results || [];
  } catch (err) {
    console.error("[retryQueue:queryDue] Lỗi:", err);
    await notifyErrorGroup(env.BOT_TOKEN, "retryQueue:queryDue", err);
    return;
  }

  for (const item of dueRows) {
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(item.payload_json);
    } catch {
      await env.DB.prepare(`DELETE FROM retry_queue WHERE id = ?1`)
        .bind(item.id)
        .run();
      continue;
    }

    const res = await callTg(env.BOT_TOKEN, item.method, payload, 0);

    // Nếu trước lúc gửi đã lố giờ (với warn_30s) hoặc đã quá hạn thì xóa luôn không gửi trễ
    const afterNow = nowSec();
    if (afterNow >= item.expires_at) {
      await env.DB.prepare(`DELETE FROM retry_queue WHERE id = ?1`)
        .bind(item.id)
        .run();
      if (item.kind === "normal" && !res.ok) {
        await notifyErrorGroup(
          env.BOT_TOKEN,
          "retryQueue:timeoutAfterAttempt",
          res.description || "Hết thời gian 2 phút khi thử lại",
          { queue_id: item.id, chat_id: item.chat_id, user_id: item.user_id },
        );
      }
      continue;
    }

    if (res.ok || res.error_code === 403) {
      await env.DB.prepare(`DELETE FROM retry_queue WHERE id = ?1`)
        .bind(item.id)
        .run();
      if (!res.ok && res.error_code === 403 && item.chat_id) {
        try {
          await env.DB.prepare(`DELETE FROM groups WHERE chat_id = ?1`)
            .bind(item.chat_id)
            .run();
        } catch {
          // Bỏ qua nếu lỗi dọn group 403
        }
      }
      continue;
    }

    const nextAttempts = item.attempts + 1;
    const nextRetryAt = Math.min(
      item.expires_at,
      afterNow + computeNextDelaySec(nextAttempts),
    );

    if (nextRetryAt >= item.expires_at) {
      await env.DB.prepare(`DELETE FROM retry_queue WHERE id = ?1`)
        .bind(item.id)
        .run();
      if (item.kind === "normal") {
        await notifyErrorGroup(
          env.BOT_TOKEN,
          "retryQueue:gaveUpBeforeExpiry",
          res.description || "Không thể gửi lại trong khung 2 phút",
          {
            queue_id: item.id,
            chat_id: item.chat_id ?? ERROR_REPORT_CHAT_ID,
            user_id: item.user_id,
          },
        );
      }
    } else {
      await env.DB.prepare(
        `UPDATE retry_queue
         SET attempts = ?1, next_retry_at = ?2
         WHERE id = ?3`,
      )
        .bind(nextAttempts, nextRetryAt, item.id)
        .run();
    }
  }
}
