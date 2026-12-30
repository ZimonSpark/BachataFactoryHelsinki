export function normalizeKey(raw) {
  return raw.trim().toLowerCase().replace(/\s+/g, "");
}

export function generateToken(length = 10) {
  const chars = "abcdefghijkmnpqrstuvwxyz23456789"; // no 0/o/1/l ambiguity
  const values = new Uint32Array(length);
  crypto.getRandomValues(values);
  let out = "";
  for (let i = 0; i < length; i++) out += chars[values[i] % chars.length];
  return out;
}

export function escapeHtml(str) {
  const div = document.createElement("div");
  div.textContent = str ?? "";
  return div.innerHTML;
}

export function formatDate(value) {
  const date = value?.toDate ? value.toDate() : new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });
}

export function getQueryParam(name) {
  return new URLSearchParams(window.location.search).get(name);
}

export const NOMINATION_WINDOW_HOURS = 48;

function toMillis(value) {
  if (!value) return null;
  const date = value?.toDate ? value.toDate() : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.getTime();
}

// Every invite's nomination window starts the moment the dancer was approved (that's
// when invite.html becomes reachable for them), not when the record was created.
export function nominationDeadlineMs(approvedAt) {
  const start = toMillis(approvedAt);
  return start === null ? null : start + NOMINATION_WINDOW_HOURS * 3600 * 1000;
}

// Returns a compact "Xh XXm XXs" string (or "Xd XXh XXm XXs" past 24h), or null once
// the deadline has passed.
export function formatCountdown(deadlineMs) {
  if (deadlineMs === null) return null;
  const remainingMs = deadlineMs - Date.now();
  if (remainingMs <= 0) return null;
  const totalSec = Math.floor(remainingMs / 1000);
  const d = Math.floor(totalSec / 86400);
  const h = Math.floor((totalSec % 86400) / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const hStr = String(h).padStart(2, "0");
  const mStr = String(m).padStart(2, "0");
  const sStr = String(s).padStart(2, "0");
  return d > 0 ? `${d}d ${hStr}h ${mStr}m ${sStr}s` : `${h}h ${mStr}m ${sStr}s`;
}

// Fixed final deadline for the whole nomination period (not per-dancer), pinned to
// Helsinki time (+03:00, EEST) regardless of the viewer's own timezone.
export const NOMINATION_PERIOD_DEADLINE_MS = new Date("2026-08-23T00:00:00+03:00").getTime();

// The team calendar only ever covers this fixed run of Fridays.
export const CALENDAR_START = "2026-09-18";
export const CALENDAR_END = "2026-11-27";

// Every Friday from start to end (both inclusive, both must already be Fridays), as
// "YYYY-MM-DD" strings. Noon UTC avoids DST-related date-shift edge cases.
export function listFridays(startStr = CALENDAR_START, endStr = CALENDAR_END) {
  const fridays = [];
  const cur = new Date(`${startStr}T12:00:00Z`);
  const end = new Date(`${endStr}T12:00:00Z`);
  while (cur <= end) {
    fridays.push(cur.toISOString().slice(0, 10));
    cur.setUTCDate(cur.getUTCDate() + 7);
  }
  return fridays;
}

// Team calendar seasons. Every Friday of a season is listed; a Friday with `offReason`
// has no Bachata Factory Helsinki session (shown greyed out, no attendance/absences).
export const SEASON_SPRING_2027 = {
  id: "spring2027",
  label: "Spring 2027",
  fridays: [
    { date: "2027-02-19", number: 1 },
    { date: "2027-02-26", offReason: "Stockholm Bachata" },
    { date: "2027-03-05", number: 2 },
    { date: "2027-03-12", number: 3 },
    { date: "2027-03-19", number: 4 },
    { date: "2027-03-26", offReason: "Good Friday, Easter" },
    { date: "2027-04-02", offReason: "Competitor party" },
    { date: "2027-04-09", number: 5 },
    { date: "2027-04-16", number: 6 },
    { date: "2027-04-23", number: 7 },
    { date: "2027-04-30", offReason: "No Bachata Club" },
    { date: "2027-05-07", offReason: "No Bachata Club" },
    { date: "2027-05-14", number: 8 },
    { date: "2027-05-21", number: 9 },
    { date: "2027-05-28", number: 10 },
  ],
};

export const SEASON_AUTUMN_2026 = {
  id: "autumn2026",
  label: "Autumn 2026",
  fridays: listFridays().map((date) => ({ date })),
  // Finished season: calendar.html shows the frozen snapshot in seasonArchives/autumn2026
  // (read-only), not live data. When a season ends, write its snapshot and set this flag.
  archived: true,
};

export const SEASONS = [SEASON_SPRING_2027, SEASON_AUTUMN_2026];

// Team absences (team.html). Mirrored in firestore.rules (date list, max count, deadline):
// change both together. Deadline = Fri 22 Jan 2027 23:59 Helsinki time (EET, +02:00).
export const MAX_TEAM_ABSENCES = 3;
export const ABSENCE_DEADLINE_MS = new Date("2027-01-23T00:00:00+02:00").getTime();
// Team members' contribution per confirmed practice (team.html price + total).
export const PRICE_PER_PRACTICE_EUR = 20;
// A dancer's own price when Simon set one (dancers/{token}.pricePerPractice), else the standard.
export function pricePerPracticeFor(dancer) {
  const p = dancer?.pricePerPractice;
  return typeof p === "number" && Number.isFinite(p) && p >= 0 ? p : PRICE_PER_PRACTICE_EUR;
}
export const ABSENCE_DATES = SEASON_SPRING_2027.fridays.filter((f) => !f.offReason).map((f) => f.date);
// Only the answers for this season's current session Fridays. Answers saved before the
// calendar changed (30 Dec 2026) can still hold dates that were dropped; those stay in the
// database but must not count towards confirmations, absences or the price.
export function seasonAnswers({ absences, confirmed }) {
  return {
    absences: Object.fromEntries(Object.entries(absences).filter(([d]) => ABSENCE_DATES.includes(d))),
    confirmed: confirmed.filter((d) => ABSENCE_DATES.includes(d)),
  };
}

// "Fri 15.01"
export function formatFridayShort(dateStr) {
  const [, mm, dd] = dateStr.split("-");
  return `Fri ${dd}.${mm}`;
}

// "Friday, 18 September 2026"
export function formatFridayLabel(dateStr) {
  return new Date(`${dateStr}T12:00:00Z`).toLocaleDateString("en-GB", {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  });
}

// "September 2026" — used to group Fridays into monthly sections.
export function formatMonthLabel(dateStr) {
  return new Date(`${dateStr}T12:00:00Z`).toLocaleDateString("en-GB", { month: "long", year: "numeric" });
}
