import {
  Env,
  callTg,
  escapeHtml,
  getVnTimeInfo,
  isChatAdmin,
  mentionHtml,
  nowSec,
} from "./telegram";

const CARD_MAP: Record<string, { minutes: number; label: string }> = {
  "/1": { minutes: 5, label: "Đi vệ sinh (5 phút)" },
  "/2": { minutes: 10, label: "Hút thuốc / Thư giãn (10 phút)" },
  "/3": { minutes: 30, label: "Ăn cơm (30 phút)" },
};

// Đảm bảo nhóm luôn tồn tại trong bảng groups
async function ensureGroup(db: D1Database, chatId: number, title?: string) {
  await db
    .prepare(
      `INSERT INTO groups (chat_id, title, max_limit, updated_at)
       VALUES (?1, ?2, 2, ?3)
       ON CONFLICT(chat_id) DO UPDATE SET title = COALESCE(?2, title), updated_at = ?3`,
    )
    .bind(chatId, title || null, nowSec())
    .run();
}

// Kích hoạt phiên đi ra ngoài & cộng thống kê ca
async function activateSession(
  db: D1Database,
  chatId: number,
  userId: number,
  userName: string,
  cardMinutes: number,
  replyMessageId: number | null,
) {
  const ts = nowSec();
  const col =
    cardMinutes === 5 ? "card_5" : cardMinutes === 10 ? "card_10" : "card_30";

  await db.batch([
    db
      .prepare(
        `INSERT INTO active_sessions (chat_id, user_id, user_name, card_minutes, status, is_force, warned, reply_message_id, created_at, started_at)
       VALUES (?1, ?2, ?3, ?4, 'ACTIVE', 0, 0, ?5, ?6, ?6)
       ON CONFLICT(chat_id, user_id) DO UPDATE SET
         user_name = ?3, card_minutes = ?4, status = 'ACTIVE', warned = 0, reply_message_id = ?5, started_at = ?6`,
      )
      .bind(chatId, userId, userName, cardMinutes, replyMessageId, ts),

    db
      .prepare(
        `INSERT INTO shift_stats (chat_id, user_id, user_name, ${col}, total)
       VALUES (?1, ?2, ?3, 1, 1)
       ON CONFLICT(chat_id, user_id) DO UPDATE SET
         user_name = ?3, ${col} = ${col} + 1, total = total + 1`,
      )
      .bind(chatId, userId, userName),
  ]);
}

export async function handleUpdate(env: Env, update: any) {
  if (update.message) {
    await handleMessage(env, update.message);
  } else if (update.callback_query) {
    await handleCallback(env, update.callback_query);
  }
}

async function handleMessage(env: Env, msg: any) {
  if (!msg.text || !msg.from || msg.from.is_bot) return;
  if (!["group", "supergroup"].includes(msg.chat.type)) return;

  const chatId: number = msg.chat.id;
  const userId: number = msg.from.id;
  const userName: string =
    [msg.from.first_name, msg.from.last_name].filter(Boolean).join(" ") ||
    msg.from.username ||
    String(userId);
  const rawCmd = msg.text.trim().split(/\s+/)[0].split("@")[0].toLowerCase();

  await ensureGroup(env.DB, chatId, msg.chat.title);

  // 1. Lệnh xin ra ngoài: /1, /2, /3
  if (CARD_MAP[rawCmd]) {
    const card = CARD_MAP[rawCmd];

    // Kiểm tra xem người này đã có phiên PENDING hoặc ACTIVE chưa
    const existing = await env.DB.prepare(
      `SELECT status, card_minutes FROM active_sessions WHERE chat_id = ?1 AND user_id = ?2`,
    )
      .bind(chatId, userId)
      .first<{ status: string; card_minutes: number }>();

    if (existing) {
      const stateText =
        existing.status === "ACTIVE"
          ? "đang ở ngoài"
          : "đang chờ tổ trưởng duyệt";
      await callTg(env.BOT_TOKEN, "sendMessage", {
        chat_id: chatId,
        reply_to_message_id: msg.message_id,
        parse_mode: "HTML",
        text: `⚠️ ${mentionHtml(userId, userName)} bạn ${stateText} (thẻ ${existing.card_minutes}p). Vui lòng gõ <code>/ok</code> khi quay lại!`,
      });
      return;
    }

    const group = await env.DB.prepare(
      `SELECT max_limit FROM groups WHERE chat_id = ?1`,
    )
      .bind(chatId)
      .first<{ max_limit: number }>();
    const maxLimit = group?.max_limit ?? 2;

    const countRow = await env.DB.prepare(
      `SELECT COUNT(*) as cnt FROM active_sessions WHERE chat_id = ?1`,
    )
      .bind(chatId)
      .first<{ cnt: number }>();
    const currentOut = countRow?.cnt ?? 0;

    const isAutoUser =
      env.AUTO_CONFIRM_USER_ID && String(userId) === env.AUTO_CONFIRM_USER_ID;

    // Còn slot hoặc là ID đặc biệt -> Duyệt trực tiếp ngay lập tức
    if (currentOut < maxLimit || isAutoUser) {
      const sent = await callTg(env.BOT_TOKEN, "sendMessage", {
        chat_id: chatId,
        reply_to_message_id: msg.message_id,
        parse_mode: "HTML",
        text: `✅ <b>ĐÃ DUYỆT THẺ</b>\n👤 Nhân viên: ${mentionHtml(userId, userName)}\n🎫 Loại thẻ: <b>${card.label}</b>\n📊 Đang ở ngoài: <b>${currentOut + 1}/${maxLimit}</b>\n<i>Gõ /ok ngay khi vào vị trí.</i>`,
      });

      await activateSession(
        env.DB,
        chatId,
        userId,
        userName,
        card.minutes,
        sent.result?.message_id ?? null,
      );
      return;
    }

    // Đã đầy slot -> Tạo trạng thái PENDING chờ Tổ trưởng bấm nút duyệt
    const sent = await callTg(env.BOT_TOKEN, "sendMessage", {
      chat_id: chatId,
      reply_to_message_id: msg.message_id,
      parse_mode: "HTML",
      text: `⏳ <b>CHỜ DUYỆT VƯỢT GIỚI HẠN (${currentOut}/${maxLimit})</b>\n👤 Nhân viên: ${mentionHtml(userId, userName)}\n🎫 Xin đi: <b>${card.label}</b>\n<i>Tổ trưởng vui lòng duyệt trong 3 phút.</i>`,
      reply_markup: {
        inline_keyboard: [
          [
            {
              text: "✅ Duyệt cho đi",
              callback_data: `approve:${userId}:${card.minutes}`,
            },
            { text: "❌ Từ chối", callback_data: `reject:${userId}` },
          ],
        ],
      },
    });

    await env.DB.prepare(
      `INSERT INTO active_sessions (chat_id, user_id, user_name, card_minutes, status, is_force, warned, reply_message_id, created_at)
       VALUES (?1, ?2, ?3, ?4, 'PENDING', 1, 0, ?5, ?6)`,
    )
      .bind(
        chatId,
        userId,
        userName,
        card.minutes,
        sent.result?.message_id ?? null,
        nowSec(),
      )
      .run();
    return;
  }

  // 2. Lệnh báo cáo đã quay lại: /ok
  if (rawCmd === "/ok") {
    const session = await env.DB.prepare(
      `SELECT user_name, card_minutes, status, started_at FROM active_sessions WHERE chat_id = ?1 AND user_id = ?2`,
    )
      .bind(chatId, userId)
      .first<{
        user_name: string;
        card_minutes: number;
        status: string;
        started_at: number;
      }>();

    if (!session) {
      await callTg(env.BOT_TOKEN, "sendMessage", {
        chat_id: chatId,
        reply_to_message_id: msg.message_id,
        parse_mode: "HTML",
        text: `ℹ️ ${mentionHtml(userId, userName)} bạn hiện không có thẻ nào đang mở.`,
      });
      return;
    }

    await env.DB.prepare(
      `DELETE FROM active_sessions WHERE chat_id = ?1 AND user_id = ?2`,
    )
      .bind(chatId, userId)
      .run();

    if (session.status === "PENDING") {
      await callTg(env.BOT_TOKEN, "sendMessage", {
        chat_id: chatId,
        reply_to_message_id: msg.message_id,
        parse_mode: "HTML",
        text: `🚫 Đã hủy yêu cầu xin ra ngoài của ${mentionHtml(userId, userName)}.`,
      });
      return;
    }

    const ts = nowSec();
    const elapsedSec = Math.max(0, ts - session.started_at);
    const actualMinutes = Math.ceil(elapsedSec / 60);
    const allowedSec = session.card_minutes * 60;

    // Nếu về trễ hơn thời gian thẻ quy định -> Ghi nhận vào overtime_logs
    if (elapsedSec > allowedSec) {
      const { monthKey } = getVnTimeInfo(ts);
      await env.DB.prepare(
        `INSERT INTO overtime_logs (chat_id, user_id, user_name, card_minutes, actual_minutes, month_key, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
      )
        .bind(
          chatId,
          userId,
          userName,
          session.card_minutes,
          actualMinutes,
          monthKey,
          ts,
        )
        .run();

      await callTg(env.BOT_TOKEN, "sendMessage", {
        chat_id: chatId,
        reply_to_message_id: msg.message_id,
        parse_mode: "HTML",
        text: `🚨 <b>VỀ TRỄ GIỜ THẺ!</b>\n👤 Nhân viên: ${mentionHtml(userId, userName)}\n🎫 Thẻ: <b>${session.card_minutes} phút</b> | Thực tế: <b>${actualMinutes} phút</b>\n📝 Đã ghi nhận vào danh sách lố giờ tháng này.`,
      });
    } else {
      await callTg(env.BOT_TOKEN, "sendMessage", {
        chat_id: chatId,
        reply_to_message_id: msg.message_id,
        parse_mode: "HTML",
        text: `👌 ${mentionHtml(userId, userName)} đã quay lại đúng giờ (<b>${actualMinutes}/${session.card_minutes} phút</b>).`,
      });
    }
    return;
  }

  // 3. Xem danh sách đang ở ngoài: /list
  if (rawCmd === "/list") {
    const { results } = await env.DB.prepare(
      `SELECT user_id, user_name, card_minutes, status, started_at, created_at
       FROM active_sessions WHERE chat_id = ?1 ORDER BY created_at ASC`,
    )
      .bind(chatId)
      .all<{
        user_id: number;
        user_name: string;
        card_minutes: number;
        status: string;
        started_at: number | null;
        created_at: number;
      }>();

    if (!results || results.length === 0) {
      await callTg(env.BOT_TOKEN, "sendMessage", {
        chat_id: chatId,
        text: "✅ Hiện tại không có nhân viên nào ở ngoài.",
      });
      return;
    }

    const ts = nowSec();
    const lines = results.map((r, idx) => {
      if (r.status === "PENDING") {
        return `${idx + 1}. ⏳ ${mentionHtml(r.user_id, r.user_name)} — Chờ duyệt (${r.card_minutes}p)`;
      }
      const mins = Math.floor((ts - (r.started_at || ts)) / 60);
      return `${idx + 1}. 🏃 ${mentionHtml(r.user_id, r.user_name)} — Đã đi <b>${mins}/${r.card_minutes} phút</b>`;
    });

    await callTg(env.BOT_TOKEN, "sendMessage", {
      chat_id: chatId,
      parse_mode: "HTML",
      text: `📋 <b>DANH SÁCH ĐANG Ở NGOÀI (${results.length})</b>\n\n${lines.join("\n")}`,
    });
    return;
  }

  // 4. Xem bảng xếp hạng lố giờ tháng hiện tại: /log
  if (rawCmd === "/log") {
    const { monthKey } = getVnTimeInfo();
    const text = await buildMonthlyOvertimeReport(
      env.DB,
      chatId,
      monthKey,
      `📊 <b>THỐNG KÊ LỐ GIỜ THÁNG ${monthKey}</b>`,
    );
    await callTg(env.BOT_TOKEN, "sendMessage", {
      chat_id: chatId,
      parse_mode: "HTML",
      text,
    });
    return;
  }

  // 5. Đổi giới hạn số người đi cùng lúc (Chỉ Admin): /limit <số>
  if (rawCmd === "/limit") {
    const admin = await isChatAdmin(env.BOT_TOKEN, chatId, userId);
    if (!admin) {
      await callTg(env.BOT_TOKEN, "sendMessage", {
        chat_id: chatId,
        reply_to_message_id: msg.message_id,
        text: "⛔ Chỉ Tổ trưởng / Quản trị viên mới được chỉnh giới hạn.",
      });
      return;
    }

    const arg = parseInt(msg.text.trim().split(/\s+/)[1], 10);
    if (isNaN(arg) || arg < 1 || arg > 20) {
      await callTg(env.BOT_TOKEN, "sendMessage", {
        chat_id: chatId,
        reply_to_message_id: msg.message_id,
        text: "⚠️ Cú pháp: /limit <số từ 1 đến 20>",
      });
      return;
    }

    await env.DB.prepare(
      `UPDATE groups SET max_limit = ?1, updated_at = ?2 WHERE chat_id = ?3`,
    )
      .bind(arg, nowSec(), chatId)
      .run();

    await callTg(env.BOT_TOKEN, "sendMessage", {
      chat_id: chatId,
      parse_mode: "HTML",
      text: `⚙️ Đã cập nhật giới hạn ra ngoài cùng lúc của nhóm thành <b>${arg} người</b>.`,
    });
  }
}

async function handleCallback(env: Env, cb: any) {
  const data: string = cb.data || "";
  const chatId: number = cb.message?.chat?.id;
  const approverId: number = cb.from.id;
  const approverName: string =
    [cb.from.first_name, cb.from.last_name].filter(Boolean).join(" ") ||
    String(approverId);

  if (!chatId || (!data.startsWith("approve:") && !data.startsWith("reject:")))
    return;

  // Chỉ Admin / Tổ trưởng mới được bấm nút duyệt
  const admin = await isChatAdmin(env.BOT_TOKEN, chatId, approverId);
  if (!admin) {
    await callTg(env.BOT_TOKEN, "answerCallbackQuery", {
      callback_query_id: cb.id,
      text: "⛔ Chỉ Quản trị viên / Tổ trưởng mới được thao tác nút này!",
      show_alert: true,
    });
    return;
  }

  const parts = data.split(":");
  const action = parts[0];
  const targetUserId = Number(parts[1]);

  const session = await env.DB.prepare(
    `SELECT user_name, card_minutes, status FROM active_sessions WHERE chat_id = ?1 AND user_id = ?2`,
  )
    .bind(chatId, targetUserId)
    .first<{ user_name: string; card_minutes: number; status: string }>();

  if (!session || session.status !== "PENDING") {
    await callTg(env.BOT_TOKEN, "answerCallbackQuery", {
      callback_query_id: cb.id,
      text: "⚠️ Yêu cầu này đã được xử lý hoặc hết hạn.",
    });
    await callTg(env.BOT_TOKEN, "editMessageReplyMarkup", {
      chat_id: chatId,
      message_id: cb.message.message_id,
      reply_markup: { inline_keyboard: [] },
    });
    return;
  }

  if (action === "reject") {
    await env.DB.prepare(
      `DELETE FROM active_sessions WHERE chat_id = ?1 AND user_id = ?2`,
    )
      .bind(chatId, targetUserId)
      .run();

    await callTg(env.BOT_TOKEN, "answerCallbackQuery", {
      callback_query_id: cb.id,
      text: "Đã từ chối.",
    });
    await callTg(env.BOT_TOKEN, "editMessageText", {
      chat_id: chatId,
      message_id: cb.message.message_id,
      parse_mode: "HTML",
      text: `❌ <b>ĐÃ TỪ CHỐI</b>\n👤 Nhân viên: ${mentionHtml(targetUserId, session.user_name)}\n👮 Người xử lý: ${escapeHtml(approverName)}`,
    });
    return;
  }

  if (action === "approve") {
    await activateSession(
      env.DB,
      chatId,
      targetUserId,
      session.user_name,
      session.card_minutes,
      cb.message.message_id,
    );

    await callTg(env.BOT_TOKEN, "answerCallbackQuery", {
      callback_query_id: cb.id,
      text: "Đã duyệt!",
    });
    await callTg(env.BOT_TOKEN, "editMessageText", {
      chat_id: chatId,
      message_id: cb.message.message_id,
      parse_mode: "HTML",
      text: `✅ <b>ĐÃ DUYỆT VƯỢT GIỚI HẠN</b>\n👤 Nhân viên: ${mentionHtml(targetUserId, session.user_name)}\n🎫 Thẻ: <b>${session.card_minutes} phút</b>\n👮 Duyệt bởi: ${escapeHtml(approverName)}\n<i>Bắt đầu tính giờ ngay bây giờ!</i>`,
    });
  }
}

export async function buildMonthlyOvertimeReport(
  db: D1Database,
  chatId: number,
  monthKey: string,
  headerTitle: string,
): Promise<string> {
  const { results } = await db
    .prepare(
      `SELECT user_id, MAX(user_name) as user_name, COUNT(*) as count, SUM(actual_minutes - card_minutes) as late_mins
       FROM overtime_logs
       WHERE chat_id = ?1 AND month_key = ?2
       GROUP BY user_id
       ORDER BY count DESC, late_mins DESC`,
    )
    .bind(chatId, monthKey)
    .all<{
      user_id: number;
      user_name: string;
      count: number;
      late_mins: number;
    }>();

  if (!results || results.length === 0) {
    return `${headerTitle}\n\n🎉 Không có nhân viên nào lố giờ trong tháng <b>${monthKey}</b>!`;
  }

  const medals = ["🥇", "🥈", "🥉"];
  const lines = results.map((r, idx) => {
    const prefix = medals[idx] || `${idx + 1}.`;
    return `${prefix} ${mentionHtml(r.user_id, r.user_name)} — <b>${r.count} lần</b> (trễ tổng ${r.late_mins}p)`;
  });

  return `${headerTitle}\n\n${lines.join("\n")}`;
}
