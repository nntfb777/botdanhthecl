import { Hono } from "hono";
import { handleCron } from "./cron";
import { handleUpdate } from "./handlers";
import { Env } from "./telegram";

const app = new Hono<{ Bindings: Env }>();

// Health check
app.get("/", (c) => c.text("Bot Danh The Cloudflare Worker is running."));

// Endpoint nhận Webhook từ Telegram
app.post("/webhook", async (c) => {
  const secretHeader = c.req.header("X-Telegram-Bot-Api-Secret-Token");
  if (c.env.WEBHOOK_SECRET && secretHeader !== c.env.WEBHOOK_SECRET) {
    return c.json({ ok: false, error: "Unauthorized" }, 401);
  }

  const update = await c.req.json();
  // Đưa vào waitUntil để trả HTTP 200 ngay cho Telegram, tránh Telegram retry khi D1 xử lý
  c.executionCtx.waitUntil(handleUpdate(c.env, update));

  return c.json({ ok: true });
});

export default {
  fetch: app.fetch,
  async scheduled(
    controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext,
  ) {
    ctx.waitUntil(handleCron(env, controller.cron));
  },
};
