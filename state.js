// Desired-presence state, persisted so a container restart resumes what you set
// rather than silently reverting to off.

const fs = require("node:fs");
const path = require("node:path");
const { DEFAULT_SCHEDULE } = require("./schedule");

const STATE_FILE = process.env.STATE_FILE || "/app/data/state.json";

const DEFAULT_STATE = {
  manual: null,       // { desired: boolean, until: ISO string | null }
  schedule: DEFAULT_SCHEDULE,
};

function load() {
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    return { ...DEFAULT_STATE, ...raw, schedule: { ...DEFAULT_SCHEDULE, ...(raw.schedule || {}) } };
  } catch {
    return { ...DEFAULT_STATE };
  }
}

function save(state) {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  const tmp = `${STATE_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, STATE_FILE);       // atomic, so a crash mid-write cannot truncate it
}

module.exports = { load, save, STATE_FILE };
