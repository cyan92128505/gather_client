// Step 1 verification: can a headless SDK client hold a real presence in the
// space, so other people can see it and aim wave/ring/whisper at it?
//
// This script does NOT touch main.js or the running container. Run it locally:
//   node presence-test.js
// Stop it with Ctrl-C, which exits the space cleanly.
//
// What to watch for, in order:
//   [1] "entered as uid=..."      -> enter() worked
//   [2] ask a colleague (or a second browser) whether your avatar is visible
//   [3] have them wave / ring / whisper at you -> events must show up here
//   [4] then open Gather in Safari yourself -> watch what the kick looks like

const { loadEnvFile } = require("node:process");
const { Game } = require("@gathertown/gather-game-client");

try {
  loadEnvFile(".env");
} catch {
  // env may come from the shell
}

const { API_KEY, SPACE_ID, OWNER_NAME } = process.env;
const ENTER_MAP = process.env.ENTER_MAP;                       // optional: force a map id
const TEXT_STATUS = process.env.PRESENCE_TEXT_STATUS || "";    // optional: e.g. "手機通知中"
const DRY_RUN = process.env.DRY_RUN === "1";                   // connect and list maps, never enter

for (const [key, value] of Object.entries({ API_KEY, SPACE_ID, OWNER_NAME })) {
  if (!value) {
    console.error(`[config] missing ${key}`);
    process.exit(1);
  }
}

const ts = () => new Date().toLocaleTimeString("zh-TW", { hour12: false, timeZone: "Asia/Taipei" });
const log = (...args) => console.log(`[${ts()}]`, ...args);

const game = new Game(SPACE_ID, () => Promise.resolve({ apiKey: API_KEY }));

let myUid;
let entered = false;
let kicked = false;
let shuttingDown = false;

const nameOf = (uid) => game.getPlayer(uid)?.name?.trim() || uid || "(unknown)";

function describeTarget(uid) {
  if (!uid) return "(unknown)";
  return uid === myUid ? `>>> 我自己 (${nameOf(uid)}) <<<` : nameOf(uid);
}

game.subscribeToConnection((connected) => log("connection:", connected));

// The kick is the whole point of test [4]: when you log in from Safari, does
// Gather drop this connection? Do not reconnect -- reconnecting would start a
// tug of war with your own browser, which is exactly the failure mode to avoid.
game.subscribeToDisconnection((code, reason) => {
  if (shuttingDown) return;                                    // our own Ctrl-C
  kicked = true;
  log(`!!! disconnected code=${code} reason=${reason ?? "(none)"}`);
  log("!!! NOT reconnecting on purpose - this is the kick behaviour we are testing");
  game.intendToBeConnected = false;
});

// The decisive observation now that browser and bot coexist: when the browser
// session goes away, does Gather drop the PLAYER (both sockets lose presence)
// or just that connection (bot keeps holding it)?
game.subscribeToEvent("playerExits", (data, context) => {
  if (context.playerId !== myUid) return;
  log("!!! MY PLAYER EXITED - presence did NOT survive; the bot socket is not holding it");
});
game.subscribeToEvent("playerJoins", (data, context) => {
  if (context.playerId !== myUid) return;
  log("my player joined (re-entered)");
});

// Any attention event, logged with who it was aimed at.
game.subscribeToEvent("playerWaves", (data, context) => {
  log(`[wave] ${nameOf(context.playerId)} -> ${describeTarget(data.playerWaves.targetId)}`);
});
game.subscribeToEvent("playerHighFives", (data, context) => {
  log(`[highfive] ${nameOf(context.playerId)} -> ${describeTarget(context.targetId)}`);
});
game.subscribeToEvent("playerRings", (data, context) => {
  log(`[ring] from ${nameOf(context.playerId)}`);
});
game.subscribeToEvent("playerEntersWhisperV2", (data, context) => {
  log(`[whisper] ${nameOf(context.playerId)} -> ${describeTarget(context.targetId)}`);
});
game.subscribeToEvent("playerChats", (data) => {
  const { senderName, senderId, recipient, contents, messageType } = data.playerChats;
  log(`[chat] ${senderName || nameOf(senderId)} -> ${describeTarget(recipient)} (${messageType}): ${contents}`);
});

function ownerCurrentMap() {
  const owner = Object.values(game.players || {})
    .find((p) => (p?.name || "").trim().toLowerCase() === OWNER_NAME.trim().toLowerCase());
  return owner?.map;
}

function busiestMap() {
  const counts = {};
  for (const player of Object.values(game.players || {})) {
    if (player?.map) counts[player.map] = (counts[player.map] || 0) + 1;
  }
  return Object.entries(counts).sort((a, b) => b[1] - a[1])[0]?.[0];
}

async function main() {
  log("connecting...");
  game.connect();
  await game.waitForInit();
  log("init done");

  const maps = { ...game.completeMaps, ...game.partialMaps };
  const mapIds = Object.keys(maps);
  log("maps seen:", mapIds.join(", ") || "(none yet)");

  // Entering the first map alphabetically would drop the avatar somewhere
  // nobody is. Prefer the room the owner is already in, else the busiest one.
  const mapId = ENTER_MAP || ownerCurrentMap() || busiestMap() || mapIds[0];
  log(`target map: ${mapId} ${ENTER_MAP ? "(from ENTER_MAP)" : "(auto-picked)"}`);
  if (!mapId) {
    log("no map id available - set ENTER_MAP to one of the ids above and retry");
    return;
  }

  // Anything already in the space belongs to someone else; whatever uid shows
  // up after enter() is us. The SDK never tells us our own uid directly.
  const before = new Set(Object.keys(game.players || {}));

  // Browser and bot were verified to coexist (no kick), and the current test
  // needs both connected at once, so being already online is only worth noting.
  if (ownerCurrentMap() && !DRY_RUN) {
    log(`note: "${OWNER_NAME}" is already online (browser session) - entering alongside it`);
  }

  if (DRY_RUN) {
    log("DRY_RUN=1 - connected and listed maps, not entering the space");
    log(`would enter map "${mapId}" as "${OWNER_NAME}"`);
    log(`players currently in space: ${Object.keys(game.players || {}).map(nameOf).join(", ") || "(none)"}`);
    return;
  }

  log(`entering map "${mapId}"...`);
  game.enter({ map: mapId });   // no name: the account name is authoritative

  setTimeout(() => {
    const after = Object.keys(game.players || {});
    const fresh = after.filter((uid) => !before.has(uid));
    // When the browser session is already connected our uid is not "fresh" --
    // both sockets are the same player -- so fall back to matching by name.
    myUid = fresh.find((uid) => nameOf(uid).toLowerCase() === OWNER_NAME.trim().toLowerCase())
      || fresh[0]
      || Object.keys(game.players || {}).find(
        (uid) => nameOf(uid).toLowerCase() === OWNER_NAME.trim().toLowerCase());
    entered = Boolean(myUid);

    if (entered) {
      log(`[1] OK - present as uid=${myUid} name="${nameOf(myUid)}" map="${mapId}"`);
      if (TEXT_STATUS) {
        game.setTextStatus(TEXT_STATUS);
        log(`     text status set to "${TEXT_STATUS}"`);
      }
    } else {
      log("[1] FAILED - no new player appeared after enter(); presence did not take");
      log(`     players currently in space: ${after.map(nameOf).join(", ") || "(none)"}`);
    }

    log("");
    log("[2] now check: does your avatar show up for someone else in the space?");
    log("[3] then ask them to wave / ring / whisper at you - events appear below");
    log("[4] last, open Gather in Safari yourself and watch for the kick");
    log("");
  }, 5000);

  // Heartbeat so an idle terminal still tells you the presence is alive.
  setInterval(() => {
    if (kicked) return;
    const present = Boolean(myUid && game.players?.[myUid]);
    const players = Object.entries(game.players || {})
      .map(([uid, p]) => (uid === myUid ? `*${p?.name || uid}*` : p?.name || uid))
      .join(", ");
    log(`alive | presence ${present ? "HELD" : "LOST"} | in space: ${players || "(none)"}`);
  }, 30000);
}

async function shutdown() {
  shuttingDown = true;
  log("exiting the space...");
  try {
    if (entered) game.exit();
    await game.disconnect();
  } catch (err) {
    log("shutdown error:", err?.message || err);
  }
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

main().catch((err) => {
  log("fatal:", err);
  process.exit(1);
});
