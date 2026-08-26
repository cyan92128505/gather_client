// Work-hours window: presence is expected to be on inside it, off outside.
// All reasoning happens in the owner's timezone, not the container's.

const TZ = process.env.TZ_NAME || "Asia/Taipei";

const partsFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: TZ,
  hour12: false,
  weekday: "short",
  hour: "2-digit",
  minute: "2-digit",
});

const WEEKDAYS = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function zonedParts(date) {
  const parts = Object.fromEntries(
    partsFormatter.formatToParts(date).map((p) => [p.type, p.value]),
  );
  return {
    weekday: WEEKDAYS[parts.weekday] ?? 0,
    minutes: Number(parts.hour) * 60 + Number(parts.minute),
  };
}

function parseHhMm(text) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(text.trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return null;
  return hours * 60 + minutes;
}

const formatHhMm = (mins) =>
  `${String(Math.floor(mins / 60)).padStart(2, "0")}:${String(mins % 60).padStart(2, "0")}`;

// "09:30-18:30" or "09:30-18:30 mon-fri" / "09:30-18:30 mon,wed,fri"
function parseSchedule(text) {
  const [range, dayPart] = text.trim().split(/\s+/);
  const [startText, endText] = (range || "").split("-");
  if (!startText || !endText) return null;

  const start = parseHhMm(startText);
  const end = parseHhMm(endText);
  if (start === null || end === null || start === end) return null;

  let days = [1, 2, 3, 4, 5];
  if (dayPart) {
    const parsed = parseDays(dayPart);
    if (!parsed) return null;
    days = parsed;
  }
  return { enabled: true, start, end, days };
}

function parseDays(text) {
  const lookup = (name) => {
    const key = DAY_NAMES.find((d) => d.toLowerCase() === name.trim().toLowerCase());
    return key ? WEEKDAYS[key] : null;
  };

  if (text.includes("-")) {
    const [fromText, toText] = text.split("-");
    const from = lookup(fromText);
    const to = lookup(toText);
    if (from === null || to === null) return null;
    const days = [];
    for (let day = from; ; day = (day + 1) % 7) {
      days.push(day);
      if (day === to) break;
      if (days.length > 7) return null;
    }
    return days;
  }

  const days = text.split(",").map(lookup);
  return days.every((day) => day !== null) ? days : null;
}

function describeSchedule(schedule) {
  if (!schedule?.enabled) return "排程關閉";
  const days = schedule.days.map((day) => DAY_NAMES[day]).join(",");
  return `${formatHhMm(schedule.start)}-${formatHhMm(schedule.end)} ${days} (${TZ})`;
}

function isWithin(schedule, date = new Date()) {
  if (!schedule?.enabled) return false;
  const { weekday, minutes } = zonedParts(date);
  if (!schedule.days.includes(weekday)) return false;
  // A window whose end is "before" its start wraps past midnight (e.g. 22:00-02:00).
  return schedule.start < schedule.end
    ? minutes >= schedule.start && minutes < schedule.end
    : minutes >= schedule.start || minutes < schedule.end;
}

// Next moment the window flips. Scanned minute by minute over the coming week:
// building a zoned Date from local wall-clock time by hand is far more error
// prone than 10k cheap comparisons on a call that runs a few times a day.
function nextBoundary(schedule, from = new Date()) {
  if (!schedule?.enabled) return null;
  const current = isWithin(schedule, from);
  const cursor = new Date(from.getTime());
  cursor.setSeconds(0, 0);
  for (let step = 0; step < 8 * 24 * 60; step += 1) {
    cursor.setMinutes(cursor.getMinutes() + 1);
    if (isWithin(schedule, cursor) !== current) return new Date(cursor.getTime());
  }
  return null;
}

const DEFAULT_SCHEDULE = { enabled: true, start: 9 * 60 + 30, end: 18 * 60 + 30, days: [1, 2, 3, 4, 5] };

module.exports = { TZ, DEFAULT_SCHEDULE, parseSchedule, describeSchedule, isWithin, nextBoundary, formatHhMm };
