import { buildMonthlyOvertimeReport } from "./handlers";
import { Env, callTg, getVnTimeInfo, mentionHtml, nowSec } from "./telegram";

export async function handleCron(env: Env, cronExpr: string) {
  if (cronExpr === "* * * * *") {
    await checkActiveAndPendingSessions(env);
  } else if (cronExpr === "50 0,12 * * *") {
    await runShiftSummaryAndReset(env);
  } else if (cronExpr === "0 1 1 * *") {
    await runMonthlyReportAndCleanup(env);
  }
}

// 1. Chạy mỗi phút: Xử lý pending hết hạn 3p, nhắc nhở sắp hết giờ, chốt lố giờ quá 5p
async function checkActiveAndPendingSessions(env: Env) {
  const ts = nowSec();
  const { monthKey } = getVnTimeInfo(ts);

  // A. Xóa các yêu cầu PENDING quá 3 phút (180 giây)
  const { results: expiredPending } = await env.DB.prepare(
    `SELECT chat_id, user_id, user_name, reply_message_id
     FROM active_sessions WHERE status = 'PENDING' AND (?1 - created_at) >= 180`,
  )
    .bind(ts)
    .all<{
      chat_id: number;
      user_id: number;
      user_name: string;
      reply_message_id: number | null;
    }>();

  for (const item of expiredPending || []) {
    await env.DB.prepare(
      `DELETE FROM active_sessions WHERE chat_id = ?1 AND user_id = ?2`,
    )
      .bind(item.chat_id, item.user_id)
      .run();

    if (item.reply_message_id) {
      await callTg(env.BOT_TOKEN, "editMessageText", {
        chat_id: item.chat_id,
        message_id: item.reply_message_id,
        parse_mode: "HTML",
        text: `⌛ Yêu cầu xin ra ngoài của ${mentionHtml(item.user_id, item.user_name)} đã tự hủy do quá 3 phút chưa duyệt.`,
      });
    }
  }

  // B. Quét các phiên ACTIVE đang ở ngoài
  const { results: activeList } = await env.DB.prepare(
    `SELECT chat_id, user_id, user_name, card_minutes, warned, started_at
     FROM active_sessions WHERE status = 'ACTIVE'`,
  ).all<{
    chat_id: number;
    user_id: number;
    user_name: string;
    card_minutes: number;
    warned: number;
    started_at: number;
  }>();

  for (const s of activeList || []) {
    const elapsedSec = ts - s.started_at;
    const allowedSec = s.card_minutes * 60;
    const remainingSec = allowedSec - elapsedSec;

    // Quá giờ thẻ + 5 phút ân hạn -> Tự động chốt lố giờ và giải phóng slot
    if (elapsedSec >= allowedSec + 300) {
      const actualMinutes = Math.ceil(elapsedSec / 60);
      await env.DB.batch([
        env.DB.prepare(
          `DELETE FROM active_sessions WHERE chat_id = ?1 AND user_id = ?2`,
        ).bind(s.chat_id, s.user_id),
        env.DB.prepare(
          `INSERT INTO overtime_logs (chat_id, user_id, user_name, card_minutes, actual_minutes, month_key, created_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
        ).bind(
          s.chat_id,
          s.user_id,
          s.user_name,
          s.card_minutes,
          actualMinutes,
          monthKey,
          ts,
        ),
      ]);

      await callTg(env.BOT_TOKEN, "sendMessage", {
        chat_id: s.chat_id,
        parse_mode: "HTML",
        text: `🚨 <b>CẢNH BÁO LỐ GIỜ QUÁ 5 PHÚT!</b>\n👤 Nhân viên: ${mentionHtml(s.user_id, s.user_name)}\n🎫 Thẻ <b>${s.card_minutes}p</b> nhưng đã đi <b>${actualMinutes}p</b> chưa <code>/ok</code>.\n⚠️ Hệ thống đã tự thu hồi thẻ và ghi nhận vi phạm!`,
      });
      continue;
    }

    // Còn <= 60 giây (hoặc đã lố nhẹ chưa quá 5p) và chưa cảnh báo -> Nhắc nhở 1 lần
    if (remainingSec <= 60 && s.warned === 0) {
      await env.DB.prepare(
        `UPDATE active_sessions SET warned = 1 WHERE chat_id = ?1 AND user_id = ?2`,
      )
        .bind(s.chat_id, s.user_id)
        .run();

      await callTg(env.BOT_TOKEN, "sendMessage", {
        chat_id: s.chat_id,
        parse_mode: "HTML",
        text: `⏰ Nhắc nhở ${mentionHtml(s.user_id, s.user_name)}: Thẻ <b>${s.card_minutes} phút</b> của bạn sắp/đã hết giờ, vui lòng quay lại vị trí và gõ <code>/ok</code>!`,
      });
    }
  }
}

// 2. Chạy lúc 07:50 và 19:50 giờ VN: Gửi thống kê ca cho từng nhóm & reset shift_stats
async function runShiftSummaryAndReset(env: Env) {
  const { timeStr } = getVnTimeInfo();
  const shiftLabel = timeStr.startsWith("07")
    ? "CA ĐÊM (20:00 - 08:00)"
    : "CA NGÀY (08:00 - 20:00)";

  const { results: groups } = await env.DB.prepare(
    `SELECT chat_id FROM groups`,
  ).all<{ chat_id: number }>();

  for (const g of groups || []) {
    const { results: stats } = await env.DB.prepare(
      `SELECT user_id, user_name, card_5, card_10, card_30, total
       FROM shift_stats WHERE chat_id = ?1 ORDER BY total DESC`,
    )
      .bind(g.chat_id)
      .all<{
        user_id: number;
        user_name: string;
        card_5: number;
        card_10: number;
        card_30: number;
        total: number;
      }>();

    if (!stats || stats.length === 0) continue;

    const lines = stats.map(
      (st, idx) =>
        `${idx + 1}. ${mentionHtml(st.user_id, st.user_name)}: <b>${st.total} lượt</b> (5p: ${st.card_5} | 10p: ${st.card_10} | 30p: ${st.card_30})`,
    );

    const res = await callTg(env.BOT_TOKEN, "sendMessage", {
      chat_id: g.chat_id,
      parse_mode: "HTML",
      text: `📊 <b>TỔNG KẾT ĐÁNH THẺ ${shiftLabel}</b>\n\n${lines.join("\n")}`,
    });

    // Nếu bot bị kick khỏi nhóm (403), tự động dọn nhóm khỏi DB
    if (!res.ok && res.error_code === 403) {
      await env.DB.batch([
        env.DB.prepare(`DELETE FROM groups WHERE chat_id = ?1`).bind(g.chat_id),
        env.DB.prepare(`DELETE FROM active_sessions WHERE chat_id = ?1`).bind(
          g.chat_id,
        ),
        env.DB.prepare(`DELETE FROM shift_stats WHERE chat_id = ?1`).bind(
          g.chat_id,
        ),
      ]);
    }
  }

  // Xóa toàn bộ thống kê ca cũ để bắt đầu ca mới
  await env.DB.prepare(`DELETE FROM shift_stats`).run();
}

// 3. Chạy lúc 08:00 sáng ngày 01 hàng tháng (giờ VN): Báo cáo tháng trước & xóa dữ liệu tháng trước
async function runMonthlyReportAndCleanup(env: Env) {
  const { prevMonthKey } = getVnTimeInfo();
  const { results: groups } = await env.DB.prepare(
    `SELECT chat_id FROM groups`,
  ).all<{ chat_id: number }>();

  for (const g of groups || []) {
    const reportText = await buildMonthlyOvertimeReport(
      env.DB,
      g.chat_id,
      prevMonthKey,
      `📅 <b>BÁO CÁO TỔNG KẾT LỐ GIỜ THÁNG ${prevMonthKey}</b>`,
    );

    await callTg(env.BOT_TOKEN, "sendMessage", {
      chat_id: g.chat_id,
      parse_mode: "HTML",
      text: `${reportText}\n\n🧹 <i>Dữ liệu lố giờ tháng ${prevMonthKey} đã được tự động dọn dẹp để bắt đầu chu kỳ mới.</i>`,
    });
  }

  // Chỉ xóa đúng dữ liệu của tháng trước (không ảnh hưởng dữ liệu mới phát sinh từ 00:00 ngày 01)
  await env.DB.prepare(`DELETE FROM overtime_logs WHERE month_key = ?1`)
    .bind(prevMonthKey)
    .run();
}
