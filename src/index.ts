import { handleCron } from "./cron";
import { handleUpdate } from "./handlers";
import { Env, notifyErrorGroup } from "./telegram";

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<Response> {
    if (request.method !== "POST") {
      return new Response("OK", { status: 200 });
    }

    // Nếu có cấu hình WEBHOOK_SECRET thì kiểm tra header Telegram
    if (env.WEBHOOK_SECRET) {
      const secretHeader = request.headers.get(
        "x-telegram-bot-api-secret-token",
      );
      if (secretHeader !== env.WEBHOOK_SECRET) {
        return new Response("Unauthorized", { status: 401 });
      }
    }

    let update: any;
    try {
      update = await request.json();
    } catch {
      return new Response("Bad Request", { status: 400 });
    }

    // Trả 200 nhanh cho Telegram để tránh retry trùng, xử lý nền qua ctx.waitUntil
    ctx.waitUntil(
      handleUpdate(env, update).catch(async (err) => {
        console.error("[index:fetch] Lỗi handleUpdate:", err);
        await notifyErrorGroup(env.BOT_TOKEN, "index:fetch", err);
      }),
    );

    return new Response("OK", { status: 200 });
  },

  async scheduled(
    event: ScheduledEvent,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<void> {
    ctx.waitUntil(
      handleCron(env, event.cron).catch(async (err) => {
        console.error("[index:scheduled] Lỗi handleCron:", err);
        await notifyErrorGroup(env.BOT_TOKEN, "index:scheduled", err, {
          cron: event.cron,
        });
      }),
    );
  },
};
