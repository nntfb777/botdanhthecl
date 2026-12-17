import { sendOrEnqueue } from "./retryQueue";
import {
  CARD_TYPES,
  CANCEL_BUTTON,
  DEFAULT_LIMIT,
  Env,
  FORCE_BUTTON,
  callTg,
  elapsedMinutes,
  getVnShiftRange,
  getVnTimeInfo,
  mentionHtml,
  notifyErrorGroup,
  nowSec,
} from "./telegram";

function resolveTgTs(
  tgDate: unknown,
  fallbackSec: number,
  minSec?: number,
): number {
  const raw =
    typeof tgDate === "number" && Number.isFinite(tgDate) && tgDate > 0
      ? Math.floor(tgDate)
      : fallbackSec;
  if (typeof minSec === "number" && Number.isFinite(minSec)) {
    return Math.max(minSec, raw);
  }
  return raw;
}

async function ensureGroup(db: D1Database, chatId: number, title?: string) {
  await db
    .prepare(
      `INSERT INTO groups (chat_id, title, max_limit, updated_at)
       VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(chat_id) DO UPDATE SET title = COALESCE(?2, title), updated_at = ?4`,
    )
    .bind(chatId, title || null, DEFAULT_LIMIT, nowSec())
    .run();
}

async function getGroupLimit(db: D1Database, chatId: number): Promise<number> {
  const row = await db
    .prepare(`SELECT max_limit FROM groups WHERE chat_id = ?1`)
    .bind(chatId)
    .first<{ max_limit: number }>();
  return row?.max_limit ?? DEFAULT_LIMIT;
}

// Đếm cả ACTIVE và PENDING (trừ thẻ 30 phút) để giữ chặt slot khi có yêu cầu sát nhau
async function getOccupiedCountNon30(
  db: D1Database,
  chatId: number,
): Promise<number> {
  const row = await db
    .prepare(
      `SELECT COUNT(*) as cnt
       FROM active_sessions
       WHERE chat_id = ?1 AND status IN ('ACTIVE', 'PENDING') AND card_minutes != 30`,
    )
    .bind(chatId)
    .first<{ cnt: number }>();
  return row?.cnt ?? 0;
}

async function confirmSession(
  db: D1Database,
  chatId: number,
  userId: number,
  userName: string,
  cardMinutes: number,
  isForce: boolean,
  replyChatId: number,
  replyMessageId: number | null,
  tgDate?: unknown,
  existingTgStartedAt?: number | null,
) {
  const ts = nowSec();
  const tgStart =
    typeof existingTgStartedAt === "number" && existingTgStartedAt > 0
      ? existingTgStartedAt
      : resolveTgTs(tgDate, ts);
  const col =
    cardMinutes === 5 ? "card_5" : cardMinutes === 10 ? "card_10" : "card_30";

  await db.batch([
    db
      .prepare(
        `INSERT INTO active_sessions (
          chat_id, user_id, user_name, card_minutes, status, is_force, warned,
          reply_chat_id, reply_message_id, command_message_id, created_at, started_at, tg_started_at
        )
        VALUES (?1, ?2, ?3, ?4, 'ACTIVE', ?5, 0, ?6, ?7, NULL, ?8, ?8, ?9)
        ON CONFLICT(chat_id, user_id) DO UPDATE SET
          user_name = ?3,
          card_minutes = ?4,
          status = 'ACTIVE',
          is_force = ?5,
          warned = 0,
          reply_chat_id = ?6,
          reply_message_id = ?7,
          started_at = ?8,
          tg_started_at = COALESCE(active_sessions.tg_started_at, ?9)`,
      )
      .bind(
        chatId,
        userId,
        userName,
        cardMinutes,
        isForce ? 1 : 0,
        replyChatId,
        replyMessageId,
        ts,
        tgStart,
      ),

    db
      .prepare(
        `INSERT INTO shift_stats (chat_id, user_id, user_name, ${col}, total)
         VALUES (?1, ?2, ?3, 1, 1)
         ON CONFLICT(chat_id, user_id) DO UPDATE SET
           user_name = ?3,
           ${col} = ${col} + 1,
           total = total + 1`,
      )
      .bind(chatId, userId, userName),
  ]);
}

async function cleanupPendingSafe(
  env: Env,
  chatId: number,
  userId: number,
  scope: string,
) {
  try {
    await env.DB.prepare(
      `DELETE FROM active_sessions WHERE chat_id = ?1 AND user_id = ?2 AND status = 'PENDING'`,
    )
      .bind(chatId, userId)
      .run();
  } catch (err) {
    console.error(
      `[${scope}] Lỗi dọn PENDING chat_id=${chatId} user_id=${userId}:`,
      err,
    );
    await notifyErrorGroup(env.BOT_TOKEN, `${scope}:cleanupPending`, err, {
      chat_id: chatId,
      user_id: userId,
    });
  }
}

export async function handleUpdate(env: Env, update: any) {
  try {
    if (update?.message) {
      await handleMessage(env, update.message);
    } else if (update?.callback_query) {
      await handleCallback(env, update.callback_query);
    }
  } catch (err) {
    console.error("[handleUpdate] Lỗi không bắt được:", err);
    await notifyErrorGroup(env.BOT_TOKEN, "handleUpdate", err, {
      update_id: update?.update_id,
      chat__id:
        update?.message?.chat?.id ?? update?.callback_query?.message?.chat?.id,
    });
  }
}

async function handleMessage(env: Env, msg: any) {
  if (!msg?.text || !msg?.from) return;

  const chatId: number = msg.chat.id;
  const userId: number = msg.from.id;
  const fullName: string =
    [msg.from.first_name, msg.from.last_name].filter(Boolean).join(" ") ||
    String(userId);
  const firstToken = String(msg.text).trim().split(/\s+/)[0].split("@")[0];
  const cmd = firstToken.startsWith("/")
    ? firstToken.slice(1).toLowerCase()
    : "";

  try {
    await ensureGroup(env.DB, chatId, msg.chat.title);
  } catch (err) {
    console.error(`[handleMessage:ensureGroup] Lỗi chat_id=${chatId}:`, err);
    await notifyErrorGroup(env.BOT_TOKEN, "handleMessage:ensureGroup", err, {
      chat_id: chatId,
      user_id: userId,
    });
  }

  // /1, /2, /3
  if (cmd in CARD_TYPES) {
    const card = CARD_TYPES[cmd];
    let existing: { status: string; card_minutes: number } | null = null;
    try {
      existing = await env.DB.prepare(
        `SELECT status, card_minutes FROM active_sessions WHERE chat_id = ?1 AND user_id = ?2`,
      )
        .bind(chatId, userId)
        .first<{ status: string; card_minutes: number }>();
    } catch (err) {
      console.error(
        `[card:queryExisting] Lỗi chat_id=${chatId} user_id=${userId}:`,
        err,
      );
      await notifyErrorGroup(env.BOT_TOKEN, "card:queryExisting", err, {
        chat_id: chatId,
        user_id: userId,
      });
      return;
    }

    if (existing?.status === "ACTIVE") {
      try {
        await sendOrEnqueue(env, {
          kind: "normal",
          method: "sendMessage",
          chatId,
          userId,
          payload: {
            chat_id: chatId,
            reply_to_message_id: msg.message_id,
            text: "⚠️ Bạn đang ở ngoài.",
          },
        });
      } catch (err) {
        console.error("[card:replyActive] Lỗi gửi tin:", err);
      }
      return;
    }
    if (existing?.status === "PENDING") {
      try {
        await sendOrEnqueue(env, {
          kind: "normal",
          method: "sendMessage",
          chatId,
          userId,
          payload: {
            chat_id: chatId,
            reply_to_message_id: msg.message_id,
            text: "⚠️ Bạn đang có yêu cầu chờ xác nhận.",
          },
        });
      } catch (err) {
        console.error("[card:replyPending] Lỗi gửi tin:", err);
      }
      return;
    }

    let limit = DEFAULT_LIMIT;
    try {
      limit = await getGroupLimit(env.DB, chatId);
    } catch (err) {
      console.error(`[card:getGroupLimit] Lỗi chat_id=${chatId}:`, err);
      await notifyErrorGroup(env.BOT_TOKEN, "card:getGroupLimit", err, {
        chat_id: chatId,
        user_id: userId,
      });
    }

    // Thẻ 30 phút không tính vào giới hạn slot như quy ước của bot
    if (card === 30) {
      let sent: {
        ok: boolean;
        queued: boolean;
        result?: any;
        description?: string;
      };
      try {
        sent = await sendOrEnqueue(env, {
          kind: "normal",
          method: "sendMessage",
          chatId,
          userId,
          payload: {
            chat_id: chatId,
            reply_to_message_id: msg.message_id,
            parse_mode: "HTML",
            text: `${mentionHtml(userId, fullName)} có thời gian ra ngoài ${card} phút.`,
          },
        });
      } catch (err) {
        console.error("[card30:sendMessage] Exception:", err);
        await notifyErrorGroup(env.BOT_TOKEN, "card30:sendMessage", err, {
          chat_id: chatId,
          user_id: userId,
        });
        return;
      }

      if (!sent.ok) {
        if (!sent.queued) {
          await notifyErrorGroup(
            env.BOT_TOKEN,
            "card30:sendFailed",
            sent.description || "Gửi tin thẻ 30p thất bại",
            { chat_id: chatId, user_id: userId },
          );
        }
        return;
      }

      try {
        await confirmSession(
          env.DB,
          chatId,
          userId,
          fullName,
          card,
          false,
          chatId,
          sent.result?.message_id ?? null,
          msg.date,
        );
      } catch (err) {
        console.error("[card30:confirmSession] Lỗi DB:", err);
        await notifyErrorGroup(env.BOT_TOKEN, "card30:confirmSession", err, {
          chat_id: chatId,
          user_id: userId,
        });
      }
      return;
    }

    // Đặt chỗ tạm ở trạng thái PENDING trước khi kiểm tra lại tổng slot trên D1
    const ts = nowSec();
    const tgStart = resolveTgTs(msg.date, ts);
    try {
      await env.DB.prepare(
        `INSERT INTO active_sessions (
          chat_id, user_id, user_name, card_minutes, status, is_force, warned,
          reply_chat_id, reply_message_id, command_message_id, created_at, started_at, tg_started_at
        ) VALUES (?1, ?2, ?3, ?4, 'PENDING', 0, 0, ?5, NULL, ?6, ?7, NULL, ?8)
        ON CONFLICT(chat_id, user_id) DO UPDATE SET
          user_name = ?3, card_minutes = ?4, status = 'PENDING', is_force = 0,
          warned = 0, reply_chat_id = ?5, reply_message_id = NULL,
          command_message_id = ?6, created_at = ?7, started_at = NULL, tg_started_at = ?8`,
      )
        .bind(
          chatId,
          userId,
          fullName,
          card,
          chatId,
          msg.message_id,
          ts,
          tgStart,
        )
        .run();
    } catch (err) {
      console.error("[card:insertPending] Lỗi ghi PENDING:", err);
      await notifyErrorGroup(env.BOT_TOKEN, "card:insertPending", err, {
        chat_id: chatId,
        user_id: userId,
      });
      return;
    }

    let occupiedAfterInsert = limit + 1;
    try {
      occupiedAfterInsert = await getOccupiedCountNon30(env.DB, chatId);
    } catch (err) {
      console.error("[card:getOccupiedCount] Lỗi đếm slot:", err);
      await notifyErrorGroup(env.BOT_TOKEN, "card:getOccupiedCount", err, {
        chat_id: chatId,
        user_id: userId,
      });
    }

    const isOverLimit = occupiedAfterInsert > limit;

    if (!isOverLimit) {
      let sent: {
        ok: boolean;
        queued: boolean;
        result?: any;
        description?: string;
      };
      try {
        sent = await sendOrEnqueue(env, {
          kind: "normal",
          method: "sendMessage",
          chatId,
          userId,
          payload: {
            chat_id: chatId,
            reply_to_message_id: msg.message_id,
            parse_mode: "HTML",
            text: `${mentionHtml(userId, fullName)} có thời gian ra ngoài ${card} phút.`,
          },
        });
      } catch (err) {
        console.error("[card:sendNormal] Exception:", err);
        await cleanupPendingSafe(env, chatId, userId, "card:sendNormal");
        await notifyErrorGroup(env.BOT_TOKEN, "card:sendNormal", err, {
          chat_id: chatId,
          user_id: userId,
        });
        return;
      }

      if (!sent.ok) {
        if (!sent.queued) {
          await cleanupPendingSafe(env, chatId, userId, "card:sendNormalNotOk");
          await notifyErrorGroup(
            env.BOT_TOKEN,
            "card:sendNormalFailed",
            sent.description || "Gửi tin xác nhận thẻ thất bại",
            { chat_id: chatId, user_id: userId },
          );
        }
        return;
      }

      try {
        await confirmSession(
          env.DB,
          chatId,
          userId,
          fullName,
          card,
          false,
          chatId,
          sent.result?.message_id ?? null,
          msg.date,
          tgStart,
        );
      } catch (err) {
        console.error("[card:confirmNormal] Lỗi DB:", err);
        await cleanupPendingSafe(env, chatId, userId, "card:confirmNormal");
        await notifyErrorGroup(env.BOT_TOKEN, "card:confirmNormal", err, {
          chat_id: chatId,
          user_id: userId,
        });
      }
      return;
    }

    // Đã vượt giới hạn (tính cả ACTIVE và PENDING): giữ PENDING và gửi cảnh báo
    const warnText =
      `⚠️ ${mentionHtml(userId, fullName)} muốn ra ngoài ${card} phút.\n\n` +
      `Nhóm đã đạt giới hạn người ra ngoài.\n` +
      `Bạn vẫn muốn đi?`;

    let sentWarn: {
      ok: boolean;
      queued: boolean;
      result?: any;
      description?: string;
    };
    try {
      sentWarn = await sendOrEnqueue(env, {
        kind: "normal",
        method: "sendMessage",
        chatId,
        userId,
        payload: {
          chat_id: chatId,
          reply_to_message_id: msg.message_id,
          parse_mode: "HTML",
          text: warnText,
          reply_markup: {
            inline_keyboard: [
              [{ text: FORCE_BUTTON, callback_data: `force:${userId}` }],
              [{ text: CANCEL_BUTTON, callback_data: `cancel:${userId}` }],
            ],
          },
        },
      });
    } catch (err) {
      console.error("[card:sendWarn] Exception:", err);
      await cleanupPendingSafe(env, chatId, userId, "card:sendWarn");
      await notifyErrorGroup(env.BOT_TOKEN, "card:sendWarn", err, {
        chat_id: chatId,
        user_id: userId,
      });
      return;
    }

    if (!sentWarn.ok) {
      if (!sentWarn.queued) {
        await cleanupPendingSafe(env, chatId, userId, "card:sendWarnNotOk");
        await notifyErrorGroup(
          env.BOT_TOKEN,
          "card:sendWarnFailed",
          sentWarn.description || "Gửi cảnh báo vượt slot thất bại",
          { chat_id: chatId, user_id: userId },
        );
      }
      return;
    }

    try {
      await env.DB.prepare(
        `UPDATE active_sessions
           SET is_force = 1, reply_message_id = ?1
           WHERE chat_id = ?2 AND user_id = ?3`,
      )
        .bind(sentWarn.result?.message_id ?? null, chatId, userId)
        .run();
    } catch (err) {
      console.error(
        "[card:updateWarnMsgId] Lỗi cập nhật reply_message_id:",
        err,
      );
      await notifyErrorGroup(env.BOT_TOKEN, "card:updateWarnMsgId", err, {
        chat_id: chatId,
        user_id: userId,
      });
    }
    return;
  }

  // /ok
  if (cmd === "ok") {
    let data: {
      user_name: string;
      card_minutes: number;
      status: string;
      started_at: number | null;
      tg_started_at?: number | null;
    } | null = null;
    try {
      data = await env.DB.prepare(
        `SELECT user_name, card_minutes, status, started_at, tg_started_at FROM active_sessions WHERE chat_id = ?1 AND user_id = ?2`,
      )
        .bind(chatId, userId)
        .first<{
          user_name: string;
          card_minutes: number;
          status: string;
          started_at: number | null;
          tg_started_at?: number | null;
        }>();
    } catch (err) {
      console.error("[ok:query] Lỗi truy vấn active_sessions:", err);
      await notifyErrorGroup(env.BOT_TOKEN, "ok:query", err, {
        chat_id: chatId,
        user_id: userId,
      });
      return;
    }

    if (!data || data.status !== "ACTIVE" || data.started_at === null) {
      try {
        await sendOrEnqueue(env, {
          kind: "normal",
          method: "sendMessage",
          chatId,
          userId,
          payload: {
            chat_id: chatId,
            reply_to_message_id: msg.message_id,
            text: "Bạn chưa đánh thẻ ra ngoài.",
          },
        });
      } catch (err) {
        console.error("[ok:notActive] Lỗi gửi tin:", err);
      }
      return;
    }

    const now = nowSec();
    // Tính bình thường trước; nếu không lố giờ thì đi thẳng, không xét thêm thời gian gửi tin nhắn trên Telegram
    let minutes = elapsedMinutes(data.started_at, now);
    let logTs = now;

    if (minutes > data.card_minutes) {
      const tgOkDate =
        typeof msg.date === "number" &&
        Number.isFinite(msg.date) &&
        msg.date > 0
          ? Math.floor(msg.date)
          : null;

      if (tgOkDate !== null) {
        const startRef =
          typeof data.tg_started_at === "number" && data.tg_started_at > 0
            ? data.tg_started_at
            : data.started_at;
        const adjustedEndTs = Math.max(startRef, tgOkDate);
        minutes = elapsedMinutes(startRef, adjustedEndTs);
        logTs = adjustedEndTs;
      }
    }

    try {
      await env.DB.prepare(
        `DELETE FROM active_sessions WHERE chat_id = ?1 AND user_id = ?2`,
      )
        .bind(chatId, userId)
        .run();
    } catch (err) {
      console.error("[ok:deleteSession] Lỗi xóa session:", err);
      await notifyErrorGroup(env.BOT_TOKEN, "ok:deleteSession", err, {
        chat_id: chatId,
        user_id: userId,
      });
      return;
    }

    if (minutes > data.card_minutes) {
      try {
        const sentOt = await sendOrEnqueue(env, {
          kind: "normal",
          method: "sendMessage",
          chatId,
          userId,
          payload: {
            chat_id: chatId,
            reply_to_message_id: msg.message_id,
            text: `🚨 Tổ trưởng ơi! ${data.user_name} đã vắng mặt ${minutes} phút. Lố giờ rồi mới /ok nè!!!`,
          },
        });
        if (!sentOt.ok && !sentOt.queued) {
          await notifyErrorGroup(
            env.BOT_TOKEN,
            "ok:sendOvertimeFailed",
            sentOt.description || "Gửi báo lố giờ thất bại",
            { chat_id: chatId, user_id: userId },
          );
        }
      } catch (err) {
        console.error("[ok:sendOvertime] Lỗi gửi tin lố giờ:", err);
        await notifyErrorGroup(env.BOT_TOKEN, "ok:sendOvertime", err, {
          chat_id: chatId,
          user_id: userId,
        });
      }
      try {
        const { monthKey } = getVnTimeInfo(logTs);
        await env.DB.prepare(
          `INSERT INTO overtime_logs (chat_id, user_id, user_name, card_minutes, actual_minutes, month_key, created_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
        )
          .bind(
            chatId,
            userId,
            data.user_name,
            data.card_minutes,
            minutes,
            monthKey,
            logTs,
          )
          .run();
      } catch (err) {
        console.error("[ok:insertOvertimeLog] Lỗi ghi overtime_logs:", err);
        await notifyErrorGroup(env.BOT_TOKEN, "ok:insertOvertimeLog", err, {
          chat_id: chatId,
          user_id: userId,
        });
      }
    } else {
      try {
        const sentOk = await sendOrEnqueue(env, {
          kind: "normal",
          method: "sendMessage",
          chatId,
          userId,
          payload: {
            chat_id: chatId,
            reply_to_message_id: msg.message_id,
            text: `${data.user_name} đã vắng mặt ${minutes} phút.`,
          },
        });
        if (!sentOk.ok && !sentOk.queued) {
          await notifyErrorGroup(
            env.BOT_TOKEN,
            "ok:sendNormalFailed",
            sentOk.description || "Gửi phản hồi /ok thất bại",
            { chat_id: chatId, user_id: userId },
          );
        }
      } catch (err) {
        console.error("[ok:sendNormal] Lỗi gửi tin:", err);
        await notifyErrorGroup(env.BOT_TOKEN, "ok:sendNormal", err, {
          chat_id: chatId,
          user_id: userId,
        });
      }
    }
    return;
  }

  // /stat
  if (cmd === "stat") {
    try {
      const text = await buildStat(env.DB, chatId);
      const sent = await sendOrEnqueue(env, {
        kind: "normal",
        method: "sendMessage",
        chatId,
        userId,
        payload: {
          chat_id: chatId,
          reply_to_message_id: msg.message_id,
          text,
        },
      });
      if (!sent.ok && !sent.queued) {
        await notifyErrorGroup(
          env.BOT_TOKEN,
          "stat:sendFailed",
          sent.description || "Gửi /stat thất bại",
          { chat_id: chatId, user_id: userId },
        );
      }
    } catch (err) {
      console.error("[stat] Lỗi xử lý /stat:", err);
      await notifyErrorGroup(env.BOT_TOKEN, "cmd:stat", err, {
        chat_id: chatId,
        user_id: userId,
      });
    }
    return;
  }

  // /list
  if (cmd === "list") {
    try {
      const { results } = await env.DB.prepare(
        `SELECT user_id, user_name, card_minutes, started_at
         FROM active_sessions
         WHERE chat_id = ?1 AND status = 'ACTIVE' AND started_at IS NOT NULL`,
      )
        .bind(chatId)
        .all<{
          user_id: number;
          user_name: string;
          card_minutes: number;
          started_at: number;
        }>();

      if (!results || results.length === 0) {
        await sendOrEnqueue(env, {
          kind: "normal",
          method: "sendMessage",
          chatId,
          userId,
          payload: {
            chat_id: chatId,
            reply_to_message_id: msg.message_id,
            text: "Hiện không có ai ra ngoài.",
          },
        });
        return;
      }

      let text = "Danh sách đang ra ngoài:\n\n";
      for (const row of results) {
        const minute = elapsedMinutes(row.started_at);
        text += `• ${row.user_name} (${row.card_minutes} phút) đã đi ${minute} phút\n`;
      }

      const sent = await sendOrEnqueue(env, {
        kind: "normal",
        method: "sendMessage",
        chatId,
        userId,
        payload: {
          chat_id: chatId,
          reply_to_message_id: msg.message_id,
          text,
        },
      });
      if (!sent.ok && !sent.queued) {
        await notifyErrorGroup(
          env.BOT_TOKEN,
          "list:sendFailed",
          sent.description || "Gửi /list thất bại",
          { chat_id: chatId, user_id: userId },
        );
      }
    } catch (err) {
      console.error("[list] Lỗi xử lý /list:", err);
      await notifyErrorGroup(env.BOT_TOKEN, "cmd:list", err, {
        chat_id: chatId,
        user_id: userId,
      });
    }
    return;
  }

  // /set <số> (chỉ admin nhóm mới được dùng)
  if (cmd === "set") {
    try {
      const allowed = await isGroupAdmin(env.BOT_TOKEN, chatId, userId);
      if (!allowed) {
        await sendOrEnqueue(env, {
          kind: "normal",
          method: "sendMessage",
          chatId,
          userId,
          payload: {
            chat_id: chatId,
            reply_to_message_id: msg.message_id,
            text: "❌ Chỉ admin nhóm mới có thể sử dụng lệnh /set.",
          },
        });
        return;
      }

      const parts = String(msg.text).trim().split(/\s+/).slice(1);
      if (parts.length === 0) {
        await sendOrEnqueue(env, {
          kind: "normal",
          method: "sendMessage",
          chatId,
          userId,
          payload: {
            chat_id: chatId,
            reply_to_message_id: msg.message_id,
            text: "/set <số>",
          },
        });
        return;
      }
      const limit = Number(parts[0]);
      if (!Number.isInteger(limit)) {
        await sendOrEnqueue(env, {
          kind: "normal",
          method: "sendMessage",
          chatId,
          userId,
          payload: {
            chat_id: chatId,
            reply_to_message_id: msg.message_id,
            text: "Giới hạn không hợp lệ.",
          },
        });
        return;
      }
      if (limit < 1) {
        await sendOrEnqueue(env, {
          kind: "normal",
          method: "sendMessage",
          chatId,
          userId,
          payload: {
            chat_id: chatId,
            reply_to_message_id: msg.message_id,
            text: "Giới hạn phải lớn hơn 0.",
          },
        });
        return;
      }
      await ensureGroup(env.DB, chatId, msg.chat.title);
      await env.DB.prepare(
        `UPDATE groups SET max_limit = ?1, updated_at = ?2 WHERE chat_id = ?3`,
      )
        .bind(limit, nowSec(), chatId)
        .run();
      await sendOrEnqueue(env, {
        kind: "normal",
        method: "sendMessage",
        chatId,
        userId,
        payload: {
          chat_id: chatId,
          reply_to_message_id: msg.message_id,
          text: `✅ Đã đặt giới hạn là ${limit} người.`,
        },
      });
    } catch (err) {
      console.error("[set] Lỗi xử lý /set:", err);
      await notifyErrorGroup(env.BOT_TOKEN, "cmd:set", err, {
        chat_id: chatId,
        user_id: userId,
      });
    }
    return;
  }

  // /reset
  if (cmd === "reset") {
    try {
      await env.DB.batch([
        env.DB.prepare(`DELETE FROM active_sessions WHERE chat_id = ?1`).bind(
          chatId,
        ),
        env.DB.prepare(`DELETE FROM shift_stats WHERE chat_id = ?1`).bind(
          chatId,
        ),
      ]);
    } catch (err) {
      console.error("[reset] Lỗi xử lý /reset:", err);
      await notifyErrorGroup(env.BOT_TOKEN, "cmd:reset", err, {
        chat_id: chatId,
        user_id: userId,
      });
    }
    return;
  }

  // /xoalog (admin nhóm reply tin nhắn báo lố giờ để xóa log tương ứng trên D1)
  if (cmd === "xoalog") {
    try {
      const allowed = await isGroupAdmin(env.BOT_TOKEN, chatId, userId);
      if (!allowed) {
        await sendOrEnqueue(env, {
          kind: "normal",
          method: "sendMessage",
          chatId,
          userId,
          payload: {
            chat_id: chatId,
            reply_to_message_id: msg.message_id,
            text: "❌ Chỉ admin nhóm mới có thể xóa log lố giờ.",
          },
        });
        return;
      }

      const replyText: string | undefined = msg.reply_to_message?.text;
      const isFromBot = Boolean(msg.reply_to_message?.from?.is_bot);
      if (!replyText || !isFromBot) {
        await sendOrEnqueue(env, {
          kind: "normal",
          method: "sendMessage",
          chatId,
          userId,
          payload: {
            chat_id: chatId,
            reply_to_message_id: msg.message_id,
            text: "⚠️ Hãy trả lời (reply) trực tiếp vào tin nhắn báo lố giờ của bot rồi gõ /xoalog.",
          },
        });
        return;
      }

      const parsed = parseOvertimeReplyText(replyText);
      if (!parsed.userName) {
        await sendOrEnqueue(env, {
          kind: "normal",
          method: "sendMessage",
          chatId,
          userId,
          payload: {
            chat_id: chatId,
            reply_to_message_id: msg.message_id,
            text: "❌ Không nhận diện được thông tin lố giờ từ tin nhắn được trả lời.",
          },
        });
        return;
      }

      let target: {
        id: number;
        user_name: string;
        card_minutes: number;
        actual_minutes: number;
        month_key: string;
      } | null = null;

      if (parsed.cardMinutes !== null) {
        target = await env.DB.prepare(
          `SELECT id, user_name, card_minutes, actual_minutes, month_key
           FROM overtime_logs
           WHERE chat_id = ?1 AND user_name = ?2 AND card_minutes = ?3
           ORDER BY created_at DESC, id DESC
           LIMIT 1`,
        )
          .bind(chatId, parsed.userName, parsed.cardMinutes)
          .first();
      } else if (parsed.actualMinutes !== null) {
        target = await env.DB.prepare(
          `SELECT id, user_name, card_minutes, actual_minutes, month_key
           FROM overtime_logs
           WHERE chat_id = ?1 AND user_name = ?2 AND actual_minutes = ?3
           ORDER BY created_at DESC, id DESC
           LIMIT 1`,
        )
          .bind(chatId, parsed.userName, parsed.actualMinutes)
          .first();
      }

      if (!target) {
        target = await env.DB.prepare(
          `SELECT id, user_name, card_minutes, actual_minutes, month_key
           FROM overtime_logs
           WHERE chat_id = ?1 AND user_name = ?2
           ORDER BY created_at DESC, id DESC
           LIMIT 1`,
        )
          .bind(chatId, parsed.userName)
          .first();
      }

      if (!target) {
        await sendOrEnqueue(env, {
          kind: "normal",
          method: "sendMessage",
          chatId,
          userId,
          payload: {
            chat_id: chatId,
            reply_to_message_id: msg.message_id,
            text: `⚠️ Không tìm thấy bản ghi lố giờ nào của ${parsed.userName} trong nhóm này trên DB.`,
          },
        });
        return;
      }

      await env.DB.prepare(
        `DELETE FROM overtime_logs WHERE id = ?1 AND chat_id = ?2`,
      )
        .bind(target.id, chatId)
        .run();

      await sendOrEnqueue(env, {
        kind: "normal",
        method: "sendMessage",
        chatId,
        userId,
        payload: {
          chat_id: chatId,
          reply_to_message_id: msg.message_id,
          text: `✅ Đã xóa log lố giờ của ${target.user_name} (thẻ ${target.card_minutes}p / vắng ${target.actual_minutes}p, ${target.month_key}).`,
        },
      });
    } catch (err) {
      console.error("[xoalog] Lỗi xử lý /xoalog:", err);
      await notifyErrorGroup(env.BOT_TOKEN, "cmd:xoalog", err, {
        chat_id: chatId,
        user_id: userId,
      });
    }
    return;
  }

  // /log
  if (cmd === "log") {
    try {
      const { month, year, monthKey } = getVnTimeInfo();
      const { results } = await env.DB.prepare(
        `SELECT user_id, user_name, COUNT(*) as total
         FROM overtime_logs
         WHERE chat_id = ?1 AND month_key = ?2
         GROUP BY user_id, user_name`,
      )
        .bind(chatId, monthKey)
        .all<{ user_id: number; user_name: string; total: number }>();

      if (!results || results.length === 0) {
        await sendOrEnqueue(env, {
          kind: "normal",
          method: "sendMessage",
          chatId,
          userId,
          payload: {
            chat_id: chatId,
            reply_to_message_id: msg.message_id,
            text: `🎉 Tháng ${month}/${year} chưa có ai bị ghi nhận lố giờ.`,
          },
        });
        return;
      }

      const byUser = new Map<
        string,
        { total: number; names: Map<string, number> }
      >();
      for (const r of results) {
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

      const title = msg.chat.title || "Nhóm";
      let text = `📊 Thống kê số lần lố giờ trong tháng ${month}/${year} của ${title}\n\n`;
      const sorted = Array.from(byUser.entries()).sort(
        (a, b) => b[1].total - a[1].total,
      );

      for (let idx = 0; idx < sorted.length; idx++) {
        const rank = idx + 1;
        const [uidStr, entry] = sorted[idx];
        let currentName = `ID ${uidStr}`;
        try {
          const chatRes = await callTg(env.BOT_TOKEN, "getChat", {
            chat_id: Number(uidStr),
          });
          if (chatRes.ok && chatRes.result) {
            currentName =
              [chatRes.result.first_name, chatRes.result.last_name]
                .filter(Boolean)
                .join(" ") || currentName;
          }
        } catch (chatErr) {
          console.error(
            `[log:getChat] Lỗi lấy tên user_id=${uidStr}:`,
            chatErr,
          );
        }

        const icon =
          rank === 1 ? "🥇" : rank === 2 ? "🥈" : rank === 3 ? "🥉" : "🔹";
        text += `${icon} ${currentName}: ${entry.total} lần`;
        const nameEntries = Array.from(entry.names.entries());
        if (
          nameEntries.length > 1 ||
          (nameEntries.length === 1 && nameEntries[0][0] !== currentName)
        ) {
          const detail = nameEntries
            .map(([n, c]) => `${n}: ${c} lần`)
            .join(", ");
          text += ` (${detail})`;
        }
        text += "\n";
      }

      await sendOrEnqueue(env, {
        kind: "normal",
        method: "sendMessage",
        chatId,
        userId,
        payload: {
          chat_id: chatId,
          reply_to_message_id: msg.message_id,
          text,
        },
      });
    } catch (err) {
      console.error("[log] Lỗi xử lý /log:", err);
      await notifyErrorGroup(env.BOT_TOKEN, "cmd:log", err, {
        chat_id: chatId,
        user_id: userId,
      });
    }
  }
}

async function handleCallback(env: Env, query: any) {
  const dataStr: string = query?.data || "";
  if (!dataStr.includes(":")) return;

  const [action, rawUserId] = dataStr.split(":");
  const userId = Number(rawUserId);

  try {
    if (query.from?.id !== userId) {
      await callTg(env.BOT_TOKEN, "answerCallbackQuery", {
        callback_query_id: query.id,
        text: "❌ Đây không phải yêu cầu của bạn.",
        show_alert: true,
      });
      return;
    }
  } catch (err) {
    console.error("[callback:checkOwner] Lỗi:", err);
  }

  try {
    await callTg(env.BOT_TOKEN, "answerCallbackQuery", {
      callback_query_id: query.id,
    });
  } catch (err) {
    console.error("[callback:answer] Lỗi:", err);
  }

  const chatId: number = query.message?.chat?.id;
  const messageId: number | undefined = query.message?.message_id;
  if (!chatId || !messageId) return;

  let pending: {
    user_name: string;
    card_minutes: number;
    status: string;
    tg_started_at?: number | null;
  } | null = null;
  try {
    pending = await env.DB.prepare(
      `SELECT user_name, card_minutes, status, tg_started_at FROM active_sessions WHERE chat_id = ?1 AND user_id = ?2`,
    )
      .bind(chatId, userId)
      .first<{
        user_name: string;
        card_minutes: number;
        status: string;
        tg_started_at?: number | null;
      }>();
  } catch (err) {
    console.error("[callback:queryPending] Lỗi DB:", err);
    await notifyErrorGroup(env.BOT_TOKEN, "callback:queryPending", err, {
      chat_id: chatId,
      user_id: userId,
      action,
    });
    return;
  }

  if (!pending || pending.status !== "PENDING") {
    try {
      if (action === "cancel") {
        await sendOrEnqueue(env, {
          kind: "normal",
          method: "editMessageText",
          chatId,
          userId,
          payload: {
            chat_id: chatId,
            message_id: messageId,
            text: "Yêu cầu đã hết hạn.",
          },
        });
      } else {
        await callTg(env.BOT_TOKEN, "answerCallbackQuery", {
          callback_query_id: query.id,
          text: "❌ Yêu cầu này đã hết hạn hoặc đã được xử lý.",
          show_alert: true,
        });
      }
    } catch (err) {
      console.error("[callback:expired] Lỗi:", err);
    }
    return;
  }

  if (action === "cancel") {
    try {
      await env.DB.prepare(
        `DELETE FROM active_sessions WHERE chat_id = ?1 AND user_id = ?2`,
      )
        .bind(chatId, userId)
        .run();
      await sendOrEnqueue(env, {
        kind: "normal",
        method: "editMessageText",
        chatId,
        userId,
        payload: {
          chat_id: chatId,
          message_id: messageId,
          text: `${pending.user_name} đã hủy yêu cầu.`,
        },
      });
    } catch (err) {
      console.error("[callback:cancel] Lỗi:", err);
      await notifyErrorGroup(env.BOT_TOKEN, "callback:cancel", err, {
        chat_id: chatId,
        user_id: userId,
      });
    }
    return;
  }

  if (action === "confirm" || action === "force") {
    try {
      const force = action === "force";
      await confirmSession(
        env.DB,
        chatId,
        userId,
        pending.user_name,
        pending.card_minutes,
        force,
        chatId,
        messageId,
        query?.message?.date,
        pending.tg_started_at,
      );
      const status = force
        ? ".\n⚠️ Đi khi nhóm đã đủ người."
        : " - Đã xác nhận.";
      if (force) {
        await sendOrEnqueue(env, {
          kind: "normal",
          method: "editMessageText",
          chatId,
          userId,
          payload: {
            chat_id: chatId,
            message_id: messageId,
            text: ` ${pending.user_name} có thời gian ${pending.card_minutes} phút${status}`,
            reply_markup: { inline_keyboard: [] },
          },
        });
      }
    } catch (err) {
      console.error("[callback:confirmOrForce] Lỗi:", err);
      await notifyErrorGroup(env.BOT_TOKEN, "callback:confirmOrForce", err, {
        chat_id: chatId,
        user_id: userId,
        action,
      });
    }
  }
}

export async function buildStat(
  db: D1Database,
  chatId: number,
): Promise<string> {
  const { results } = await db
    .prepare(
      `SELECT user_id, user_name, card_5, card_10, card_30, total
       FROM shift_stats
       WHERE chat_id = ?1
       ORDER BY total DESC`,
    )
    .bind(chatId)
    .all<{
      user_id: number;
      user_name: string;
      card_5: number;
      card_10: number;
      card_30: number;
      total: number;
    }>();

  if (!results || results.length === 0) {
    return "Chưa có thống kê.";
  }

  const { startStr, nowStr } = getVnShiftRange();
  let text = `📊 Thống kê lượt ra ngoài🕒 Từ ${startStr}  đến ${nowStr} :\n\n`;
  results.forEach((row, i) => {
    text += `${i + 1}. ${row.user_name} | 5': ${row.card_5} | 10': ${row.card_10} | 30': ${row.card_30}\n`;
  });
  return text;
}

async function isGroupAdmin(
  token: string,
  chatId: number,
  userId: number,
): Promise<boolean> {
  try {
    const res = await callTg(token, "getChatMember", {
      chat_id: chatId,
      user_id: userId,
    });
    const status = res?.result?.status;
    return Boolean(
      res?.ok && (status === "creator" || status === "administrator"),
    );
  } catch (err) {
    console.error(
      `[isGroupAdmin] Lỗi chat_id=${chatId} user_id=${userId}:`,
      err,
    );
    return false;
  }
}

function parseOvertimeReplyText(replyText: string): {
  userName: string | null;
  cardMinutes: number | null;
  actualMinutes: number | null;
} {
  // Dạng 1 (cron): 🚨 Tổ trưởng ơi! 👤 <name> (🎫 Thẻ : <card> phút) đã lố giờ 5 phút rồi nè!
  const cronMatch = replyText.match(
    /👤\s*(.+?)\s*\(🎫\s*Thẻ\s*:\s*(\d+)\s*phút\)/,
  );
  if (cronMatch) {
    return {
      userName: cronMatch[1].trim(),
      cardMinutes: Number(cronMatch[2]),
      actualMinutes: null,
    };
  }

  // Dạng 2 (/ok): 🚨 Tổ trưởng ơi! <name> đã vắng mặt <minutes> phút. Lố giờ rồi mới /ok nè!!!
  const okMatch = replyText.match(
    /Tổ trưởng ơi!\s*(.+?)\s*đã vắng mặt\s*(\d+)\s*phút/i,
  );
  if (okMatch) {
    return {
      userName: okMatch[1].trim(),
      cardMinutes: null,
      actualMinutes: Number(okMatch[2]),
    };
  }

  return { userName: null, cardMinutes: null, actualMinutes: null };
}
