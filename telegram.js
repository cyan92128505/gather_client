const API_BASE = "https://api.telegram.org";

function config() {
  return {
    token: process.env.TG_BOT_TOKEN,
    chatId: process.env.TG_CHAT_ID,
    // Optional second lock: in a group chat, restrict commands to one person.
    userId: process.env.TG_USER_ID,
  };
}

async function callApi(method, body) {
  const { token } = config();
  if (!token) throw new Error("TG_BOT_TOKEN missing");
  const res = await fetch(`${API_BASE}/bot${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  if (!json.ok) throw new Error(`${method} failed: ${json.description}`);
  return json.result;
}

async function sendTelegram(text, { silent = false } = {}) {
  const { chatId } = config();
  if (!chatId) {
    console.error("telegram config missing (TG_BOT_TOKEN / TG_CHAT_ID)");
    return;
  }
  try {
    await callApi("sendMessage", { chat_id: chatId, text, disable_notification: silent });
  } catch (err) {
    console.error("telegram send error:", err?.message || err);
  }
}

// Long polling, so no public URL or inbound port is needed: this works fine on a
// machine behind NAT, which a webhook would not.
function startCommandPolling(handler, log = console.log) {
  const { chatId, userId } = config();
  let offset = 0;
  let stopped = false;
  let backoffMs = 1000;

  async function loop() {
    while (!stopped) {
      try {
        const updates = await callApi("getUpdates", {
          offset,
          timeout: 30,
          allowed_updates: ["message"],
        });
        backoffMs = 1000;

        for (const update of updates) {
          offset = update.update_id + 1;
          const message = update.message;
          const text = message?.text?.trim();
          if (!text?.startsWith("/")) continue;

          // Anyone who learns the bot's name can message it; only our own chat
          // (and optionally our own user id) may drive presence.
          if (String(message.chat?.id) !== String(chatId)) {
            log(`[tg] ignoring command from chat ${message.chat?.id}`);
            continue;
          }
          if (userId && String(message.from?.id) !== String(userId)) {
            log(`[tg] ignoring command from user ${message.from?.id}`);
            continue;
          }

          const [rawCommand, ...args] = text.split(/\s+/);
          const command = rawCommand.split("@")[0].slice(1).toLowerCase();
          log(`[tg] command: ${command} ${args.join(" ")}`);

          try {
            const reply = await handler(command, args, {
              chatId: message.chat?.id,
              userId: message.from?.id,
              userName: message.from?.username,
            });
            if (reply) await sendTelegram(reply);
          } catch (err) {
            log("[tg] handler error:", err?.message || err);
            await sendTelegram(`指令執行失敗：${err?.message || err}`);
          }
        }
      } catch (err) {
        log("[tg] poll error:", err?.message || err);
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
        backoffMs = Math.min(backoffMs * 2, 60000);
      }
    }
  }

  loop();
  return () => {
    stopped = true;
  };
}

async function setCommandMenu(commands) {
  try {
    await callApi("setMyCommands", { commands });
  } catch (err) {
    console.error("telegram setMyCommands error:", err?.message || err);
  }
}

module.exports = { sendTelegram, startCommandPolling, setCommandMenu };
