// Holds your account present in the space over a headless socket.
//
// Verified behaviour this relies on (see README): entering with the API key puts
// your own account in the space, a browser session and this socket coexist
// without kicking each other, and closing the browser leaves this socket holding
// the player on its own.

const { Game } = require("@gathertown/gather-game-client");

class Presence {
  constructor({ apiKey, spaceId, ownerName, mapOverride, log }) {
    this.apiKey = apiKey;
    this.spaceId = spaceId;
    this.ownerName = ownerName.trim().toLowerCase();
    this.mapOverride = mapOverride;
    this.log = log;

    this.game = null;
    this.on = false;
    this.since = null;
    this.uid = null;
    this.mapId = null;
    this.connected = false;
  }

  get status() {
    return {
      on: this.on,
      since: this.since,
      uid: this.uid,
      mapId: this.mapId,
      connected: this.connected,
    };
  }

  nameOf(uid) {
    return this.game?.getPlayer(uid)?.name?.trim() || "";
  }

  // Entering the first map alphabetically would drop the avatar in an empty
  // room, so prefer where you already are, else where everyone else is.
  pickMap() {
    if (this.mapOverride) return this.mapOverride;

    const players = Object.values(this.game?.players || {});
    const owner = players.find((p) => (p?.name || "").trim().toLowerCase() === this.ownerName);
    if (owner?.map) return owner.map;

    const counts = {};
    for (const player of players) {
      if (player?.map) counts[player.map] = (counts[player.map] || 0) + 1;
    }
    const busiest = Object.entries(counts).sort((a, b) => b[1] - a[1])[0]?.[0];
    if (busiest) return busiest;

    const maps = { ...(this.game?.completeMaps || {}), ...(this.game?.partialMaps || {}) };
    return Object.keys(maps)[0];
  }

  async start() {
    if (this.on) return { ok: true, already: true, ...this.status };

    const game = new Game(this.spaceId, () => Promise.resolve({ apiKey: this.apiKey }));
    this.game = game;

    game.subscribeToConnection((connected) => {
      this.connected = connected;
      // The SDK reconnects on its own, but a reconnected socket is not in the
      // space until it enters again, so re-enter or the presence quietly dies.
      if (connected && this.on && this.mapId) {
        this.log("[presence] reconnected, re-entering", this.mapId);
        game.enter({ map: this.mapId });
      }
    });

    game.connect();
    await game.waitForInit();

    this.mapId = this.pickMap();
    if (!this.mapId) {
      await this.stop();
      return { ok: false, error: "no map available to enter" };
    }

    game.enter({ map: this.mapId });   // no name: the server treats the account name as authoritative
    this.on = true;
    this.since = new Date().toISOString();

    // The SDK never reports our own uid; the player carrying the owner's name is
    // us. It takes a few seconds to show up, and nothing depends on it, so
    // resolve it in the background rather than making callers wait.
    setTimeout(() => {
      if (this.game !== game) return;                  // stopped in the meantime
      this.uid = Object.keys(game.players || {}).find(
        (uid) => this.nameOf(uid).toLowerCase() === this.ownerName,
      );
      this.log(`[presence] uid=${this.uid || "(not resolved)"}`);
    }, 4000);

    this.log(`[presence] on | map=${this.mapId}`);
    return { ok: true, ...this.status };
  }

  async stop() {
    if (!this.game) {
      this.on = false;
      return { ok: true, already: true };
    }
    const game = this.game;
    this.game = null;
    this.on = false;
    this.since = null;
    this.connected = false;

    try {
      game.exit();
    } catch {
      // exiting is best effort; disconnecting is what actually releases the socket
    }
    try {
      game.intendToBeConnected = false;   // stop the SDK from reconnecting behind our back
      await game.disconnect();
    } catch (err) {
      this.log("[presence] disconnect error:", err?.message || err);
    }
    this.log("[presence] off");
    return { ok: true };
  }
}

module.exports = { Presence };
