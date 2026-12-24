const fs = require("node:fs");
const path = require("node:path");
const { loadEnvFile } = require("node:process");
const { Game } = require("./gather");
const { sendTelegram, startCommandPolling, setCommandMenu } = require("./telegram");
const { Presence } = require("./presence");
const { startMeetingLog } = require("./meeting");
const schedule = require("./schedule");
const stateStore = require("./state");


const LOG_DIR = process.env.LOG_DIR || "/app/logs";
const LOG_FILE = path.join(LOG_DIR, "app.log");

// Same actor + same kind within this window collapses into one notification,
// so a burst of rings/high-fives does not turn into a burst of TG messages.
const COOLDOWN_MS = Number(process.env.NOTIFY_COOLDOWN_MS || 20000);
const RECONCILE_MS = 30000;

const formatter = new Intl.DateTimeFormat("zh-TW", {
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "numeric",
  hour12: false,
  minute: "numeric",
  weekday: "long",
  timeZone: schedule.TZ,
});

const clockFormatter = new Intl.DateTimeFormat("zh-TW", {
  month: "numeric",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
  timeZone: schedule.TZ,
});

// Fail fast at boot if the log dir is not writable, instead of throwing per line.
fs.mkdirSync(LOG_DIR, { recursive: true });

function log(...args) {
  const line = `[${formatter.format(new Date())}] ${args.join(" ")}`;
  console.log(line);                    // keep stdout so docker logs stays alive
  fs.appendFileSync(LOG_FILE, line + "\n");
}

const clock = (date) => (date ? clockFormatter.format(new Date(date)) : "-");

function parseDuration(text) {
  const match = /^(\d+)\s*([hm]?)$/i.exec((text || "").trim());
  if (!match) return null;
  const value = Number(match[1]);
  const unit = match[2].toLowerCase();
  return unit === "h" ? value * 3600000 : value * 60000;   // bare number means minutes
}

function humanizeSince(since) {
  if (!since) return "-";
  const mins = Math.floor((Date.now() - new Date(since).getTime()) / 60000);
  if (mins < 60) return `${mins} 分鐘`;
  return `${Math.floor(mins / 60)} 小時 ${mins % 60} 分鐘`;
}

function main() {
  try {
    loadEnvFile(".env");
  } catch {
    // env provided by the runtime environment (e.g. Docker compose env_file)
  }

  const { API_KEY, SPACE_ID, OWNER_NAME } = process.env;
  if (!OWNER_NAME) {
    console.error("[config] missing OWNER_NAME");
    process.exit(1);
  }
  const DEBUG_EVENTS = process.env.DEBUG_EVENTS === "1";
  log("[config] owner name =", OWNER_NAME);

  // The listener never enters the space: it only watches. Presence is a separate
  // connection precisely so switching presence off cannot take the listener with it.
  const game = new Game(SPACE_ID, () => Promise.resolve({ apiKey: API_KEY }));
  game.connect();
  game.subscribeToConnection((connected) => log("connected?", connected));

  const ownerNameLc = OWNER_NAME.trim().toLowerCase();

  function nameOf(uid) {
    return game.getPlayer(uid)?.name?.trim() || "";
  }

  function uidOfEncId(encId) {
    return encId ? game.getPlayerUidFromEncId(encId) : undefined;
  }

  // The owner is a normal player in the space, so their uid is only known once
  // they are in the player map. Resolve by display name every time (cheap) so a
  // re-login with a new uid still matches.
  function ownerUid() {
    for (const [uid, player] of Object.entries(game.players || {})) {
      if ((player?.name || "").trim().toLowerCase() === ownerNameLc) return uid;
    }
    return undefined;
  }

  function isOwnerUid(uid) {
    if (!uid) return false;
    if (uid === ownerUid()) return true;
    return nameOf(uid).toLowerCase() === ownerNameLc;   // fallback before the map fills
  }

  const lastNotified = new Map();

  function notify(kind, actor, text) {
    const key = `${kind}:${actor}`;
    const now = Date.now();
    const prev = lastNotified.get(key);
    if (prev && now - prev < COOLDOWN_MS) {
      log(`[skip] ${key} within cooldown`);
      return;
    }
    lastNotified.set(key, now);
    log(`[notify] ${text}`);
    sendTelegram(text);
  }

  // --- someone is trying to get your attention -------------------------------

  game.subscribeToEvent("playerWaves", (data, context) => {
    const targetId = data.playerWaves.targetId;
    const waver = context.player?.name?.trim() || nameOf(context.playerId) || "(unknown)";
    log(`[wave] ${waver} -> ${nameOf(targetId) || targetId}`);
    if (!isOwnerUid(targetId)) return;
    notify("wave", waver, `${waver} 在 Gather 對你(${OWNER_NAME})揮手了`);
  });

  game.subscribeToEvent("playerHighFives", (data, context) => {
    const targetId = context.targetId || uidOfEncId(data.playerHighFives.encIdTarget);
    const actor = context.player?.name?.trim() || nameOf(context.playerId) || "(unknown)";
    log(`[highfive] ${actor} -> ${nameOf(targetId) || targetId}`);
    if (!isOwnerUid(targetId)) return;
    notify("highfive", actor, `${actor} 在 Gather 對你(${OWNER_NAME})擊掌了`);
  });

  game.subscribeToEvent("playerEntersWhisperV2", (data, context) => {
    const targetId = context.targetId || uidOfEncId(data.playerEntersWhisperV2.encIdTarget);
    const actor = context.player?.name?.trim() || nameOf(context.playerId) || "(unknown)";
    log(`[whisper] ${actor} -> ${nameOf(targetId) || targetId}`);
    if (!isOwnerUid(targetId)) return;
    notify("whisper", actor, `${actor} 在 Gather 開始對你(${OWNER_NAME})私語(whisper)`);
  });

  // Every player's spotlight state is replayed on connect and rebroadcast as
  // players come and go: encId is the player, spotlighted is an on/off flag
  // (spotlightedBy is a legacy field that just repeats encId). Only a switch
  // to on after the initial sync is worth a line or a message.
  game.subscribeToEvent("playerSpotlights", (data, context) => {
    if (!data.playerSpotlights.spotlighted || !game.synced) return;
    const targetId = context.playerId;
    log(`[spotlight] ${nameOf(targetId) || targetId}`);
    if (!isOwnerUid(targetId)) return;
    notify("spotlight", targetId, `你(${OWNER_NAME})在 Gather 被設為 spotlight`);
  });

  // followTarget is the uid being followed; "" means the player stopped
  // following. The connect replay is skipped so a reconnect does not repeat
  // a message about someone who was already following you.
  game.subscribeToEvent("playerSetsFollowTarget", (data, context) => {
    const targetId = data.playerSetsFollowTarget.followTarget;
    if (!targetId || !game.synced) return;
    const actor = context.player?.name?.trim() || nameOf(context.playerId) || "(unknown)";
    log(`[follow] ${actor} -> ${nameOf(targetId) || targetId}`);
    if (!isOwnerUid(targetId) || isOwnerUid(context.playerId)) return;
    notify("follow", actor, `${actor} 在 Gather 開始跟隨你(${OWNER_NAME})`);
  });

  // "Request to lead": someone asks you to follow them. Like a ring, the event
  // carries only the requester and the server delivers it to the person asked.
  game.subscribeToEvent("playerRequestsToLead", (data, context) => {
    if (isOwnerUid(context.playerId)) return;             // your own request echoing back
    const actor = context.player?.name?.trim() || nameOf(context.playerId) || "(unknown)";
    log(`[lead] ${actor}`);
    notify("lead", actor, `${actor} 在 Gather 請你(${OWNER_NAME})跟隨他`);
  });

  // The ring event carries only the ringer: the server delivers it to the
  // person being rung, so anything that reaches this client is aimed at you.
  game.subscribeToEvent("playerRings", (data, context) => {
    const actor = context.player?.name?.trim() || nameOf(context.playerId) || "(unknown)";
    if (isOwnerUid(context.playerId)) return;             // your own ring echoing back
    log(`[ring] ${actor}`);
    notify("ring", actor, `${actor} 在 Gather 呼叫(ring)你了`);
  });

  // --- chat ------------------------------------------------------------------

  game.subscribeToEvent("playerChats", (data) => {
    const { senderId, senderName, recipient, contents, messageType } = data.playerChats;
    const sender = (senderName || "").trim() || nameOf(senderId) || "(unknown)";
    log(`[chat] ${sender} -> ${recipient} (${messageType}): ${contents}`);

    if (isOwnerUid(senderId)) return;                     // your own messages
    const body = contents || "";
    const isDm = isOwnerUid(recipient);
    const isMention = body.toLowerCase().includes(ownerNameLc)
      || body.toLowerCase().includes(`@${ownerNameLc}`);
    if (!isDm && !isMention) return;

    const preview = body.length > 200 ? `${body.slice(0, 200)}…` : body;
    const label = isDm ? "私訊你" : "在聊天室提到你";
    notify(isDm ? "dm" : "mention", sender, `${sender} 在 Gather ${label}：\n${preview}`);
  });

  // --- presence control ------------------------------------------------------

  const state = stateStore.load();
  const presence = new Presence({
    apiKey: API_KEY,
    spaceId: SPACE_ID,
    ownerName: OWNER_NAME,
    mapOverride: process.env.ENTER_MAP,
    log,
  });

  startMeetingLog({
    game,
    getPresenceGame: () => presence.game,
    ownerName: OWNER_NAME,
    logDir: LOG_DIR,
    timeZone: schedule.TZ,
    log,
  });

  function manualActive() {
    if (!state.manual) return false;
    if (!state.manual.until) return true;
    if (Date.now() < new Date(state.manual.until).getTime()) return true;
    state.manual = null;                                  // expired
    stateStore.save(state);
    return false;
  }

  function desiredPresence() {
    if (manualActive()) return state.manual.desired;
    return schedule.isWithin(state.schedule);
  }

  function desiredReason() {
    if (manualActive()) {
      const until = state.manual.until ? `至 ${clock(state.manual.until)}` : "無期限";
      return `手動${state.manual.desired ? "開啟" : "關閉"}(${until})`;
    }
    if (!state.schedule?.enabled) return "排程關閉";
    return schedule.isWithin(state.schedule) ? "工作時間內" : "非工作時間";
  }

  let reconciling = false;
  let reconcilePending = false;

  async function reconcile({ announce = true } = {}) {
    // Dropping an overlapping call would leave the desired state unapplied until
    // the next tick, so remember it and run once the current pass finishes.
    if (reconciling) {
      reconcilePending = true;
      return;
    }
    reconciling = true;
    try {
      const want = desiredPresence();
      if (want === presence.on) return;

      if (want) {
        const result = await presence.start();
        if (!result.ok) {
          if (announce) await sendTelegram(`Gather presence 啟動失敗：${result.error}`);
          return;
        }
        if (announce) {
          await sendTelegram(`Gather presence 已開啟（${desiredReason()}）\n地圖：${presence.mapId}`);
        }
      } else {
        await presence.stop();
        if (announce) await sendTelegram(`Gather presence 已關閉（${desiredReason()}）`);
      }
    } finally {
      reconciling = false;
      if (reconcilePending) {
        reconcilePending = false;
        await reconcile({ announce });
      }
    }
  }

  async function setManual(desired, args) {
    const durationMs = args[0] ? parseDuration(args[0]) : null;
    if (args[0] && durationMs === null) return "時間格式看不懂，用 2h 或 90m 這種寫法";

    let until = null;
    if (durationMs) {
      until = new Date(Date.now() + durationMs).toISOString();
    } else if (state.schedule?.enabled) {
      // Without an explicit duration a manual override lasts until the schedule
      // would flip anyway, so a one-off never silently becomes permanent.
      until = schedule.nextBoundary(state.schedule)?.toISOString() || null;
    }

    state.manual = { desired, until };
    stateStore.save(state);
    await reconcile({ announce: false });

    const window = until ? `，至 ${clock(until)}` : "（無期限，直到你改變它）";
    const applied = presence.on === desired
      ? `presence ${presence.on ? "已開啟" : "已關閉"}${window}`
      : `已設定為 ${desired ? "開啟" : "關閉"}${window}，但目前實際是 ${presence.on ? "開啟" : "關閉"}`;
    return presence.on ? `${applied}\n地圖：${presence.mapId}` : applied;
  }

  function statusText() {
    const lines = [
      `presence：${presence.on ? "開啟" : "關閉"}（${desiredReason()}）`,
      presence.on ? `　已持續 ${humanizeSince(presence.since)}，地圖 ${presence.mapId}` : null,
      `連線：listener ${game.engine ? "已連" : "未連"}／presence ${presence.connected ? "已連" : "未連"}`,
      `排程：${schedule.describeSchedule(state.schedule)}`,
      state.schedule?.enabled ? `下次切換：${clock(schedule.nextBoundary(state.schedule))}` : null,
      `你在空間裡：${ownerUid() ? "是" : "否"}｜空間人數：${Object.keys(game.players || {}).length}`,
    ];
    return lines.filter(Boolean).join("\n");
  }

  const HELP = [
    "/on [2h]    開啟 presence（省略時間則到排程下次切換為止）",
    "/off [2h]   關閉 presence",
    "/auto       取消手動，交還給排程",
    "/status     目前狀態",
    "/hours 09:30-18:30 [mon-fri]   設定工作時間；/hours off 關閉排程",
    "/who        現在誰在空間裡",
    "/whoami     你的 Telegram user id 與這個聊天室的 chat id",
    "/help       這份說明",
  ].join("\n");

  async function handleCommand(command, args, meta = {}) {
    switch (command) {
      case "whoami":
        // Handy for filling in TG_CHAT_ID / TG_USER_ID without stopping the
        // service to run getUpdates by hand.
        return [
          `你的 user id：${meta.userId ?? "?"}`,
          `這個聊天室 chat id：${meta.chatId ?? "?"}`,
          "",
          `目前設定：TG_CHAT_ID=${process.env.TG_CHAT_ID || "(未設)"}｜TG_USER_ID=${process.env.TG_USER_ID || "(未設)"}`,
        ].join("\n");
      case "on":
        return setManual(true, args);
      case "off":
        return setManual(false, args);
      case "auto":
        state.manual = null;
        stateStore.save(state);
        await reconcile({ announce: false });
        return `已交還排程：${schedule.describeSchedule(state.schedule)}\npresence：${presence.on ? "開啟" : "關閉"}`;
      case "status":
        return statusText();
      case "hours": {
        if (!args.length) return `目前排程：${schedule.describeSchedule(state.schedule)}`;
        if (args[0].toLowerCase() === "off") {
          state.schedule = { ...state.schedule, enabled: false };
          stateStore.save(state);
          await reconcile({ announce: false });
          return `排程已關閉，presence 只跟著 /on /off 走\n目前：${presence.on ? "開啟" : "關閉"}`;
        }
        const parsed = schedule.parseSchedule(args.join(" "));
        if (!parsed) return "格式看不懂，例如：/hours 09:30-18:30 mon-fri";
        state.schedule = parsed;
        state.manual = null;                              // a new window supersedes an old override
        stateStore.save(state);
        await reconcile({ announce: false });
        return `排程已設為 ${schedule.describeSchedule(parsed)}\n下次切換：${clock(schedule.nextBoundary(parsed))}`;
      }
      case "who": {
        const names = Object.values(game.players || {})
          .map((p) => p?.name?.trim())
          .filter(Boolean);
        return names.length ? `空間裡 ${names.length} 人：\n${names.join("、")}` : "空間裡沒有人";
      }
      case "help":
      case "start":
        return HELP;
      default:
        return `不認得的指令：/${command}\n\n${HELP}`;
    }
  }

  startCommandPolling(handleCommand, log);
  setCommandMenu([
    { command: "on", description: "開啟 presence" },
    { command: "off", description: "關閉 presence" },
    { command: "auto", description: "交還排程" },
    { command: "status", description: "目前狀態" },
    { command: "hours", description: "設定工作時間" },
    { command: "who", description: "誰在空間裡" },
    { command: "whoami", description: "你的 user id / chat id" },
    { command: "help", description: "說明" },
  ]);

  // Restart resumes whatever was in effect, and says so: "you think it is on but
  // it quietly came back off" is the failure mode worth spending a message on.
  reconcile({ announce: false }).then(() => {
    sendTelegram(
      `Gather 通知服務已啟動\npresence：${presence.on ? "開啟" : "關閉"}（${desiredReason()}）\n排程：${schedule.describeSchedule(state.schedule)}`,
      { silent: true },
    );
  });
  setInterval(() => reconcile(), RECONCILE_MS);

  // --- discovery -------------------------------------------------------------

  // Set DEBUG_EVENTS=1 to log every attention-shaped event (without notifying),
  // so anything still missing can be identified from logs/app.log.
  if (DEBUG_EVENTS) {
    const watched = [
      "playerNotifies",
      "playerShootsConfetti",
      "playerSetsEmoteV2",
      "playerSetsTextStatus",
      "playerSetsEmojiStatus",
      "playerInteractsWithObject",
      "playerTriggersObject",
      "playerSetsLastRaisedHand",
      "accessRequestsUpdated",
      "accessRequestRespondedTo",
      "playerJoins",
      "playerExits",
    ];
    for (const event of watched) {
      game.subscribeToEvent(event, (data, context) => {
        const actor = context.player?.name?.trim() || nameOf(context.playerId) || "(unknown)";
        log(`[debug:${event}] from=${actor} data=${JSON.stringify(data[event])}`);
      });
    }
  }

  // Exported for the smoke test: the control logic is worth exercising without
  // touching the real space.
  const app = { handleCommand, statusText, reconcile, presence, state, desiredPresence };

  async function shutdown() {
    log("shutting down...");
    try {
      await presence.stop();
    } catch {
      // best effort
    }
    process.exit(0);
  }
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  return app;
}

if (require.main === module) main();

module.exports = { main };
