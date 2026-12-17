import { buildStat } from "./handlers";
import {
  Env,
  ERROR_REPORT_CHAT_ID,
  LIMIT_AFTER,
  callTg,
  elapsedMinutes,
  getVnTimeInfo,
  mentionHtml,
  notifyErrorGroup,
  nowSec,
} from "./telegram";

const WARN_30S_WINDOW_SEC = 30;
const WARN_30S_MAX_RETRY_SEC = 30;
const NORMAL_MAX_RETRY_SEC = 120;
const BACKOFF_DELAYS_SEC = [2, 5, 10, 20, 30, 30];

type RetryKind = "normal" | "warn_30s";
type RetryMethod = "sendMessage" | "editMessageText";

function nextBackoffSec(attempts: number): number {
  const idx = Math.min(Math.max(0, attempts), BACKOFF_DELAYS_SEC.length - 1);
  return BACKOFF_DELAYS_SEC[idx];
}

async function sendOrEnqueue(
  env: Env,
  params: {
    kind: RetryKind;
    method: RetryMethod;
    payload: Record<string, unknown>;
    chatId: number;
    userId?: number | null;
    customExpiresAt?: number;
  },
): Promise<{ ok: boolean; queued: boolean; error_code?: number }> {
  const res = await callTg(env.BOT_TOKEN, params.method, params.payload, 0);
  if (res.ok) {
    return { ok: true, queued: false };
  }

  if (res.error_code === 403) {
    return { ok: false, queued: false, error_code: 403 };
  }

  const now = nowSec();
  const ttl =
    params.kind === "warn_30s" ? WARN_30S_MAX_RETRY_SEC : NORMAL_MAX_RETRY_SEC;
  const expiresAt =
    typeof params.customExpiresAt === "number"
      ? Math.min(now + ttl, params.customExpiresAt)
      : now + ttl;

  if (expiresAt <= now) {
    return { ok: false, queued: false, error_code: res.error_code };
  }

  const nextRetryAt = Math.min(expiresAt, now + nextBackoffSec(0));
  try {
    await env.DB.prepare(
      `INSERT INTO retry_queue (
         kind, method, chat_id, user_id, payload_json, attempts, next_retry_at, expires_at, created_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6, ?7, ?8)`,
    )
      .bind(
        params.kind,
        params.method,
        params.chatId,
        params.userId ?? null,
        JSON.stringify(params.payload),
        nextRetryAt,
        expiresAt,
        now,
      )
      .run();
    return { ok: false, queued: true, error_code: res.error_code };
  } catch (qErr) {
    console.error("[cron:enqueueRetry] Lỗi ghi retry_queue:", qErr);
    await notifyErrorGroup(env.BOT_TOKEN, "cron:enqueueRetry", qErr, {
      kind: params.kind,
      method: params.method,
      chat_id: params.chatId,
      user_id: params.userId ?? null,
    });
    return { ok: false, queued: false, error_code: res.error_code };
  }
}

async function flushRetryQueue(env: Env): Promise<void> {
  const now = nowSec();

  // 1. Xóa các bản ghi đã quá hạn (quá 30s cho warn_30s, quá 2 phút cho normal)
  let expired: Array<{
    id: number;
    kind: string;
    method: string;
    chat_id: number | null;
    user_id: number | null;
    attempts: number;
  }> = [];
  try {
    const expRes = await env.DB.prepare(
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
    expired = expRes.results || [];
  } catch (err) {
    console.error("[flushRetryQueue:expired] Lỗi:", err);
  }

  for (const row of expired) {
    try {
      await env.DB.prepare(`DELETE FROM retry_queue WHERE id = ?1`)
        .bind(row.id)
        .run();
      if (row.kind === "normal") {
        await notifyErrorGroup(
          env.BOT_TOKEN,
          "retryQueue:expiredNormal",
          `Hủy thử lại ${row.method} sau hơn 2 phút (attempts=${row.attempts})`,
          {
            queue_id: row.id,
            chat_id: row.chat_id ?? ERROR_REPORT_CHAT_ID,
            user_id: row.user_id,
          },
        );
      }
    } catch (err) {
      console.error(`[flushRetryQueue:delExpired] id=${row.id}:`, err);
    }
  }

  // 2. Xử lý các bản ghi đến lượt và chưa quá hạn
  let due: Array<{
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
    due = dueRes.results || [];
  } catch (err) {
    console.error("[flushRetryQueue:due] Lỗi:", err);
    return;
  }

  for (const item of due) {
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
    const afterNow = nowSec();

    if (res.ok || res.error_code === 403 || afterNow >= item.expires_at) {
      await env.DB.prepare(`DELETE FROM retry_queue WHERE id = ?1`)
        .bind(item.id)
        .run();
      if (!res.ok && res.error_code === 403 && item.chat_id) {
        try {
          await env.DB.prepare(`DELETE FROM groups WHERE chat_id = ?1`)
            .bind(item.chat_id)
            .run();
        } catch {
          // Bỏ qua lỗi dọn group 403
        }
      } else if (
        !res.ok &&
        item.kind === "normal" &&
        afterNow >= item.expires_at
      ) {
        await notifyErrorGroup(
          env.BOT_TOKEN,
          "retryQueue:expiredAfterAttempt",
          res.description || "Hết thời gian 2 phút khi thử lại",
          {
            queue_id: item.id,
            chat_id: item.chat_id ?? ERROR_REPORT_CHAT_ID,
            user_id: item.user_id,
          },
        );
      }
      continue;
    }

    const nextAttempts = item.attempts + 1;
    const nextRetryAt = Math.min(
      item.expires_at,
      afterNow + nextBackoffSec(nextAttempts),
    );

    if (nextRetryAt >= item.expires_at) {
      await env.DB.prepare(`DELETE FROM retry_queue WHERE id = ?1`)
        .bind(item.id)
        .run();
      if (item.kind === "normal") {
        await notifyErrorGroup(
          env.BOT_TOKEN,
          "retryQueue:gaveUpNormal",
          res.description || "Hủy thử lại sau hơn 2 phút",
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

export async function handleCron(env: Env, cronExpr: string) {
  try {
    if (cronExpr === "* * * * *") {
      await scanOvertimeAndPending(env);
    } else if (cronExpr === "50 0,12 * * *") {
      await runShift(env);
    } else if (cronExpr === "0 1 1 * *") {
      await runMonthlyReportAndCleanup(env);
    }
  } catch (err) {
    console.error(`[handleCron:${cronExpr}] Lỗi tổng thể:`, err);
    await notifyErrorGroup(env.BOT_TOKEN, `handleCron:${cronExpr}`, err, {
      cron: cronExpr,
    });
  }
}

async function scanOvertimeAndPending(env: Env) {
  await flushRetryQueue(env);

  const ts = nowSec();
  const autoConfirmId = Number(env.AUTO_CONFIRM_USER_ID || "5701226040");

  // 1. Xử lý pending quá 180s (3 phút), giữ nguyên cơ chế AUTO_CONFIRM_USER_ID
  let expiredPending:
    | Array<{
        chat_id: number;
        user_id: number;
        user_name: string;
        card_minutes: number;
        is_force: number;
        reply_chat_id: number | null;
        reply_message_id: number | null;
        command_message_id: number | null;
      }>
    | undefined;
  try {
    const res = await env.DB.prepare(
      `SELECT chat_id, user_id, user_name, card_minutes, is_force, reply_chat_id, reply_message_id, command_message_id
       FROM active_sessions
       WHERE status = 'PENDING' AND (?1 - created_at) >= 180`,
    )
      .bind(ts)
      .all<{
        chat_id: number;
        user_id: number;
        user_name: string;
        card_minutes: number;
        is_force: number;
        reply_chat_id: number | null;
        reply_message_id: number | null;
        command_message_id: number | null;
      }>();
    expiredPending = res.results;
  } catch (err) {
    console.error("[scanOvertimeAndPending] Lỗi truy vấn expiredPending:", err);
    await notifyErrorGroup(
      env.BOT_TOKEN,
      "scanOvertimeAndPending:queryPending",
      err,
    );
    expiredPending = [];
  }

  for (const p of expiredPending || []) {
    try {
      if (p.user_id === autoConfirmId) {
        const col =
          p.card_minutes === 5
            ? "card_5"
            : p.card_minutes === 10
              ? "card_10"
              : "card_30";
        await env.DB.batch([
          env.DB.prepare(
            `UPDATE active_sessions
             SET status = 'ACTIVE', warned = 0, started_at = ?1, tg_started_at = COALESCE(tg_started_at, ?1)
             WHERE chat_id = ?2 AND user_id = ?3`,
          ).bind(ts, p.chat_id, p.user_id),
          env.DB.prepare(
            `INSERT INTO shift_stats (chat_id, user_id, user_name, ${col}, total)
             VALUES (?1, ?2, ?3, 1, 1)
             ON CONFLICT(chat_id, user_id) DO UPDATE SET
               user_name = ?3,
               ${col} = ${col} + 1,
               total = total + 1`,
          ).bind(p.chat_id, p.user_id, p.user_name),
        ]);

        if (p.reply_message_id) {
          await sendOrEnqueue(env, {
            kind: "normal",
            method: "editMessageText",
            chatId: p.chat_id,
            userId: p.user_id,
            payload: {
              chat_id: p.chat_id,
              message_id: p.reply_message_id,
              text: ` ${p.user_name} có thời gian ${p.card_minutes} phút - Đã xác nhận.`,
            },
          });
        }
        continue;
      }

      await env.DB.prepare(
        `DELETE FROM active_sessions WHERE chat_id = ?1 AND user_id = ?2`,
      )
        .bind(p.chat_id, p.user_id)
        .run();

      if (p.reply_message_id) {
        await sendOrEnqueue(env, {
          kind: "normal",
          method: "editMessageText",
          chatId: p.chat_id,
          userId: p.user_id,
          payload: {
            chat_id: p.chat_id,
            message_id: p.reply_message_id,
            text: `❌ ${p.user_name} không xác nhận trong vòng 3 phút.\nYêu cầu đã tự động bị hủy.`,
          },
        });
      }

      await sendOrEnqueue(env, {
        kind: "normal",
        method: "sendMessage",
        chatId: p.chat_id,
        userId: p.user_id,
        payload: {
          chat_id: p.chat_id,
          text: `⚠️ ${p.user_name} đã quá 3 phút nhưng chưa xác nhận bắt đầu.\nYêu cầu đã tự động hủy.`,
          ...(p.command_message_id
            ? { reply_to_message_id: p.command_message_id }
            : {}),
        },
      });
    } catch (err) {
      console.error(
        `[pendingTimeout] Lỗi xử lý pending chat_id=${p.chat_id} user_id=${p.user_id}:`,
        err,
      );
      await notifyErrorGroup(env.BOT_TOKEN, "pendingTimeout:item", err, {
        chat_id: p.chat_id,
        user_id: p.user_id,
      });
    }
  }

  // 2. Quét user ACTIVE: cảnh báo 30s theo mốc thời gian thực tế gửi trên Telegram & lố giờ sau card + 5 phút
  let activeUsers:
    | Array<{
        chat_id: number;
        user_id: number;
        user_name: string;
        card_minutes: number;
        warned: number;
        reply_chat_id: number | null;
        reply_message_id: number | null;
        started_at: number;
        tg_started_at?: number | null;
      }>
    | undefined;
  try {
    const res = await env.DB.prepare(
      `SELECT chat_id, user_id, user_name, card_minutes, warned, reply_chat_id, reply_message_id, started_at, tg_started_at
       FROM active_sessions
       WHERE status = 'ACTIVE' AND started_at IS NOT NULL`,
    )
      .bind()
      .all<{
        chat_id: number;
        user_id: number;
        user_name: string;
        card_minutes: number;
        warned: number;
        reply_chat_id: number | null;
        reply_message_id: number | null;
        started_at: number;
        tg_started_at?: number | null;
      }>();
    activeUsers = res.results;
  } catch (err) {
    console.error("[scanOvertimeAndPending] Lỗi truy vấn activeUsers:", err);
    await notifyErrorGroup(
      env.BOT_TOKEN,
      "scanOvertimeAndPending:queryActive",
      err,
    );
    activeUsers = [];
  }

  const { monthKey } = getVnTimeInfo(ts);

  for (const u of activeUsers || []) {
    try {
      const elapsed = elapsedMinutes(u.started_at, ts);
      const limit = u.card_minutes + LIMIT_AFTER;
      const targetChatId = u.reply_chat_id ?? u.chat_id;

      // Cảnh báo còn 30 giây: tính theo mốc gửi thực tế trên Telegram (tg_started_at), chỉ báo khi chưa hết/lố thẻ
      const tgStart =
        typeof u.tg_started_at === "number" && u.tg_started_at > 0
          ? u.tg_started_at
          : u.started_at;
      const safeTs = Math.max(tgStart, ts);
      const tgElapsedSec = safeTs - tgStart;
      const cardDeadlineSec = tgStart + u.card_minutes * 60;
      const warnStartSec = Math.max(
        tgStart,
        cardDeadlineSec - WARN_30S_WINDOW_SEC,
      );

      if (
        u.warned === 0 &&
        safeTs >= warnStartSec &&
        safeTs < cardDeadlineSec
      ) {
        // Đánh dấu warned = 1 sớm để chặn spam lặp khi ngắt/nối lại kết nối
        await env.DB.prepare(
          `UPDATE active_sessions
           SET warned = 1
           WHERE chat_id = ?1 AND user_id = ?2 AND status = 'ACTIVE'`,
        )
          .bind(u.chat_id, u.user_id)
          .run();

        const warnRes = await sendOrEnqueue(env, {
          kind: "warn_30s",
          method: "sendMessage",
          chatId: targetChatId,
          userId: u.user_id,
          customExpiresAt: Math.min(
            safeTs + WARN_30S_MAX_RETRY_SEC,
            cardDeadlineSec,
          ),
          payload: {
            chat_id: targetChatId,
            ...(u.reply_message_id
              ? { reply_to_message_id: u.reply_message_id }
              : {}),
            parse_mode: "HTML",
            text: `${mentionHtml(u.user_id, u.user_name)} còn 30 giây nữa sẽ lố giờ.\nNhớ đánh thẻ /ok nhé.`,
          },
        });

        if (!warnRes.ok && warnRes.error_code === 403) {
          await env.DB.prepare(`DELETE FROM groups WHERE chat_id = ?1`)
            .bind(u.chat_id)
            .run();
        }
      } else if (
        u.warned === 0 &&
        safeTs >= cardDeadlineSec &&
        tgElapsedSec >= u.card_minutes * 60
      ) {
        // Đã vượt quá mốc thẻ (ví dụ kết nối ngắt qua cửa sổ 30s): đánh dấu warned = 1 để không gửi cảnh báo 30s muộn thừa
        await env.DB.prepare(
          `UPDATE active_sessions
           SET warned = 1
           WHERE chat_id = ?1 AND user_id = ?2 AND status = 'ACTIVE' AND warned = 0`,
        )
          .bind(u.chat_id, u.user_id)
          .run();
      }

      if (elapsed > limit) {
        try {
          await env.DB.batch([
            env.DB.prepare(
              `INSERT INTO overtime_logs (chat_id, user_id, user_name, card_minutes, actual_minutes, month_key, created_at)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
            ).bind(
              u.chat_id,
              u.user_id,
              u.user_name,
              u.card_minutes,
              elapsed,
              monthKey,
              ts,
            ),
            env.DB.prepare(
              `DELETE FROM active_sessions WHERE chat_id = ?1 AND user_id = ?2`,
            ).bind(u.chat_id, u.user_id),
          ]);
        } catch (dbErr) {
          console.error(
            `[overtime:db] Lỗi ghi log/xóa session chat_id=${u.chat_id} user_id=${u.user_id}:`,
            dbErr,
          );
          await notifyErrorGroup(env.BOT_TOKEN, "overtime:db", dbErr, {
            chat_id: u.chat_id,
            user_id: u.user_id,
          });
          continue;
        }

        const otRes = await sendOrEnqueue(env, {
          kind: "normal",
          method: "sendMessage",
          chatId: targetChatId,
          userId: u.user_id,
          payload: {
            chat_id: targetChatId,
            ...(u.reply_message_id
              ? { reply_to_message_id: u.reply_message_id }
              : {}),
            text: `🚨 Tổ trưởng ơi! 👤 ${u.user_name} (🎫 Thẻ : ${u.card_minutes} phút) đã lố giờ 5 phút rồi nè!`,
          },
        });

        if (!otRes.ok && otRes.error_code === 403) {
          await env.DB.prepare(`DELETE FROM groups WHERE chat_id = ?1`)
            .bind(u.chat_id)
            .run();
        }
      }
    } catch (err) {
      console.error(
        `[overtime:user] Lỗi xử lý user chat_id=${u.chat_id} user_id=${u.user_id}:`,
        err,
      );
      await notifyErrorGroup(env.BOT_TOKEN, "overtime:user", err, {
        chat_id: u.chat_id,
        user_id: u.user_id,
      });
    }
  }
}

async function runShift(env: Env) {
  let groups: Array<{ chat_id: number }> | undefined;
  try {
    const res = await env.DB.prepare(`SELECT chat_id FROM groups`).all<{
      chat_id: number;
    }>();
    groups = res.results;
  } catch (err) {
    console.error("[runShift] Lỗi truy vấn groups:", err);
    await notifyErrorGroup(env.BOT_TOKEN, "runShift:queryGroups", err);
    return;
  }

  for (const g of groups || []) {
    try {
      const text = await buildStat(env.DB, g.chat_id);
      const res = await callTg(env.BOT_TOKEN, "sendMessage", {
        chat_id: g.chat_id,
        text,
      });
      if (!res.ok && res.error_code === 403) {
        await env.DB.prepare(`DELETE FROM groups WHERE chat_id = ?1`)
          .bind(g.chat_id)
          .run();
      }
    } catch (err) {
      console.error(
        `[runShift:send] Lỗi gửi thống kê giao ca chat_id=${g.chat_id}:`,
        err,
      );
      await notifyErrorGroup(env.BOT_TOKEN, "runShift:send", err, {
        chat_id: g.chat_id,
      });
    }

    try {
      await env.DB.batch([
        env.DB.prepare(`DELETE FROM active_sessions WHERE chat_id = ?1`).bind(
          g.chat_id,
        ),
        env.DB.prepare(`DELETE FROM shift_stats WHERE chat_id = ?1`).bind(
          g.chat_id,
        ),
      ]);
    } catch (err) {
      console.error(
        `[runShift:reset] Lỗi reset nhóm chat_id=${g.chat_id}:`,
        err,
      );
      await notifyErrorGroup(env.BOT_TOKEN, "runShift:reset", err, {
        chat_id: g.chat_id,
      });
    }
  }
}

async function runMonthlyReportAndCleanup(env: Env) {
  const { month, year } = getVnTimeInfo();
  const prevMonthNum = month === 1 ? 12 : month - 1;
  const prevYearNum = month === 1 ? year - 1 : year;
  const prevMonthKey = `${prevYearNum}-${String(prevMonthNum).padStart(2, "0")}`;

  let groups: Array<{ chat_id: number; title: string | null }> | undefined;
  try {
    const res = await env.DB.prepare(`SELECT chat_id, title FROM groups`).all<{
      chat_id: number;
      title: string | null;
    }>();
    groups = res.results;
  } catch (err) {
    console.error("[monthlyReport] Lỗi truy vấn groups:", err);
    await notifyErrorGroup(env.BOT_TOKEN, "monthlyReport:queryGroups", err);
    return;
  }

  for (const g of groups || []) {
    try {
      const { results: rows } = await env.DB.prepare(
        `SELECT user_id, user_name, COUNT(*) as total
         FROM overtime_logs
         WHERE chat_id = ?1 AND month_key = ?2
         GROUP BY user_id, user_name`,
      )
        .bind(g.chat_id, prevMonthKey)
        .all<{ user_id: number; user_name: string; total: number }>();

      let text: string;
      if (!rows || rows.length === 0) {
        text = `🎉 Tháng ${prevMonthNum}/${prevYearNum} chưa có ai bị ghi nhận lố giờ.`;
      } else {
        const byUser = new Map<
          string,
          { total: number; names: Map<string, number> }
        >();
        for (const r of rows) {
          const key = String(r.user_id);
          const entry = byUser.get(key) || {
            total: 0,
            names: new Map<string, number>(),
          };
          entry.total += r.total;
          entry.names.set(
            r.user_name,
            (entry.names.get(r.user_name) || 0) + r.total,
          );
          byUser.set(key, entry);
        }
        const title = g.title || "Nhóm";
        text = `📊 Thống kê số lần lố giờ trong tháng ${prevMonthNum}/${prevYearNum} của ${title}\n\n`;
        const sorted = Array.from(byUser.entries()).sort(
          (a, b) => b[1].total - a[1].total,
        );
        sorted.forEach(([uidStr, entry], idx) => {
          const rank = idx + 1;
          const icon =
            rank === 1 ? "🥇" : rank === 2 ? "🥈" : rank === 3 ? "🥉" : "🔹";
          const currentName =
            Array.from(entry.names.keys())[0] || `ID ${uidStr}`;
          text += `${icon} ${currentName}: ${entry.total} lần\n`;
        });
      }

      const res = await callTg(env.BOT_TOKEN, "sendMessage", {
        chat_id: g.chat_id,
        text,
      });
      if (!res.ok && res.error_code === 403) {
        await env.DB.prepare(`DELETE FROM groups WHERE chat_id = ?1`)
          .bind(g.chat_id)
          .run();
      }
    } catch (err) {
      console.error(`[monthlyReport] Lỗi ở chat_id=${g.chat_id}:`, err);
      await notifyErrorGroup(env.BOT_TOKEN, "monthlyReport:group", err, {
        chat_id: g.chat_id,
        month_key: prevMonthKey,
      });
    }
  }

  try {
    await env.DB.prepare(`DELETE FROM overtime_logs WHERE month_key = ?1`)
      .bind(prevMonthKey)
      .run();
  } catch (err) {
    console.error("[monthlyReport] Lỗi xóa overtime_logs tháng cũ:", err);
    await notifyErrorGroup(env.BOT_TOKEN, "monthlyReport:cleanup", err, {
      month_key: prevMonthKey,
    });
  }
}
