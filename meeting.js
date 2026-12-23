// Records when the owner is in a conversation, so meetings (stand-up running long,
// release discussions, the Friday requirements meeting) can be measured from their
// real start and end instead of assumed durations.
//
// Read-only: it never sends anything to the space and never notifies. It only
// appends a line to logs/meeting.jsonl when the owner's conversation state, map
// or private area (nook) changes, when the set of people in that area changes
// while in a conversation, and once at the start of each local day.
//
// inConversation is set by the owner's own browser/app client while a call is
// active; the headless presence socket never sets it, so a line with
// inConversation=true always means a real call.

const fs = require("node:fs");
const path = require("node:path");

const POLL_MS = 15000;
const NEARBY_TILES = 3;   // outside a nook, people this close count as "with you"

function startMeetingLog({ game, getPresenceGame, ownerName, logDir, timeZone, log }) {
  const file = path.join(logDir, "meeting.jsonl");
  const ownerLc = ownerName.trim().toLowerCase();
  let lastKey = null;
  let lastWith = "";
  let lastDay = null;

  // Local timestamp with offset in the configured zone (the container itself runs in UTC)
  const fmt = new Intl.DateTimeFormat("sv-SE", {
    timeZone: timeZone || "Asia/Taipei", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false, timeZoneName: "longOffset",
  });
  function stamp(date = new Date()) {
    const parts = Object.fromEntries(fmt.formatToParts(date).map((p) => [p.type, p.value]));
    const offset = (parts.timeZoneName || "GMT+08:00").replace("GMT", "") || "+00:00";
    return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${offset}`;
  }

  // The listener only watches, so it may hold partial maps; the presence socket has
  // entered a map and holds its complete data (including nooks). Look in both.
  function nookAt(mapId, x, y) {
    for (const g of [getPresenceGame(), game]) {
      const nooks = g?.completeMaps?.[mapId]?.nooks;
      if (!nooks) continue;
      for (const [id, nook] of Object.entries(nooks)) {
        if (nook?.nookCoords?.coords?.some((c) => c.x === x && c.y === y)) {
          return { id, name: nook.name || id };
        }
      }
      return null;   // map known, position not in any nook
    }
    return undefined;  // map data not available
  }

  function owner() {
    for (const [uid, player] of Object.entries(game.players || {})) {
      if ((player?.name || "").trim().toLowerCase() === ownerLc) return { uid, player };
    }
    return null;
  }

  function companions(me, myUid, nook) {
    const names = [];
    for (const [uid, p] of Object.entries(game.players || {})) {
      if (uid === myUid || !p?.name || p.map !== me.map) continue;
      const together = nook
        ? nookAt(p.map, p.x, p.y)?.id === nook.id
        : Math.max(Math.abs(p.x - me.x), Math.abs(p.y - me.y)) <= NEARBY_TILES;
      if (together) names.push(p.name.trim());
    }
    return names.sort();
  }

  function tick() {
    try {
      const found = owner();
      const me = found?.player;
      const nook = me ? nookAt(me.map, me.x, me.y) : null;
      const state = me
        ? {
            online: true,
            inConversation: !!me.inConversation,
            isAlone: !!me.isAlone,
            map: me.map,
            nook: nook ? nook.name : nook === null ? null : "(unknown)",
          }
        : { online: false };
      const key = JSON.stringify(state);
      const withList = me && state.inConversation ? companions(me, found.uid, nook) : [];
      const withKey = withList.join("|");

      // also write once at the first sample of each local day, so a reader can tell
      // the log was running all day and no meeting before the first change was missed
      const ts = stamp();
      const day = ts.slice(0, 10);
      if (key === lastKey && withKey === lastWith && day === lastDay) return;
      lastKey = key;
      lastWith = withKey;
      lastDay = day;
      const line = { ts, ...state };
      if (me) Object.assign(line, { x: me.x, y: me.y });
      if (withList.length) line.with = withList;
      fs.appendFileSync(file, JSON.stringify(line) + "\n");
    } catch (err) {
      log("[meeting] tick error:", err?.message || err);
    }
  }

  const timer = setInterval(tick, POLL_MS);
  setTimeout(tick, 5000);   // first sample once the player map has filled
  log(`[meeting] logging owner conversation state to ${file}`);
  return () => clearInterval(timer);
}

module.exports = { startMeetingLog };
