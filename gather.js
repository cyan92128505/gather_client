// A small Gather game client: only what this project uses, in place of
// @gathertown/gather-game-client.
//
// The wire protocol is protobuf over a WebSocket. proto/events.proto is copied
// unchanged from @gathertown/gather-game-common 35.0.1 (ISC license), the
// version the official client 43.0.1 speaks. The connection steps mirror that
// client's Engine:
//
//   1. GET https://api.gather.town/api/v2/spaces/<space>/game-server-assignment
//      returns the game server's WebSocket URL.
//   2. Open it with sub-protocol "gather-v2" and send an `init` action carrying
//      the space id and API key.
//   3. The server answers `ready`; then send `updateSubscriptions` listing the
//      events wanted. The server replays the current state (who is here, where,
//      map data) as ordinary events, then streams changes.
//   4. Answer every `serverHeartbeat` with `clientHeartbeat`, and send a
//      `clientBackupHeartbeat` every 10 seconds. With nothing received for 30
//      seconds, drop the socket and reconnect.
//
// The public surface matches the subset of the official Game class that
// main.js, presence.js and meeting.js call, so they switch over by changing
// the require line only.

const path = require("node:path");
const protobuf = require("protobufjs");

const API_BASE = process.env.GATHER_API_BASE || "https://api.gather.town";
const HEARTBEAT_MS = 10000;
const SILENCE_LIMIT_MS = 30000;
const CONNECT_TIMEOUT_MS = 45000;
const RECONNECT_MIN_MS = 1000;
const RECONNECT_MAX_MS = 30000;

// Close codes after which reconnecting cannot help (see GameWsCloseCode)
const FATAL_CLOSE = new Map([
  [4001, "space closed"],
  [4002, "space at capacity"],
  [4003, "protocol error"],
  [4005, "unauthorized"],
]);

// Always needed to keep the player list, positions and private areas current
const BASE_SUBSCRIPTIONS = [
  "info", "warn", "error",
  "spaceSetsIdMapping", "spaceIsClosed",
  "playerJoins", "playerExits", "playerMoves", "playerSetsName",
  "playerSetsInConversation", "playerSetsIsAlone",
  "playerEntersWhisperV2", "playerLeavesWhisper",
  "mapSetNooks",
];

let types;
function protocol() {
  if (!types) {
    const root = protobuf.loadSync(path.join(__dirname, "proto", "events.proto"));
    types = {
      action: root.lookupType("ClientServerAction"),
      batch: root.lookupType("ServerClientBatch"),
      event: root.lookupType("ServerClientEvent"),
    };
  }
  return types;
}

// Optional fields that are absent stay absent, so a playerMoves without x does
// not overwrite a known x with 0; plain proto3 fields get their defaults.
const TO_OBJECT = { longs: Number, defaults: true, arrays: true, objects: true };

class Game {
  constructor(spaceId, getAuth) {
    // The space id in a URL reads "<id>/<name>"; the game server expects "<id>\<name>"
    this.spaceId = spaceId.substring(0, 16) + "\\" + spaceId.substring(17);
    this.getAuth = getAuth;

    this.players = {};
    this.maps = {};
    this.encIdMapping = {};
    this.clientUid = null;
    this.connected = false;
    this.intendToBeConnected = false;
    this.engine = null;   // truthy while a socket exists; main.js reports it

    this.subscriptions = {};
    this.connectionHandlers = new Set();
    this.disconnectHandlers = new Set();
    this.initWaiters = [];
    this.synced = false;
    this.subscribeTxn = null;
    this.opening = false;

    this.ws = null;
    this.txnId = 0;
    this.lastHeard = 0;
    this.heartbeat = null;
    this.connectTimer = null;
    this.reconnectTimer = null;
    this.attempts = 0;
  }

  // The official client keeps full and partial map data apart; only private
  // areas (nooks) are subscribed here, so both views are the same object.
  get completeMaps() { return this.maps; }
  get partialMaps() { return this.maps; }

  connect() {
    this.intendToBeConnected = true;
    this.open();
  }

  // Resolves once the first subscription is confirmed, which the server does
  // after replaying the current state: by then players and maps are known.
  async waitForInit() {
    if (this.synced) return;
    await new Promise((resolve) => this.initWaiters.push(resolve));
  }

  async disconnect() {
    this.intendToBeConnected = false;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.close(1000, "Game client disconnecting normally");
  }

  getPlayer(uid) { return this.players[uid]; }
  getPlayerUidFromEncId(encId) { return this.encIdMapping[encId]; }

  subscribeToEvent(name, handler) {
    const isNew = !this.subscriptions[name];
    (this.subscriptions[name] ||= new Set()).add(handler);
    if (isNew && this.connected) this.sendSubscriptions();
    return () => this.subscriptions[name]?.delete(handler);
  }

  subscribeToConnection(handler) {
    this.connectionHandlers.add(handler);
    return () => this.connectionHandlers.delete(handler);
  }

  subscribeToDisconnection(handler) {
    this.disconnectHandlers.add(handler);
    return () => this.disconnectHandlers.delete(handler);
  }

  // A reconnected socket is not in the space until it enters again; like the
  // official client this does not re-enter by itself (presence.js does).
  enter(info = {}) {
    this.send({ enter: { info } });
  }

  exit() {
    this.send({ exit: {} });
  }

  setTextStatus(textStatus, targetId) {
    this.send({ setTextStatus: { textStatus, ...(targetId ? { targetId } : {}) } });
  }

  // --- connection -----------------------------------------------------------

  async open() {
    if (this.ws || this.opening || !this.intendToBeConnected) return;
    this.opening = true;
    try {
      await this.openSocket();
    } finally {
      this.opening = false;
    }
  }

  async openSocket() {
    this.engine = {};
    this.connectTimer = setTimeout(() => this.fail("no connection within 45s"), CONNECT_TIMEOUT_MS);
    let url;
    let auth;
    try {
      const res = await fetch(`${API_BASE}/api/v2/spaces/${encodeURIComponent(this.spaceId)}/game-server-assignment`);
      if (!res.ok) throw new Error(`game-server-assignment HTTP ${res.status}`);
      url = await res.json();
      auth = await this.getAuth();
    } catch (err) {
      this.fail(err?.message || String(err));
      return;
    }
    if (!this.intendToBeConnected) return;

    const ws = new WebSocket(`${url}?connectionId=${crypto.randomUUID()}`, "gather-v2");
    ws.binaryType = "arraybuffer";
    this.ws = ws;

    ws.onopen = () => {
      clearTimeout(this.connectTimer);
      this.lastHeard = Date.now();
      const authCase = "token" in auth ? { token: auth.token } : { apiKey: auth.apiKey };
      this.send({ init: { spaceId: this.spaceId, ...authCase } }, true);
      this.heartbeat = setInterval(() => this.beat(), HEARTBEAT_MS);
    };
    ws.onmessage = (msg) => {
      this.lastHeard = Date.now();
      let batch;
      try {
        batch = protocol().batch.decode(new Uint8Array(msg.data));
      } catch (err) {
        this.log(`decode failed: ${err?.message || err}`);
        return;
      }
      for (const wrapper of batch.events) {
        const name = wrapper.event;   // oneof: the name of the field that is set
        if (!name) continue;
        const payload = protocol().event.fields[name].resolvedType.toObject(wrapper[name], TO_OBJECT);
        try {
          this.handle(name, payload);
        } catch (err) {
          this.log(`handling ${name} failed: ${err?.message || err}`);
        }
      }
    };
    ws.onclose = (event) => this.closed(event.code, event.reason);
    ws.onerror = () => {};   // onclose follows and carries the code
  }

  beat() {
    if (Date.now() - this.lastHeard > SILENCE_LIMIT_MS) {
      this.fail("no message from the game server for 30s");
      return;
    }
    this.send({ clientBackupHeartbeat: {}, txnId: ++this.txnId });
  }

  send(action, beforeReady = false) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    if (!this.connected && !beforeReady) return;
    const { action: type } = protocol();
    this.ws.send(type.encode(type.fromObject(action)).finish());
  }

  sendSubscriptions() {
    const subscriptions = {};
    for (const name of [...BASE_SUBSCRIPTIONS, ...Object.keys(this.subscriptions)]) {
      subscriptions[name] = true;
    }
    this.subscribeTxn = ++this.txnId;
    this.send({ updateSubscriptions: { subscriptions, mapUpdateIds: {} }, txnId: this.subscribeTxn });
  }

  fail(reason) {
    this.log(`connection lost: ${reason}`);
    this.close();
    this.closed(0, reason);
  }

  close(code, reason) {
    clearTimeout(this.connectTimer);
    clearInterval(this.heartbeat);
    this.heartbeat = null;
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
      try { ws.close(code, reason); } catch { /* already closed */ }
    }
    if (this.connected) {
      this.connected = false;
      for (const h of this.connectionHandlers) h(false);
      for (const h of this.disconnectHandlers) h(code, reason);
    }
    this.engine = null;
  }

  closed(code, reason) {
    if (this.ws) this.close();
    if (!this.intendToBeConnected || this.reconnectTimer) return;
    if (FATAL_CLOSE.has(code)) {
      this.log(`closed for good (${code} ${FATAL_CLOSE.get(code)}): ${reason}`);
      this.intendToBeConnected = false;
      return;
    }
    const delay = Math.min(RECONNECT_MIN_MS * 2 ** this.attempts, RECONNECT_MAX_MS) * (0.75 + Math.random() / 2);
    this.attempts += 1;
    this.log(`reconnecting in ${Math.round(delay / 1000)}s (code ${code})`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.open();
    }, delay);
  }

  log(message) {
    console.log(`[gather] ${message}`);
  }

  // --- events ---------------------------------------------------------------

  handle(name, payload) {
    const context = { spaceId: this.spaceId };

    switch (name) {
      case "serverHeartbeat":
        this.send({ clientHeartbeat: {} });
        return;
      case "ready":
        this.clientUid = payload.id;
        this.connected = true;
        this.attempts = 0;
        this.sendSubscriptions();
        for (const h of this.connectionHandlers) h(true);
        break;
      case "transactionStatus":
        if (payload.txnId === this.subscribeTxn) {
          if (!payload.succeeded) this.log(`subscription failed: ${payload.reason || ""}`);
          this.synced = true;
          for (const resolve of this.initWaiters.splice(0)) resolve();
        }
        break;
      case "info":
      case "warn":
        this.log(`[${name} from server] ${payload.message}`);
        break;
      case "error":
        this.log(`[error from server] ${payload.code}: ${payload.message}`);
        break;
      case "spaceSetsIdMapping":
        this.encIdMapping[payload.encId] = payload.uid;
        break;
      case "playerJoins": {
        const uid = this.encIdMapping[payload.encId];
        if (uid && !this.players[uid]) this.players[uid] = { id: uid };
        break;
      }
      case "playerExits": {
        const uid = this.encIdMapping[payload.encId];
        context.player = this.players[uid];
        context.playerId = uid;
        delete this.players[uid];
        break;
      }
      case "playerLeavesWhisper": {
        const player = this.players[this.encIdMapping[payload.encId]];
        if (player) player.whisperId = "";
        break;
      }
      case "playerChats":
        context.player = this.players[payload.senderId];
        break;
      case "mapSetNooks": {
        const map = (this.maps[payload.mapId] ||= { id: payload.mapId });
        const nooks = payload.overwrite ? {} : { ...(map.nooks || {}) };
        for (const [id, diff] of Object.entries(payload.nooks || {})) {
          nooks[id] = { ...(nooks[id] || {}), ...diff };
        }
        map.nooks = nooks;
        break;
      }
      default:
        // Any other player event carries the player's encId and fields that
        // update that player (playerMoves carries mapId, which the player
        // record calls map), as the official client applies them.
        if (name.startsWith("player") && payload.encId != null) this.applyPlayerFields(payload);
    }

    if (payload.encId) {
      const uid = this.encIdMapping[payload.encId];
      context.player ||= this.players[uid];
      context.playerId ||= uid;
    }
    if (payload.encIdTarget) {
      const uid = this.encIdMapping[payload.encIdTarget];
      context.target = this.players[uid];
      context.targetId = uid;
    }

    const handlers = this.subscriptions[name];
    if (!handlers?.size) return;
    const data = { $case: name, [name]: payload };
    for (const h of handlers) {
      try {
        h(data, context);
      } catch (err) {
        this.log(`subscriber of ${name} threw: ${err?.message || err}`);
      }
    }
  }

  applyPlayerFields(payload) {
    const targets = [this.encIdMapping[payload.encId]];
    if (payload.encIdTarget) targets.push(this.encIdMapping[payload.encIdTarget]);
    for (const uid of targets) {
      const player = uid && this.players[uid];
      if (!player) continue;
      for (const [key, value] of Object.entries(payload)) {
        if (key === "encId" || key === "encIdTarget" || value === undefined) continue;
        player[key === "mapId" ? "map" : key] = value;
      }
    }
  }
}

module.exports = { Game };
