import { Hono } from "hono";
import { handleCron } from "./cron";
import { handleUpdate } from "./handlers";
import { Env, notifyErrorGroup } from "./telegram";

const app = new Hono<{ Bindings: Env }>();

function logTraceback(scope: string, err: unknown) {
  if (err instanceof Error) {
    console.error(
      `\n=== ❌ TRACEBACK [${scope}] ===\n${err.message}\n${err.stack}\n==============================`,
    );
  } else {
    console.error(
      `\n=== ❌ ERROR [${scope}] ===\n`,
      err,
      "\n==============================",
    );
  }
}

app.get("/", (c) => c.text("Bot Danh The Cloudflare Worker is running."));

app.post("/webhook", async (c) => {
  const secretHeader = c.req.header("X-Telegram-Bot-Api-Secret-Token");
  if (c.env.WEBHOOK_SECRET && secretHeader !== c.env.WEBHOOK_SECRET) {
    console.error("[webhook] 401 Unauthorized");
    return c.json({ ok: false, error: "Unauthorized" }, 401);
  }

  let update: any;
  try {
    update = await c.req.json();
  } catch (err) {
    logTraceback("webhook:json", err);
    await notifyErrorGroup(c.env.BOT_TOKEN, "webhook:json", err);
    return c.json({ ok: false, error: "Invalid JSON" }, 400);
  }

  const chatId =
    update?.message?.chat?.id ??
    update?.callback_query?.message?.chat?.id ??
    "N/A";
  const textOrData =
    update?.message?.text ?? update?.callback_query?.data ?? "N/A";

  console.log(
    "[webhook] update_id:",
    update?.update_id,
    "chat_id:",
    chatId,
    "text:",
    textOrData,
  );

  c.executionCtx.waitUntil(
    handleUpdate(c.env, update).catch(async (err) => {
      logTraceback("handleUpdate", err);
      await notifyErrorGroup(c.env.BOT_TOKEN, "handleUpdate", err, {
        update_id: update?.update_id,
        chat_id: chatId,
        text: textOrData,
      });
    }),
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
      handleCron(env, controller.cron).catch(async (err) => {
        logTraceback(`cron:${controller.cron}`, err);
        await notifyErrorGroup(env.BOT_TOKEN, `cron:${controller.cron}`, err, {
          cron: controller.cron,
        });
      }),
    );
  },
};
