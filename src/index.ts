import { Hono } from "hono";
import { handleCron } from "./cron";
import { handleUpdate } from "./handlers";
import { Env } from "./telegram";

const app = new Hono<{ Bindings: Env }>();

function formatError(context: string, err: unknown) {
  if (err instanceof Error) {
    console.error(
      `\n=== ❌ TRACEBACK [${context}] ===\nMessage: ${err.message}\nStack:\n${err.stack}\n==============================`,
    );
  } else {
    console.error(
      `\n=== ❌ ERROR [${context}] ===\n`,
      err,
      "\n==============================",
    );
  }
}

app.get("/", (c) => c.text("Bot Danh The Cloudflare Worker is running."));

app.post("/webhook", async (c) => {
  const secretHeader = c.req.header("X-Telegram-Bot-Api-Secret-Token");
  if (c.env.WEBHOOK_SECRET && secretHeader !== c.env.WEBHOOK_SECRET) {
    console.error("[webhook] 401 Unauthorized - Secret token không khớp");
    return c.json({ ok: false, error: "Unauthorized" }, 401);
  }

  const update = await c.req.json();
  console.log(
    "[webhook] Nhận update_id:",
    update?.update_id,
    "chat_id:",
    update?.message?.chat?.id ??
      update?.callback_query?.message?.chat?.id ??
      "N/A",
    "text:",
    update?.message?.text ?? update?.callback_query?.data ?? "N/A",
  );

  c.executionCtx.waitUntil(
    handleUpdate(c.env, update).catch((err) =>
      formatError("handleUpdate", err),
    ),
  );

  return c.json({ ok: true });
});

export default {
  fetch: app.fetch,
  async scheduled(
    controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext,
  ) {
    ctx.waitUntil(
      handleCron(env, controller.cron).catch((err) =>
        formatError(`cron:${controller.cron}`, err),
      ),
    );
  },
};
