import { buildStat } from "./handlers";
import {
  Env,
  LIMIT_AFTER,
  WARNING_BEFORE,
  callTg,
  elapsedMinutes,
  getVnTimeInfo,
  notifyErrorGroup,
  nowSec,
} from "./telegram";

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
               SET status = 'ACTIVE', warned = 0, started_at = ?1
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
          try {
            await callTg(env.BOT_TOKEN, "editMessageText", {
              chat_id: p.chat_id,
              message_id: p.reply_message_id,
              text: ` ${p.user_name} có thời gian ${p.card_minutes} phút - Đã xác nhận.`,
            });
          } catch (editErr) {
            console.error(
              "[pendingTimeout] Lỗi editMessageText autoConfirm:",
              editErr,
            );
            await notifyErrorGroup(
              env.BOT_TOKEN,
              "pendingTimeout:editAutoConfirm",
              editErr,
              {
                chat_id: p.chat_id,
                user_id: p.user_id,
              },
            );
          }
        }
        continue;
      }

      await env.DB.prepare(
        `DELETE FROM active_sessions WHERE chat_id = ?1 AND user_id = ?2`,
      )
        .bind(p.chat_id, p.user_id)
        .run();

      if (p.reply_message_id) {
        try {
          await callTg(env.BOT_TOKEN, "editMessageText", {
            chat_id: p.chat_id,
            message_id: p.reply_message_id,
            text: `❌ ${p.user_name} không xác nhận trong vòng 3 phút.\nYêu cầu đã tự động bị hủy.`,
          });
        } catch (editErr) {
          console.error("[pendingTimeout] Lỗi editMessageText hủy:", editErr);
          await notifyErrorGroup(
            env.BOT_TOKEN,
            "pendingTimeout:editCancel",
            editErr,
            {
              chat_id: p.chat_id,
              user_id: p.user_id,
            },
          );
        }
      }

      try {
        await callTg(env.BOT_TOKEN, "sendMessage", {
          chat_id: p.chat_id,
          text: `⚠️ ${p.user_name} đã quá 3 phút nhưng chưa xác nhận bắt đầu.\nYêu cầu đã tự động hủy.`,
          ...(p.command_message_id
            ? { reply_to_message_id: p.command_message_id }
            : {}),
        });
      } catch (sendErr) {
        console.error("[pendingTimeout] Lỗi sendMessage hủy:", sendErr);
        await notifyErrorGroup(
          env.BOT_TOKEN,
          "pendingTimeout:sendCancel",
          sendErr,
          {
            chat_id: p.chat_id,
            user_id: p.user_id,
          },
        );
      }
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

  // 2. Quét user ACTIVE: cảnh báo trước 0.5 phút (30s) và lố giờ sau card + 5 phút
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
      }>
    | undefined;

  try {
    const res = await env.DB.prepare(
      `SELECT chat_id, user_id, user_name, card_minutes, warned, reply_chat_id, reply_message_id, started_at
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
      const warningTime = u.card_minutes - WARNING_BEFORE;
      const targetChatId = u.reply_chat_id ?? u.chat_id;

      if (u.warned === 0 && elapsed >= warningTime) {
        try {
          const warnRes = await callTg(env.BOT_TOKEN, "sendMessage", {
            chat_id: targetChatId,
            ...(u.reply_message_id
              ? { reply_to_message_id: u.reply_message_id }
              : {}),
            text: `[${u.user_name}](tg://user?id=${u.user_id}) còn 30 giây nữa sẽ lố giờ.\nNhớ đánh thẻ /ok nhé.`,
            parse_mode: "Markdown",
          });
          if (!warnRes.ok && warnRes.error_code === 403) {
            await env.DB.prepare(`DELETE FROM groups WHERE chat_id = ?1`)
              .bind(u.chat_id)
              .run();
          }
          await env.DB.prepare(
            `UPDATE active_sessions SET warned = 1 WHERE chat_id = ?1 AND user_id = ?2`,
          )
            .bind(u.chat_id, u.user_id)
            .run();
        } catch (warnErr) {
          console.error(
            `[overtime:warn] Lỗi cảnh báo chat_id=${u.chat_id} user_id=${u.user_id}:`,
            warnErr,
          );
          await notifyErrorGroup(env.BOT_TOKEN, "overtime:warn", warnErr, {
            chat_id: u.chat_id,
            user_id: u.user_id,
          });
        }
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
        }

        try {
          const otRes = await callTg(env.BOT_TOKEN, "sendMessage", {
            chat_id: targetChatId,
            ...(u.reply_message_id
              ? { reply_to_message_id: u.reply_message_id }
              : {}),
            text: `🚨 Tổ trưởng ơi! 👤 ${u.user_name} (🎫 Thẻ : ${u.card_minutes} phút) đã lố giờ 5 phút rồi nè!`,
          });
          if (!otRes.ok && otRes.error_code === 403) {
            await env.DB.prepare(`DELETE FROM groups WHERE chat_id = ?1`)
              .bind(u.chat_id)
              .run();
          }
        } catch (otErr) {
          console.error(
            `[overtime:send] Lỗi gửi báo lố giờ chat_id=${u.chat_id} user_id=${u.user_id}:`,
            otErr,
          );
          await notifyErrorGroup(env.BOT_TOKEN, "overtime:send", otErr, {
            chat_id: u.chat_id,
            user_id: u.user_id,
          });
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
  const { prevMonthKey } = getVnTimeInfo();
  const [prevYear, prevMonth] = prevMonthKey.split("-");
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
        text = `🎉 Tháng ${Number(prevMonth)}/${prevYear} chưa có ai bị ghi nhận lố giờ.`;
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
        text = `📊 Thống kê số lần lố giờ trong tháng ${Number(prevMonth)}/${prevYear} của ${title}\n\n`;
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
