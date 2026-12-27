// time.js
// When an alert should fire. Pure functions, no network, so they're easy to test.
// They mirror the app's own rules (Garita/App/Alerts.swift, Shared/Model/LiveWait.swift).

/** An older reading is late and sets nothing off (same as WaitStatus.agingAfter in the app). Before dawn an old reading is a
 *  low reading: at 4:35 AM the 3:00 AM number says 10 minutes while the line is already 45. */
const FRESH_FOR_MS = 90 * 60 * 1000;

/** Interview slots starting within the hour are gone before anyone could book them and get there. */
const REACHABLE_AFTER_MS = 3600 * 1000;

/** CBP posts the coming hour's reading up to about an hour early (same as LaneReading.earlyStampAllowance in the app). */
const EARLY_STAMP_MS = 75 * 60 * 1000;

/** Offset (ms) of a time zone from UTC at a given instant. */
function tzOffset(date, timeZone) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).formatToParts(date).map((p) => [p.type, p.value]),
  );
  const asUTC = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return asUTC - Math.floor(date.getTime() / 1000) * 1000;
}

/** A wall-clock time on a given local date in `timeZone`, as a Date. */
function zonedDate(year, month, day, hour, minute, timeZone) {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  let result = guess - tzOffset(new Date(guess), timeZone);
  // Second pass settles times near a daylight-saving change.
  result = guess - tzOffset(new Date(result), timeZone);
  return new Date(result);
}

/** The local calendar date of an instant in `timeZone`. */
function localDay(date, timeZone) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
      .formatToParts(date).map((p) => [p.type, p.value]),
  );
  return { year: +parts.year, month: +parts.month, day: +parts.day };
}

/** The clock time in CBP's stamp: "At 9:00 pm PDT", "At Noon PDT", "At Midnight PDT". */
function clockIn(updateText) {
  const text = (updateText || '').toLowerCase();
  if (text.includes('noon')) return { hour: 12, minute: 0 };
  if (text.includes('midnight')) return { hour: 0, minute: 0 };
  const match = text.match(/(\d{1,2}):(\d{2})\s*(am|pm)/);
  return match && { hour: (+match[1] % 12) + (match[3] === 'pm' ? 12 : 0), minute: +match[2] };
}

/**
 * A reading's two dates, or null without a clock time: `stamp`, CBP's own time, which the notification prints, and `age`,
 * what says how old the reading is. The stamp has no date, so it is the last time its clock time came around before the
 * reading was first seen (`firstSeen` in ms, see sources.mjs; without it, now): a port that stops updating gets older
 * instead of looking new again a day later. A stamp a little ahead of that (up to EARLY_STAMP_MS) is the coming hour's
 * reading posted early: stamped 5:00 and first seen at 4:36, it is 5:00's reading and as old as 4:36.
 * (LaneReading.dates in the app.)
 */
function readingDates(updateText, timeZone, now = new Date(), firstSeen = null) {
  const clock = clockIn(updateText);
  if (!clock) return null;
  const anchor = new Date(firstSeen == null ? now.getTime() : Math.min(firstSeen, now.getTime()));
  const { year, month, day } = localDay(anchor, timeZone);
  const dayPlus = (days) => zonedDate(year, month, day + days, clock.hour, clock.minute, timeZone);
  const postedEarly = (stamp) => stamp > anchor && stamp.getTime() - anchor.getTime() <= EARLY_STAMP_MS;
  const today = dayPlus(0);
  if (postedEarly(today)) return { age: anchor, stamp: today };
  if (today > anchor) return { age: dayPlus(-1), stamp: dayPlus(-1) };
  // "At Midnight" first seen at 11:31 pm is the same early post, across the day line.
  if (postedEarly(dayPlus(1))) return { age: anchor, stamp: dayPlus(1) };
  return { age: today, stamp: today };
}

/** An hour in CBP's opening hours: "6 am", "10 pm", "Noon", "Midnight". */
function openingHour(text) {
  if (text.includes('midnight')) return 0;
  if (text.includes('noon')) return 12;
  const hour = parseInt(text, 10);
  return Number.isNaN(hour) ? null : (hour % 12) + (text.includes('pm') ? 12 : 0);
}

/** Whether a crossing with these hours ("24 hrs/day", "6 am-10 pm") is open now (Crossing.isOpen in the app). */
function isOpen(hours, timeZone, now = new Date()) {
  const ends = String(hours ?? '').toLowerCase().split('-').map((text) => openingHour(text.trim()));
  if (/24/.test(hours) || ends.length !== 2 || ends.includes(null)) return true;
  const [open, close] = [ends[0], ends[1] || 24];
  if (open >= close) return true;
  const hour = +new Intl.DateTimeFormat('en-US', { timeZone, hour: '2-digit', hourCycle: 'h23' }).format(now);
  return hour >= open && hour < close;
}

const LANE_KEYS = { general: 'standard_lanes', ready: 'ready_lanes', sentri: 'NEXUS_SENTRI_lanes' };
const MODE_KEYS = { vehicle: 'passenger_vehicle_lanes', pedestrian: 'pedestrian_lanes' };

/** One lane's reading from CBP's feed (an element of https://bwt.cbp.gov/api/bwtnew). */
function laneReading(port, mode, lane) {
  return port?.[MODE_KEYS[mode]]?.[LANE_KEYS[lane]] ?? null;
}

/**
 * The reading that sets off a wait alert, as { minutes, stamp }, or null while the line is too long or closed, or the
 * reading is late. `alert` = { port, mode, lane, below, hours, timeZone, expires (ms), fired (bool) }.
 * (WaitAlert.trigger in the app.)
 */
function trigger(alert, portsByNumber, now = new Date()) {
  if (alert.fired || alert.expires <= now.getTime()) return null;
  if (!isOpen(alert.hours, alert.timeZone, now)) return null;
  const reading = laneReading(portsByNumber[alert.port], alert.mode, alert.lane);
  if (!reading) return null;
  const status = String(reading.operational_status || '');
  if (/closed/i.test(status) || /pending/i.test(status) || status.toUpperCase() === 'N/A') return null;
  const minutes = parseInt(String(reading.delay_minutes ?? '').trim(), 10);
  if (!Number.isFinite(minutes) || minutes < 0 || minutes > 600) return null;
  const dates = readingDates(reading.update_time, alert.timeZone, now, reading.firstSeen);
  if (!dates || now.getTime() - dates.age.getTime() >= FRESH_FOR_MS) return null;
  return minutes <= alert.below ? { minutes, stamp: dates.stamp } : null;
}

/** The scheduler's local wall-clock stamp ("2026-10-07T14:30") in the center's time zone. */
function parseSlot(stamp, timeZone) {
  const match = String(stamp || '').match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
  if (!match) return null;
  return zonedDate(+match[1], +match[2], +match[3], +match[4], +match[5], timeZone);
}

/** The first slot someone could still get to, from the scheduler's list (soonest first). */
function firstReachable(slots, timeZone, now = new Date()) {
  for (const slot of slots || []) {
    if (slot.active === false) continue;
    const date = parseSlot(slot.startTimestamp, timeZone);
    if (date && date.getTime() > now.getTime() + REACHABLE_AFTER_MS) return date;
  }
  return null;
}

/**
 * An opening before your date that we haven't told you about, including a new one after the
 * last one we announced was taken. Mirrors InterviewAlert.isNews in the app.
 */
function isInterviewNews(alert, slot, now = new Date()) {
  if (!slot) return false;
  const t = slot.getTime();
  if (t < now.getTime() || t >= alert.before) return false;
  return alert.lastAnnounced == null || t !== alert.lastAnnounced;
}

// waits.js
// Garita's own rules for a wait, for the web page: how old a reading is, what to show when CBP is late, and the hours ahead.
// Pure functions, no page and no network, so `node --test AppStore/website-src/test` can check them against the app's rules
// (Shared/Model/LiveWait.swift, Shared/Model/WaitFigure.swift, Shared/Services/Forecaster.swift).
// time.js is AlertServer/src/rules.mjs, copied by build.mjs: one set of rules for reading CBP's clock.


const MINUTE = 60_000, HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Under 90 minutes a reading is live; from there it is late; from 3 hours its number is not shown (WaitStatus). */
const LATE_AFTER = 90 * MINUTE, STALE_AFTER = 3 * HOUR;
/** How long an earlier look at the feed can vouch for a reading (LiveSnapshot.carryLimit). */
const CARRY_LIMIT = 12 * HOUR;

/** The lines CBP posts, in the order of the averages file. */
const LINES = ['vehicle.general', 'vehicle.ready', 'vehicle.sentri', 'pedestrian.general', 'pedestrian.ready'];
const FEED = {
  'vehicle.general': ['passenger_vehicle_lanes', 'standard_lanes'],
  'vehicle.ready': ['passenger_vehicle_lanes', 'ready_lanes'],
  'vehicle.sentri': ['passenger_vehicle_lanes', 'NEXUS_SENTRI_lanes'],
  'pedestrian.general': ['pedestrian_lanes', 'standard_lanes'],
  'pedestrian.ready': ['pedestrian_lanes', 'ready_lanes'],
};

const number = (text) => {
  const value = parseInt(String(text ?? '').trim(), 10);
  return Number.isFinite(value) && value >= 0 && value <= 600 ? value : null;
};

/** The clock on the wall at the crossing. `weekday` is CBP's: Monday 0 to Sunday 6. */
function wallClock(time, zone) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric',
  }).formatToParts(time).map((part) => [part.type, part.value]));
  const [year, month, day, hour, minute] = [+p.year, +p.month, +p.day, +p.hour, +p.minute];
  return { year, month, day, hour, minute, weekday: (new Date(Date.UTC(year, month - 1, day)).getUTCDay() + 6) % 7 };
}

// MARK: CBP's feed

/** When CBP wrote this copy of a port ("12/22/2026", "15:04:29" on the port's own clock). Null for a time ahead of ours. */
function writtenAt(port, zone, now) {
  const match = `${port?.date ?? ''} ${port?.time ?? ''}`.match(/^(\d+)\/(\d+)\/(\d{4}) (\d+):(\d+):(\d+)$/);
  if (!match) return null;
  const [month, day, year, hour, minute, second] = match.slice(1).map(Number);
  const written = zonedDate(year, month, day, hour, minute, zone).getTime() + second * 1000;
  return written <= now + 2 * MINUTE ? written : null;
}

/** One port of the feed, as little of it as the page needs to remember. */
function snapshot(port, zone, now) {
  const lines = {};
  for (const [key, [group, lane]] of Object.entries(FEED)) {
    const raw = port?.[group]?.[lane];
    if (!raw) continue;
    lines[key] = { minutes: number(raw.delay_minutes), booths: number(raw.lanes_open), status: String(raw.operational_status ?? ''),
      stamp: String(raw.update_time ?? '') };
  }
  return { written: writtenAt(port, zone, now), fetched: now, lines };
}

const pending = (line) => /pending/i.test(line.status);
const shut = (line) => /closed/i.test(line.status);
const same = (a, b) => a.minutes === b.minutes && a.booths === b.booths && a.status === b.status && a.stamp === b.stamp;

/**
 * A fresh look at a port with the page's memory of it (LiveSnapshot.carryingForward). CBP answers from several servers, each
 * with its own copy: an older copy never replaces a newer one. A reading keeps the moment it was first seen, so a feed that
 * stops gets older instead of looking new on every visit, and "Update Pending" keeps the number it had. "Lanes Closed" comes
 * without a time and CBP repeats it in every copy until it ends, so it also keeps when CBP last wrote it (LaneReading.stillSaid).
 */
function remember(fresh, kept, now) {
  if (!kept || now - kept.fetched > CARRY_LIMIT || now < kept.fetched - MINUTE) kept = null;
  if (kept?.written && fresh.written && fresh.written < kept.written) return { ...kept, fetched: now };
  const lines = {};
  for (const [key, line] of Object.entries(fresh.lines)) {
    const old = kept?.lines[key];
    if (old && same(old, line)) lines[key] = { ...line, seen: old.seen };
    else if (old && pending(line) && line.minutes == null && old.minutes != null && !pending(old) && !shut(old) && now - old.seen < CARRY_LIMIT) lines[key] = old;
    // Seen for the first time, though this copy of it may already be old: CBP wrote it then.
    else lines[key] = { ...line, seen: Math.min(now, fresh.written ?? now) };
    if (shut(line) && fresh.written) lines[key] = { ...lines[key], said: Math.min(now, fresh.written) };
  }
  return { ...fresh, lines };
}

/** A line's reading with its two dates: `stamp`, the time CBP prints, and `age`, how long ago that was known. Without a time
 *  ("Lanes Closed" has none) its age counts from CBP's last copy that says so, and `since` is when it was first seen. */
function reading(line, zone, now) {
  if (!line) return null;
  const dates = readingDates(line.stamp, zone, new Date(now), line.seen);
  if (shut(line)) {
    const since = dates ? dates.age.getTime() : line.seen ?? line.said ?? now;
    return { minutes: null, booths: line.booths, shut: true, offered: true, stamp: null, age: now - Math.max(since, line.said ?? since), since };
  }
  return { minutes: line.minutes, booths: line.booths, shut: shut(line), offered: line.status.toUpperCase() !== 'N/A',
    stamp: dates ? dates.stamp.getTime() : null, age: now - (dates ? dates.age.getTime() : line.seen ?? now) };
}

/** CBP's number, while it is under 3 hours old. */
const hasNumber = (read) => read != null && !read.shut && read.minutes != null && read.stamp != null && read.age < STALE_AFTER;

// MARK: Hours

/** `hours` as in layouts.json: [{ days: 'daily' | ['mon', …], open: '04:00', close: '22:00' }]. Null = no closing known. */
function openByHours(hours, clock) {
  if (!hours) return null;
  const name = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'][clock.weekday], at = clock.hour * 60 + clock.minute;
  const minutes = (text) => +text.slice(0, 2) * 60 + +text.slice(3);
  return hours.some((h) => (h.days === 'daily' || h.days.includes(name)) && at >= minutes(h.open) && at < minutes(h.close));
}

/** When a line closed by its hours opens next, up to a week ahead. Null when they are not known, or when they say it is open now
 *  and only CBP says it is not: nobody knows when that ends. */
function reopens(hours, zone, now) {
  if (!hours || openByHours(hours, wallClock(now, zone))) return null;
  for (let time = (Math.floor(now / (15 * MINUTE)) + 1) * 15 * MINUTE; time < now + 8 * DAY; time += 15 * MINUTE) {
    if (openByHours(hours, wallClock(time, zone))) return time;
  }
  return null;
}

/**
 * Whether a line is open at `time`: true, false, or null when nobody can say (LaneAssessor.hoursState). CBP's "Lanes Closed"
 * counts for 3 hours after it last said so and its open booths for 90 minutes, but not against the hours when they changed since CBP looked: a
 * 3:50 AM "Lanes Closed" says nothing about 4:10 AM, and a number posted for 10:00 PM says nothing about 10:10 PM.
 */
function isLineOpen({ hours, read, zone, time, now }) {
  const byHours = openByHours(hours, wallClock(time, zone));
  if (read) {
    // A closure from the night, still repeated after the opening, is the night's until CBP has said it for 90 minutes.
    const seen = now - read.age, then = openByHours(hours, wallClock(read.shut ? Math.max(read.since ?? seen, seen - LATE_AFTER) : seen, zone));
    if (read.shut && time - seen <= STALE_AFTER && !(byHours === true && then === false)) return false;
    if (!read.shut && read.booths > 0 && time - seen <= LATE_AFTER && !(byHours === false && then === true)) return true;
  }
  return byHours;
}

// MARK: What is usual

const HOLIDAYS = {
  newYears: (y) => [1, 1], mlk: (y) => nth(3, 1, y), presidents: (y) => nth(3, 2, y), memorial: (y) => lastMonday(5, y),
  independence: () => [7, 4], labor: (y) => nth(1, 9, y), columbus: (y) => nth(2, 10, y), veterans: () => [11, 11],
  thanksgiving: (y) => nth(4, 11, y, 4), christmas: () => [12, 25],
};
function nth(count, month, year, weekday = 1) {
  const first = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  return [month, 1 + ((weekday - first + 7) % 7) + (count - 1) * 7];
}
function lastMonday(month, year) {
  const last = new Date(Date.UTC(year, month, 0));
  return [month, last.getUTCDate() - ((last.getUTCDay() + 6) % 7)];
}
const utcDay = (year, [month, day]) => Date.UTC(year, month - 1, day) / DAY;

/** A lone reading far from both its neighbors is a slip of CBP's record (CBPClient.smoothedDay). */
function smoothedDay(values) {
  return values.map((value, hour) => {
    const before = values[hour - 1], after = values[hour + 1];
    if (hour === 0 || hour === values.length - 1 || value == null || before == null || after == null) return value;
    const up = value >= 120 && value > 2.5 * Math.max(before, after);
    const down = Math.min(before, after) >= 60 && value < 0.4 * Math.min(before, after);
    return up || down ? Math.trunc((before + after) / 2) : value;
  });
}

/** CBP's averages and its last holidays (Shared/Resources/cbp-history.json). */
class Averages {
  constructor(file) { this.file = file; }

  /** CBP's average for that month, weekday and hour, or null. `port` is the app's id ("09250401"). */
  typical(port, line, { month, weekday, hour }) {
    const value = this.file.months[port]?.[month - 1]?.[(weekday * 24 + hour) * LINES.length + LINES.indexOf(line)];
    return value == null || value < 0 ? null : value;
  }

  /** What CBP recorded at this hour in the week around the same holiday last time; the larger where two weeks overlap. */
  holiday(port, line, { year, month, day, hour }) {
    const today = utcDay(year, [month, day]);
    let found = null;
    for (const saved of this.file.holidays[port] ?? []) {
      const offset = [year, year + 1, year - 1].map((y) => today - utcDay(y, HOLIDAYS[saved.holiday](y))).find((d) => Math.abs(d) <= 3);
      if (offset == null) continue;
      const start = (offset - saved.first) * 24 * LINES.length + LINES.indexOf(line);
      if (offset < saved.first || start >= saved.values.length) continue;
      const hours = Array.from({ length: 24 }, (_, h) => saved.values[start + h * LINES.length]).map((v) => (v == null || v < 0 ? null : v));
      const minutes = smoothedDay(hours)[hour];
      if (minutes == null || (found && minutes <= found.minutes)) continue;
      const recorded = new Date((utcDay(saved.year, HOLIDAYS[saved.holiday](saved.year)) + offset) * DAY);
      found = { minutes, holiday: saved.holiday, year: recorded.getUTCFullYear() };
    }
    return found;
  }

  /** An average of 0 beside an hour of 10 minutes or more: the lane was shut, not empty (HistoricalProfile.zeroLooksShut). */
  zeroLooksShut(port, line, { month, weekday, hour }) {
    if (this.typical(port, line, { month, weekday, hour }) !== 0) return false;
    for (const step of [-1, 1]) {
      let slot = weekday * 24 + hour;
      for (let tries = 0; tries < 24; tries++) {
        slot = (slot + step + 168) % 168;
        const value = this.typical(port, line, { month, weekday: Math.floor(slot / 24), hour: slot % 24 });
        if (value == null) break;
        if (value === 0) continue;
        if (value >= 10) return true;
        break;
      }
    }
    return false;
  }

  /** Exactly 0 where the same line reaches 20 minutes that day: no line, or a closed one. Nobody can say. */
  ambiguousZero(port, line, { month, weekday, hour }) {
    if (this.typical(port, line, { month, weekday, hour }) !== 0) return false;
    return Array.from({ length: 24 }, (_, h) => this.typical(port, line, { month, weekday, hour: h }) ?? 0).some((v) => v >= 20);
  }
}

// MARK: What to show

/**
 * The first of these that is true (FigureResolver): the line isn't there; it is closed; CBP's number, under 3 hours old;
 * what is usual at this hour; nothing. `place` = { id, zone, hours: CBP's text }, `hours` = the line's own.
 */
function display({ place, line, hours, live, averages, now }) {
  const clock = wallClock(now, place.zone), read = reading(live?.lines[line], place.zone, now);
  if (read && !read.offered) return { kind: 'absent' };
  if (!isOpen(place.hours, place.zone, new Date(now))) return { kind: 'closed', reopens: placeOpens(place, now) };
  if (isLineOpen({ hours, read, zone: place.zone, time: now, now }) === false) {
    return { kind: 'closed', reopens: reopens(hours, place.zone, now) };
  }
  if (hasNumber(read)) {
    return { kind: 'live', minutes: read.minutes, stamp: read.stamp, age: read.age, late: read.age >= LATE_AFTER, booths: read.booths };
  }
  const usual = averages?.typical(place.id, line, clock);
  if (usual != null && (usual > 0 || !averages.ambiguousZero(place.id, line, clock))) {
    return { kind: 'usual', minutes: usual, stamp: read?.stamp ?? null };
  }
  return { kind: 'none' };
}

/** The next hour a crossing with set hours is open ("6 am-2 pm"). */
function placeOpens(place, now) {
  for (let step = 1; step <= 24; step++) {
    const time = (Math.floor(now / HOUR) + step) * HOUR;
    if (isOpen(place.hours, place.zone, new Date(time))) return time;
  }
  return null;
}

/** The app's four steps: under 20, under 45, under 90 minutes, and more. */
function level(minutes) {
  if (minutes == null) return null;
  return minutes < 20 ? 'light' : minutes < 45 ? 'moderate' : minutes < 90 ? 'heavy' : 'severe';
}

// MARK: The hours ahead

/** How far the forecasts missed, 9 times in 10, by hours ahead (Shared/Resources/forecast-error.json). The weeks of New Year's,
 *  Thanksgiving and Christmas are much harder to foretell: there the same ranges held only 7 times in 10, so they are wider. */
const MISS = {
  vehicle: [[1, 20], [3, 30], [6, 40], [12, 40]], sentri: [[1, 8], [3, 10], [6, 11], [12, 11]], pedestrian: [[1, 13], [3, 19], [6, 20], [12, 21]],
};
const MISS_BIG = {
  vehicle: [[1, 25], [3, 45], [6, 60], [12, 75]], sentri: [[1, 15], [3, 15], [6, 15], [12, 15]], pedestrian: [[1, 22], [3, 35], [6, 45], [12, 45]],
};
/** Within three days of New Year's, Thanksgiving or Christmas. */
function inBigWeek({ year, month, day }) {
  const today = utcDay(year, [month, day]);
  return ['newYears', 'thanksgiving', 'christmas'].some((name) => [year - 1, year, year + 1].some((y) => Math.abs(today - utcDay(y, HOLIDAYS[name](y))) <= 3));
}
function halfWidth(line, value, ahead, big = false) {
  const row = (big ? MISS_BIG : MISS)[line.startsWith('pedestrian') ? 'pedestrian' : line.endsWith('sentri') ? 'sentri' : 'vehicle'];
  let width = row.at(-1)[1];
  if (ahead <= row[0][0]) width = row[0][1];
  else for (let i = 1; i < row.length; i++) {
    const [[h0, p0], [h1, p1]] = [row[i - 1], row[i]];
    if (ahead <= h1) { width = p0 + ((p1 - p0) * (ahead - h0)) / (h1 - h0); break; }
  }
  return Math.min(width, Math.max(10, value));
}

/** How much of the gap between now and usual is left after each hour (Forecaster.gapLeftPerHour, measured on 70 days of 2025):
 *  on the Standard and Ready lines it lasts longer, most of all in the weeks of New Year's, Thanksgiving and Christmas. */
const gapLeft = (line, big = false) => (line === 'vehicle.general' || line === 'vehicle.ready' ? (big ? 0.92 : 0.85) : 0.8);

/**
 * This hour and the next twelve (Forecaster.nextHours): CBP's average for the hour, or the hour it recorded around the same
 * holiday when that is higher, plus what is left of the gap between now and usual. The first is CBP's own number when there is
 * one.
 */
function nextHours({ place, line, hours, live, averages, now, count = 13 }) {
  const base = (time) => {
    const clock = wallClock(time, place.zone), typical = averages.typical(place.id, line, clock);
    if (typical == null) return null;
    const past = averages.holiday(place.id, line, clock);
    return { clock, typical, past, value: Math.max(typical, past?.minutes ?? typical) };
  };
  const read = reading(live?.lines[line], place.zone, now);
  const then = hasNumber(read) ? base(read.stamp) : null;
  const gap = then && { value: read.minutes - then.value, at: read.stamp, left: gapLeft(line, inBigWeek(then.clock)) };
  let zeros = then?.typical === 0; // A live number in an hour CBP averages at 0: these zeros are "no wait", not a shut lane.
  const start = Math.floor(now / HOUR) * HOUR, points = [];
  for (let step = 0; step < count; step++) {
    const time = start + step * HOUR, usual = base(time);
    if (!usual) continue;
    const open = isLineOpen({ hours, read, zone: place.zone, time: Math.max(time, now), now }), saysOpen = open === true;
    const closed = !isOpen(place.hours, place.zone, new Date(time)) || open === false;
    const after = gap ? time >= gap.at - 30 * MINUTE : false;
    if (after && usual.typical !== 0) zeros = false;
    const vouched = after && zeros;
    const looksShut = !closed && !saysOpen && usual.value === 0 && !vouched && averages.zeroLooksShut(place.id, line, usual.clock);
    const unsure = !saysOpen && !vouched && usual.typical === 0 && usual.value === 0 && averages.ambiguousZero(place.id, line, usual.clock);
    const carried = after ? gap.value * gap.left ** Math.max(0, (time - gap.at) / HOUR) : 0;
    const value = Math.max(0, usual.value + carried), blend = Math.max(0, usual.typical + carried);
    const spread = halfWidth(line, value, Math.max(1, (time - now) / HOUR), inBigWeek(usual.clock));
    const bottom = usual.past ? Math.min(blend, usual.past.minutes) : value;
    points.push({ time, minutes: value, low: Math.max(0, bottom - spread), high: value + spread, usual: usual.typical,
      closed: closed || looksShut, unsure, live: false, holiday: usual.past && usual.past.minutes > usual.typical ? usual.past : null });
  }
  // A number from 9:55 PM is not the wait at 10:10 of a line that closed at 10: "Closed" stands over it above.
  const closedNow = !isOpen(place.hours, place.zone, new Date(now)) || isLineOpen({ hours, read, zone: place.zone, time: now, now }) === false;
  if (!closedNow && hasNumber(read) && points[0]?.time === start) {
    points[0] = { ...points[0], minutes: read.minutes, low: read.minutes, high: read.minutes, closed: false, unsure: false, live: true, holiday: null };
  }
  return points;
}

/** The shortest hour, now included; on a near tie (3 minutes) the earliest wins. */
function best(points) {
  const open = points.filter((p) => !p.closed && !p.unsure);
  if (!open.length) return null;
  const low = Math.min(...open.map((p) => p.minutes));
  return open.find((p) => p.minutes <= low + 3);
}

/** A later hour is an estimate: to the nearest 5 minutes. A reading or an average, as it is. */
const shown = (point) => (point.live ? Math.round(point.minutes) : Math.round(point.minutes / 5) * 5);
const shownRange = (point) => [Math.floor(point.low / 5) * 5, Math.ceil(point.high / 5) * 5];

// MARK: Words shared by every number

/** Whole minutes up to 99, hours from 100 up (Fmt.waitParts): [[45, 'min']], [[1, 'hr'], [40, 'min']], [[2, 'hr']]. */
function pieces(minutes) {
  if (minutes < 100) return [[minutes, 'min']];
  const rest = minutes % 60;
  return rest ? [[Math.floor(minutes / 60), 'hr'], [rest, 'min']] : [[minutes / 60, 'hr']];
}

/** Height of the sun over a place, in degrees: the picture's light follows it, not the clock (PortArt.sunHeight). */
function sunHeight(latitude, longitude, time) {
  const days = time / DAY + 2440587.5 - 2451545, rad = Math.PI / 180;
  const mean = (357.529 + 0.98560028 * days) * rad;
  const long = (280.459 + 0.98564736 * days + 1.915 * Math.sin(mean) + 0.02 * Math.sin(2 * mean)) * rad, tilt = 23.439 * rad;
  const rise = Math.atan2(Math.cos(tilt) * Math.sin(long), Math.cos(long)), height = Math.asin(Math.sin(tilt) * Math.sin(long));
  const hour = ((((18.697374558 + 24.06570982441908 * days) % 24) * 15 + longitude) * rad) - rise, lat = latitude * rad;
  return Math.asin(Math.sin(lat) * Math.sin(height) + Math.cos(lat) * Math.cos(height) * Math.cos(hour)) / rad;
}
function light(latitude, longitude, time) {
  const height = sunHeight(latitude, longitude, time);
  return height >= 5 ? 'day' : height >= -7 ? 'dusk' : 'night';
}

// garita.js
// The live page: asks CBP, remembers its answers, and draws the two crossings, the hours ahead, the usual week and the list.
// The rules are in waits.js; every word comes from the page itself (text.mjs, through build.mjs).


const page = JSON.parse(document.getElementById('page').textContent);
const { words, places } = page;
const test = globalThis.garitaTest ?? {}; // Set only by the local test page: another clock, a saved feed.
const clock = () => test.now?.() ?? Date.now();
const CBP = test.feed ?? 'https://bwt.cbp.gov/api/bwtnew';

const all = (selector, root = document) => [...root.querySelectorAll(selector)];
const one = (selector, root = document) => root.querySelector(selector);
const put = (node, text) => { if (node && node.textContent !== text) node.textContent = text; };
const show = (node, yes) => { if (node && node.hidden === !!yes) node.hidden = !yes; };
function make(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

/** What this browser remembers. Storage can be off (a private window): then the page works without it. */
const memory = {
  get(key) { try { return JSON.parse(localStorage.getItem(`garita.${key}`)); } catch { return null; } },
  set(key, value) { try { localStorage.setItem(`garita.${key}`, JSON.stringify(value)); } catch { /* full or off */ } },
};

const state = {
  line: LINES.includes(memory.get('line')) ? memory.get('line') : LINES[0],
  live: {}, averages: null, asking: false, asked: 0, answered: 0, failed: false, slow: false,
};

for (const [port, kept] of Object.entries(memory.get('live') ?? {})) {
  const old = clock() - kept?.fetched;
  if (kept?.lines && old > -MINUTE && old < CARRY_LIMIT) state.live[port] = kept;
}

// MARK: Words

const say = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, key) => values[key] ?? '');
const formats = {};
function format(options, zone) {
  const key = JSON.stringify([options, zone]);
  return (formats[key] ??= new Intl.DateTimeFormat(page.locale, { ...options, timeZone: zone }));
}
/** "5:00 PM"; "5 PM" for a whole hour of the chart. Spanish sentences need the article: "las 5:00 p.m.", "la 1:00 p.m." */
const bare = (time, zone, minutes) => format(minutes ? { hour: 'numeric', minute: '2-digit' } : { hour: 'numeric' }, zone).format(time).replace(/\s/g, '\u00a0');
function spoken(time, zone, minutes) {
  const text = bare(time, zone, minutes);
  return page.lang === 'es' ? `${/^1\D/.test(text) ? 'la' : 'las'} ${text}` : text;
}
const dayName = (time, zone) => format({ weekday: 'long' }, zone).format(time);
const units = { min: words.min, hr: words.hr };
const duration = (minutes) => pieces(minutes).map(([n, unit]) => `${n}\u00a0${units[unit]}`).join(' ');
const wait = (minutes) => (minutes === 0 ? words.none : duration(minutes));
/** "just now" under two minutes, minutes up to two hours, then hours. */
function ago(ms) {
  const minutes = Math.floor(ms / MINUTE);
  if (minutes < 2) return words.justNow;
  return say(words.ago, { x: minutes < 120 ? `${minutes} ${units.min}` : `${Math.round(minutes / 60)} ${units.hr}` }).replaceAll(' ', '\u00a0');
}
function span([low, high]) {
  if (low === high) return duration(high);
  return low > 0 ? say(words.to, { a: duration(low), b: duration(high) }) : say(words.upTo, { b: duration(high) });
}

// MARK: One line at one crossing

function lineAt(place, key, now) {
  const own = place.lines?.find((line) => line.key === key && !line.port);
  return display({ place, line: key, hours: own?.hours ?? null, live: state.live[place.port], averages: place.usual ? state.averages : null, now });
}
/** On foot there is one line at Otay Mesa: whoever picked the Ready Lane on foot sees that one. */
function shownLine(place, now) {
  if (state.line === 'pedestrian.ready' && lineAt(place, state.line, now).kind === 'absent') return 'pedestrian.general';
  return state.line;
}

const capital = (text) => text.replace(/^./, (letter) => letter.toUpperCase());
/** Under "Closed": when it opens, or that CBP says so though its hours don't. */
function closedNote(what, zone, now) {
  if (!what.reopens) return words.saysClosed;
  const soon = what.reopens - now < 20 * HOUR, minutes = wallClock(what.reopens, zone).minute > 0;
  return capital(say(soon ? words.opens : words.opensDay, { time: spoken(what.reopens, zone, minutes), day: dayName(what.reopens, zone) }));
}
function source(what, zone, now) {
  switch (what.kind) {
    case 'live': {
      const values = { time: spoken(what.stamp, zone, true), ago: ago(what.age) };
      return say(what.late ? words.lateFrom : what.age < 2 * MINUTE ? words.from : words.fromAge, values);
    }
    case 'usual': return say(words.usualFrom, { day: dayName(now, zone), hour: spoken(now - (now % HOUR), zone) });
    case 'closed': return closedNote(what, zone, now);
    default: return words.noNumber;
  }
}
const booths = (what, text = words.booths) => (what.kind === 'live' && what.booths ? (what.booths === 1 ? words.booth : say(text, { n: what.booths })) : null);
/** A live number against CBP's average for the hour it was read. */
function versus(place, key, what) {
  if (what.kind !== 'live' || !state.averages || !place.usual) return null;
  const at = wallClock(what.stamp, place.zone), usual = state.averages.typical(place.id, key, at);
  if (usual == null || (usual === 0 && state.averages.ambiguousZero(place.id, key, at))) return null;
  const gap = Math.round(what.minutes - usual);
  return Math.abs(gap) < 5 ? words.about : say(gap > 0 ? words.over : words.under, { x: duration(Math.abs(gap)) });
}

// MARK: The picture

/** The app's own 3D picture: the light of this hour, as many cars as the wait. On foot, or with no number, no cars are claimed. */
function paint(card, place, key, what, now) {
  const scene = one('.scene', card);
  if (!scene) return;
  const sun = light(place.latitude, place.longitude, now);
  scene.dataset.sun = sun;
  const traffic = what.kind === 'closed' ? 'closed' : level(what.minutes);
  const road = key.startsWith('vehicle') && traffic;
  if (!state.answered && !state.failed && !state.slow && what.kind !== 'live') return; // The first answer is a moment away: no picture yet.
  const name = `port-${place.art}-${sun}-${road ? traffic : 'moderate'}`;
  const frame = road ? 'road' : 'sky';
  if (scene.dataset.picture === name + frame) return;
  scene.dataset.picture = name + frame;
  const picture = new Image();
  picture.className = frame;
  picture.alt = '';
  picture.decoding = 'async';
  picture.fetchPriority = card.matches('.port + .port') ? 'low' : 'high'; // On a phone the second one is far below.
  picture.sizes = road ? '(min-width: 900px) 620px, (max-width: 440px) 360px, 100vw' : '1200px'; // The sky is one part of the picture, drawn larger.
  picture.srcset = `${page.root}img/${name}-1100.webp 1100w, ${page.root}img/${name}-1760.webp 1760w`;
  picture.src = `${page.root}img/${name}-1100.webp`;
  picture.onload = () => {
    if (scene.dataset.picture !== name + frame) return;
    one('.pictures', scene).append(picture);
    requestAnimationFrame(() => requestAnimationFrame(() => picture.classList.add('in')));
    setTimeout(() => all('.pictures img', scene).filter((img) => img !== picture && img.isConnected).forEach((img) => img.remove()), 900);
  };
}

function drawFigure(card, place, key, what, now) {
  const figure = one('.figure', card), number = one('.number', figure);
  const parts = what.minutes == null ? null : what.minutes === 0 ? [[words.none, null]] : pieces(what.minutes).map(([n, unit]) => [n, units[unit]]);
  const text = parts ? JSON.stringify(parts) : what.kind;
  if (number.dataset.text !== text) {
    number.dataset.text = text;
    number.replaceChildren();
    if (parts) parts.forEach(([value, unit], index) => {
      if (index) number.append(' ');
      number.append(make(unit ? 'b' : 'strong', '', String(value)));
      if (unit) number.append('\u202f', make('small', '', unit));
    });
    else number.append(make('strong', '', what.kind === 'closed' ? words.closed : state.answered || state.failed ? words.noNumberShort : '···'));
  }
  card.dataset.kind = what.kind;
  // A usual wait never looks like a live one: its chip says so instead of how long it is.
  const step = what.kind === 'usual' ? 'usual' : what.kind === 'closed' ? null : level(what.minutes), chip = one('.chip', figure);
  show(chip, step);
  if (step) { chip.dataset.level = step; put(chip, what.kind === 'usual' ? words.usual : words.levels[step]); }
  put(one('.which', figure), words.lines[key]);
  put(one('.source', figure), source(what, place.zone, now));
  const extra = [versus(place, key, what), booths(what, words.boothsShort)].filter(Boolean).join(' · ');
  put(one('.extra', figure), extra);
  const live = one('.live', card);
  show(live, what.kind === 'live');
  live.classList.toggle('late', !!what.late);
  put(one('span', live), what.late ? words.late : words.live);
}

function drawRows(card, place, now) {
  for (const row of all('.line', card)) {
    const from = row.dataset.port && row.dataset.port !== place.id ? places[row.dataset.port] : place, key = row.dataset.line;
    const what = lineAt(from, key, now);
    show(row.parentElement, what.kind !== 'absent');
    if (what.kind === 'absent') continue;
    const step = what.kind === 'closed' ? null : level(what.minutes);
    one('.dot', row).dataset.level = what.kind === 'usual' ? 'unknown' : step ?? 'unknown';
    put(one('.wait', row), what.minutes != null ? wait(what.minutes) : what.kind === 'closed' ? words.closed : '–');
    const note = what.kind === 'live' ? [`CBP ${bare(what.stamp, from.zone, true)}`, what.late ? ago(what.age) : null, booths(what)]
      : what.kind === 'closed' ? [closedNote(what, from.zone, now)] : what.kind === 'usual' ? [words.usual] : [words.noNumber];
    put(one('.note', row), note.filter(Boolean).join(' · '));
    row.classList.toggle('quiet', what.kind !== 'live');
    if (row.tagName === 'BUTTON') row.setAttribute('aria-pressed', String(key === shownLine(place, now)));
  }
}

// MARK: The hours ahead

const charts = new Map();
function hoursAhead(place, now) {
  const key = shownLine(place, now), own = place.lines.find((line) => line.key === key && !line.port);
  return { key, points: nextHours({ place, line: key, hours: own?.hours ?? null, live: state.live[place.port], averages: state.averages, now }) };
}
/** Round steps for the scale both charts share. */
function scale(top) {
  const step = top < 40 ? 20 : top < 90 ? 30 : top <= 240 ? 60 : 120, max = Math.max(step * 1.1, top * 1.04);
  return { max, marks: Array.from({ length: Math.floor(max / step) }, (_, i) => (i + 1) * step) };
}
function readout(point, zone) {
  if (!point) return '';
  const time = bare(point.time, zone);
  if (point.live) return [say(words.hourNow, { x: wait(Math.round(point.minutes)) }), say(words.hourUsual, { x: wait(Math.round(point.usual)) })].join(' · ');
  if (point.closed) return say(words.hourClosed, { bare: time });
  if (point.unsure) return say(words.hourUnsure, { bare: time });
  const minutes = shown(point);
  if (minutes === 0) return say(words.hourZero, { bare: time });
  return [say(words.hour, { bare: time, x: duration(minutes) }), say(words.hourRange, { range: span(shownRange(point)) }), say(words.hourUsual, { x: wait(Math.round(point.usual)) })].join(' · ');
}
function bestText(points, zone) {
  const found = best(points);
  if (!found) return words.bestNone;
  if (found === points[0]) return words.bestNow;
  const minutes = shown(found);
  return say(minutes === 0 ? words.bestZero : words.bestAt, { time: spoken(found.time, zone), x: duration(minutes) });
}

function drawAhead(card, place, points, max, marks) {
  const box = one('.ahead', card);
  if (!box) return;
  show(box, points.length);
  if (!points.length) return;
  const plot = one('.plot', box), found = best(points);
  let chart = charts.get(card);
  if (!chart) {
    chart = { columns: [], picked: null };
    charts.set(card, chart);
    plot.replaceChildren(make('div', 'grid'), make('div', 'columns'));
    const columns = one('.columns', plot);
    for (let i = 0; i < 13; i++) {
      const column = make('button', 'hour');
      column.type = 'button';
      column.tabIndex = i ? -1 : 0;
      column.append(make('i', 'bar'), make('span', 'tick'));
      columns.append(column);
      chart.columns.push(column);
      const pick = () => { chart.picked = i; refreshReadout(card, place); };
      column.addEventListener('pointerenter', pick);
      column.addEventListener('focus', pick);
      column.addEventListener('click', pick);
      column.addEventListener('keydown', (event) => {
        const next = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: chart.points.length - 1 }[event.key];
        if (next == null || !chart.columns[next] || next >= chart.points.length) return;
        event.preventDefault();
        chart.columns.forEach((c, j) => { c.tabIndex = j === next ? 0 : -1; });
        chart.columns[next].focus();
      });
    }
    const forget = () => { chart.picked = null; refreshReadout(card, place); };
    columns.addEventListener('pointerleave', (event) => { if (event.pointerType === 'mouse') forget(); });
    columns.addEventListener('focusout', (event) => { if (!columns.contains(event.relatedTarget)) forget(); });
  }
  chart.points = points;
  const grid = one('.grid', plot);
  grid.replaceChildren(...marks.map((mark) => {
    const line = make('span', '', duration(mark));
    line.style.bottom = `${(mark / max) * 100}%`;
    return line;
  }));
  chart.columns.forEach((column, i) => {
    const point = points[i];
    column.hidden = !point;
    if (!point) return;
    const minutes = point.live ? point.minutes : shown(point), empty = point.closed || point.unsure;
    column.className = `hour${point.live ? ' now' : ''}${point === found ? ' best' : ''}${empty ? ' shut' : ''}`;
    column.style.setProperty('--h', `${empty ? 100 : Math.max(1.5, (minutes / max) * 100)}%`);
    column.style.setProperty('--i', i);
    column.dataset.best = point === found ? words.best : '';
    put(one('.tick', column), point.live ? words.now : i % 3 === 0 ? bare(point.time, place.zone) : ''); // An average never sits under "Now".
    column.setAttribute('aria-label', readout(point, place.zone));
  });
  plot.classList.add('ready');
  refreshReadout(card, place);
  put(one('.how', box), points[0].live ? words.ahead : points[0].closed ? words.aheadClosed : words.aheadUsual);
  const holiday = points.find((point) => point.holiday)?.holiday;
  const note = one('.holiday', box);
  show(note, holiday);
  if (holiday) put(note, say(words.holiday, { holiday: words.holidays[holiday.holiday], year: holiday.year }));
  const rows = points.map((point) => {
    const row = make('tr');
    const head = make('th', '', point === points[0] && point.live ? words.now : bare(point.time, place.zone));
    head.scope = 'row';
    row.append(head, make('td', '', point.closed ? words.shut : point.unsure ? words.unsure : wait(shown(point))), make('td', '', point.closed || point.unsure ? '–' : wait(Math.round(point.usual))));
    return row;
  });
  one('tbody', box).replaceChildren(...rows);
}
function refreshReadout(card, place) {
  const chart = charts.get(card), line = one('.readout', card);
  const point = chart.picked == null ? null : chart.points[chart.picked];
  put(line, point ? readout(point, place.zone) : bestText(chart.points, place.zone));
  line.classList.toggle('picked', !!point);
  chart.columns.forEach((column, i) => column.classList.toggle('picked', i === chart.picked));
}

// MARK: The usual week

function drawWeek(now) {
  const box = one('#week');
  if (!box || !state.averages) return;
  const place = places[box.dataset.port], key = shownLine(place, now), at = wallClock(now, place.zone);
  const stamp = [key, at.month, at.weekday, at.hour].join();
  if (box.dataset.drawn === stamp) return;
  box.dataset.drawn = stamp;
  const own = place.lines.find((line) => line.key === key && !line.port);
  const cell = (weekday, hour) => {
    const value = state.averages.typical(place.id, key, { month: at.month, weekday, hour });
    const byHours = openByHours(own?.hours ?? null, { weekday, hour, minute: 30 });
    if (value == null || byHours === false) return { shut: true };
    const slot = { month: at.month, weekday, hour };
    if (value === 0 && byHours !== true && state.averages.zeroLooksShut(place.id, key, slot)) return { shut: true };
    if (value === 0 && byHours !== true && state.averages.ambiguousZero(place.id, key, slot)) return { unsure: true };
    return { value };
  };
  const week = Array.from({ length: 24 }, (_, hour) => Array.from({ length: 7 }, (_, day) => cell(day, hour)));
  const top = Math.max(30, ...week.flat().map((c) => c.value ?? 0));
  // A date in winter whose hour is the row's: only its name is used.
  const hourName = (hour) => bare(Date.UTC(2027, 0, 5, hour), 'UTC');
  one('tbody', box).replaceChildren(...week.map((days, hour) => {
    const row = make('tr'), head = make('th', '', hourName(hour));
    head.scope = 'row';
    row.append(head, ...days.map((c, day) => {
      const td = make('td', c.shut ? 'shut' : c.unsure ? 'unsure' : '', c.shut ? '×' : c.unsure ? '?' : String(c.value));
      if (c.value != null) td.dataset.step = Math.round(Math.min(1, c.value / top) * 7);
      else td.title = c.shut ? words.shut : words.unsure;
      if (day === at.weekday && hour === at.hour) { td.classList.add('here'); td.setAttribute('aria-current', 'time'); }
      return td;
    }));
    return row;
  }));
  all('thead th[data-day]', box).forEach((th) => th.classList.toggle('today', +th.dataset.day === at.weekday));
  put(one('.month', box), say(words.weekMonth, { month: format({ month: 'long' }, place.zone).format(now) }));
  // The shortest hour is often at 2 AM, so the shortest between 6 AM and 9 PM is there too.
  const today = week.map((days, hour) => ({ hour, ...days[at.weekday] })).filter((c) => c.value != null);
  const lowest = (list) => list.length && list.reduce((a, b) => (b.value < a.value ? b : a));
  const low = lowest(today), high = today.length && today.reduce((a, b) => (b.value > a.value ? b : a)), byDay = lowest(today.filter((c) => c.hour >= 6 && c.hour < 21));
  const line = one('.today', box);
  show(line, low && high.value - low.value >= 5);
  if (low) {
    const name = (hour) => spoken(Date.UTC(2027, 0, 5, hour), 'UTC'), whole = (value) => wait(value).replaceAll(' ', '\u00a0');
    const first = say(words.weekShort, { line: words.lines[key], day: dayName(now, place.zone), a: name(low.hour), x: whole(low.value), b: name(high.hour), y: whole(high.value) });
    put(line, byDay && byDay.hour !== low.hour && byDay.hour !== high.hour ? `${first} ${say(words.weekDay, { a: name(byDay.hour), x: whole(byDay.value) })}` : first);
  }
}

// MARK: The page

function compare(now) {
  const node = one('#compare');
  if (!node) return;
  const pair = page.pair.map((id) => ({ place: places[id], what: lineAt(places[id], shownLine(places[id], now), now) }));
  const live = pair.every(({ what }) => what.kind === 'live' && !what.late); // "Right now" needs two numbers of now.
  show(node, live);
  if (!live) return;
  const [a, b] = pair, gap = a.what.minutes - b.what.minutes, line = words.lines[state.line];
  put(node, Math.abs(gap) < 5 ? say(words.even, { line }) : say(words.shorter, { line, place: (gap < 0 ? a : b).place.name, x: duration(Math.abs(gap)) }));
}

/** Both waits at the very top of a phone, before the pictures. */
function drawTiles(now) {
  const tiles = all('.tile').map((tile) => ({ tile, what: lineAt(places[tile.dataset.port], shownLine(places[tile.dataset.port], now), now) }));
  for (const { tile, what } of tiles) {
    const step = what.kind === 'live' ? level(what.minutes) : null;
    one('.dot', tile).dataset.level = step ?? 'unknown';
    put(one('.wait', tile), what.minutes != null ? wait(what.minutes) : what.kind === 'closed' ? words.closed : state.answered || state.failed ? words.noNumberShort : '···');
    put(one('.note', tile), what.kind === 'usual' ? words.usual : what.late ? words.late : what.kind === 'closed' ? closedNote(what, places[tile.dataset.port].zone, now) : '');
    tile.classList.toggle('quiet', what.kind !== 'live');
  }
}

function drawOthers(now) {
  for (const link of all('.nearby a')) {
    const place = places[link.dataset.port], key = shownLine(place, now), what = lineAt(place, key, now);
    put(one('b', link), what.kind === 'live' ? `${words.lines[key]} ${wait(what.minutes)}` : '');
  }
  for (const row of all('.other')) {
    const place = places[row.dataset.port], what = lineAt(place, state.line, now);
    show(row, what.kind !== 'absent');
    const step = what.kind === 'live' ? level(what.minutes) : null;
    one('.dot', row).dataset.level = step ?? 'unknown';
    put(one('.wait', row), what.kind === 'live' ? wait(what.minutes) : what.kind === 'closed' ? words.closed : '–');
    put(one('.note', row), what.kind === 'live' ? `CBP ${bare(what.stamp, place.zone, true)}` : what.kind === 'closed' && what.reopens ? closedNote(what, place.zone, now) : '');
    row.classList.toggle('quiet', what.kind !== 'live');
  }
  for (const list of all('.states details')) show(list, all('.other', list).some((row) => !row.hidden)); // No SENTRI in a whole state.
}

function drawStatus(known) {
  const node = one('#status');
  node.setAttribute('aria-live', state.failed ? 'polite' : 'off'); // "Checked at 6:34" every two minutes is not news.
  const text = state.failed ? (navigator.onLine === false ? words.offline : known ? words.silent : words.silentUsual)
    : state.answered ? say(words.checked, { time: spoken(state.answered, undefined, true) }) : words.checking;
  put(node, text);
  node.classList.toggle('trouble', state.failed);
}

function draw() {
  const now = clock();
  for (const radio of all('input[name=line]')) radio.checked = radio.value === (state.line === 'pedestrian.ready' ? 'pedestrian.general' : state.line);
  const cards = all('.port').map((card) => ({ card, place: places[card.dataset.port] }));
  const ahead = state.averages ? cards.map(({ place }) => hoursAhead(place, now)) : null;
  const { max, marks } = scale(Math.max(20, ...(ahead ?? []).flatMap(({ points }) => points.filter((p) => !p.closed && !p.unsure).map((p) => p.minutes))));
  let known = false;
  cards.forEach(({ card, place }, index) => {
    const key = shownLine(place, now), what = lineAt(place, key, now);
    known ||= what.kind === 'live';
    drawFigure(card, place, key, what, now);
    paint(card, place, key, what, now);
    drawRows(card, place, now);
    if (ahead) drawAhead(card, place, ahead[index].points, max, marks);
  });
  compare(now);
  drawTiles(now);
  drawOthers(now);
  drawWeek(now);
  drawStatus(known);
}

/** One answer from CBP. A second request goes out after 4 seconds of silence (or a failure): the first good answer wins. */
async function askCBP() {
  let done = false;
  const ask = async () => {
    const response = await fetch(CBP, { cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout?.(20_000) });
    if (!response.ok) throw new Error(`CBP answered ${response.status}`);
    const list = await response.json();
    if (!Array.isArray(list) || !list.some((port) => port?.port_number === '250401')) throw new Error('CBP’s list is not complete');
    return list;
  };
  const later = new Promise((resolve, reject) => { setTimeout(() => (done ? reject(new Error('answered')) : ask().then(resolve, reject)), 4000); });
  try { return await Promise.any([ask(), later]); } finally { done = true; }
}
async function refresh() {
  if (state.asking || clock() - state.asked < 20_000) return;
  state.asking = true;
  state.asked = clock();
  try {
    const list = await askCBP(), now = clock();
    const byNumber = new Map(list.filter((port) => port?.port_number).map((port) => [String(port.port_number), port]));
    const live = {};
    for (const place of Object.values(places)) {
      const port = byNumber.get(place.port);
      if (port) live[place.port] = remember(snapshot(port, place.zone, now), state.live[place.port], now);
      else if (state.live[place.port]) live[place.port] = state.live[place.port];
    }
    Object.assign(state, { live, answered: now, failed: false });
    memory.set('live', live);
  } catch {
    state.failed = true;
  } finally {
    state.asking = false;
    draw();
  }
}

function choose(line) {
  state.line = line;
  memory.set('line', line);
  draw();
}
all('input[name=line]').forEach((radio) => radio.addEventListener('change', () => choose(radio.value)));
all('button.line').forEach((row) => row.addEventListener('click', () => choose(row.dataset.line)));

/** The waits as a message, for WhatsApp and the like. */
for (const button of all('.share')) button.addEventListener('click', async () => {
  const place = places[button.closest('.port').dataset.port], now = clock();
  const live = LINES.map((key) => ({ key, what: lineAt(place, key, now) })).filter(({ what }) => what.kind === 'live' && !what.late);
  const url = new URL(place.link, document.baseURI).href;
  const text = live.length ? say(words.shareText, { place: place.name, time: spoken(Math.max(...live.map(({ what }) => what.stamp)), place.zone, true), lines: live.map(({ key, what }) => `${words.lines[key]} ${wait(what.minutes)}`).join(', ') }).replace(/\s/g, ' ') : place.name;
  try {
    if (navigator.share) await navigator.share({ text, url });
    else { await navigator.clipboard.writeText(`${text} ${url}`); const label = one('span', button), before = label.textContent; put(label, words.copied); setTimeout(() => put(label, before), 1800); }
  } catch { /* closed without sharing */ }
});

draw();
fetch(`${page.root}${page.usual}`).then((response) => (response.ok ? response.json() : Promise.reject(new Error(response.status)))).then((file) => { state.averages = new Averages(file); draw(); }, () => {});
refresh();
setTimeout(() => { state.slow = !state.answered; draw(); }, 1500); // CBP can take many seconds: the picture of a usual hour until then.
setInterval(() => { if (document.visibilityState === 'visible') draw(); }, 30_000);
setInterval(() => { if (document.visibilityState === 'visible') refresh(); }, 2 * MINUTE);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { draw(); refresh(); } });
addEventListener('online', () => { state.asked = 0; refresh(); });
