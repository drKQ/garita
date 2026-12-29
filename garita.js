// time.js
// When an alert should fire. Pure functions, no network, so they're easy to test.
// They mirror the app's own rules (Garita/App/Alerts.swift, Shared/Model/LiveWait.swift).

/** An older reading is late and sets nothing off (same as WaitStatus.agingAfter in the app). Before dawn an old reading is a
 *  low reading: at 4:35 AM the 3:00 AM number says 10 minutes while the line is already 45. */
const FRESH_FOR_MS = 90 * 60 * 1000;

/** Interview slots starting within the hour are gone before anyone could book them and get there. */
const REACHABLE_AFTER_MS = 3600 * 1000;

/** CBP posts the coming hour's reading up to 102 minutes early (same as LaneReading.earlyStampAllowance in the app). */
const EARLY_STAMP_MS = 110 * 60 * 1000;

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

/**
 * When a copy with this time on it was written: null for a time more than two minutes ahead of `now`. The hour that comes twice as the
 * clocks go back is the later one as soon as it can be; taken for the first, every copy of the second passed for older.
 */
function writtenBefore(first, timeZone, now) {
  const again = first + 3_600_000, latest = now + 120_000;
  const isTwice = tzOffset(new Date(again), timeZone) === tzOffset(new Date(first), timeZone) - 3_600_000;
  return isTwice && again <= latest ? again : first <= latest ? first : null;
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
 * One that is hours ahead was yesterday's, except where CBP prints the end of the hours a number is for (`postsAhead`, only Cross
 * Border Express): there it counts from CBP's last copy that says it (`said`, ms). (LaneReading.dates in the app.)
 */
function readingDates(updateText, timeZone, now = new Date(), firstSeen = null, said = null, postsAhead = false) {
  const clock = clockIn(updateText);
  if (!clock) return null;
  const anchor = Math.min(firstSeen ?? now.getTime(), now.getTime());
  const from = Math.min(said ?? anchor, anchor); // the copy it was first seen in
  const { year, month, day } = localDay(new Date(from), timeZone);
  const dayPlus = (days) => zonedDate(year, month, day + days, clock.hour, clock.minute, timeZone).getTime();
  let stamp = dayPlus(0);
  if (dayPlus(1) - from <= EARLY_STAMP_MS) {
    stamp = dayPlus(1); // "At Midnight" first seen at 11:31 pm: the coming hour's, across the day line.
  } else if (stamp - from > EARLY_STAMP_MS) {
    if (postsAhead && said != null && stamp - from <= 12 * 3600 * 1000) {
      const last = new Date(Math.min(said, stamp, now.getTime()));
      return { age: last, stamp: last };
    }
    stamp = dayPlus(-1);
  }
  return { age: new Date(Math.min(anchor, stamp)), stamp: new Date(stamp) };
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

/** Straight lines between the points of a table, flat beyond both ends (BestEstimate.along). */
function along(table, x) {
  if (x <= table[0][0]) return table[0][1];
  for (let i = 1; i < table.length; i++) {
    const [[x0, y0], [x1, y1]] = [table[i - 1], table[i]];
    if (x <= x1) return y0 + ((y1 - y0) * (x - x0)) / (x1 - x0);
  }
  return table.at(-1)[1];
}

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
  return writtenBefore(written, zone, now);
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
const offered = (line) => line.status.toUpperCase() !== 'N/A';
/** When CBP last said that a line is not closed; null from a reading that says nothing about it (LaneReading.openAsOf). */
const openAsOf = (line) => (shut(line) ? line.until : offered(line) && (line.minutes != null || !pending(line)) ? line.said ?? line.seen : null) ?? null;
const same = (a, b) => a.minutes === b.minutes && a.booths === b.booths && a.status === b.status && a.stamp === b.stamp;

/** Whether an earlier look still stands where CBP now has nothing but "Update Pending": a number, by its own age; "Lanes Closed",
 *  for as long as that counts; and that the port has no such lane, for as long as the look itself (LaneReading.standsWhilePending). */
function stands(old, held, now) {
  if (!offered(old)) return now - held < CARRY_LIMIT;
  if (shut(old)) return now - Math.max(old.seen, old.said ?? 0) <= STALE_AFTER;
  return old.minutes != null && !pending(old) && now - old.seen < CARRY_LIMIT;
}

/**
 * A fresh look at a port with the page's memory of it (LiveSnapshot.carryingForward). CBP answers from several servers, each
 * with its own copy: an older copy never replaces a newer one. A reading keeps the moment it was first seen, so a feed that
 * stops gets older instead of looking new on every visit, and "Update Pending" keeps what was there. "Lanes Closed" comes
 * without a time and CBP repeats it in every copy until it ends, so a line also keeps when CBP last wrote it (`said`,
 * LaneReading.stillSaid), and a closed one when CBP last said something else (`until`, LaneReading.openBefore).
 */
function remember(fresh, kept, now) {
  if (!kept || now - kept.fetched > CARRY_LIMIT || now < kept.fetched - MINUTE) kept = null;
  if (kept?.written && fresh.written && fresh.written < kept.written) return { ...kept, fetched: now };
  const lines = {};
  for (const [key, line] of Object.entries(fresh.lines)) {
    const old = kept?.lines[key], said = fresh.written ? Math.min(now, fresh.written) : undefined;
    if (old && same(old, line)) lines[key] = { ...line, seen: old.seen, said, until: old.until };
    else if (old && pending(line) && line.minutes == null && stands(old, kept.fetched, now)) lines[key] = old;
    // Seen for the first time, though this copy of it may already be old: CBP wrote it then.
    else lines[key] = { ...line, seen: said ?? now, said, until: shut(line) && old ? openAsOf(old) : undefined };
  }
  return { ...fresh, lines };
}

/** A line's reading with its two dates: `stamp`, the time CBP prints, and `age`, how long ago that was known. Without a time
 *  ("Lanes Closed" has none) its age counts from CBP's last copy that says so, and `until` is when CBP last said something else. */
function reading(line, zone, now, postsAhead = false) {
  if (!line) return null;
  const dates = readingDates(line.stamp, zone, new Date(now), line.seen, line.said, postsAhead);
  if (shut(line)) {
    const since = dates ? dates.age.getTime() : line.seen ?? line.said ?? now;
    return { minutes: null, booths: line.booths, shut: true, offered: true, stamp: null, age: now - Math.max(since, line.said ?? since), until: line.until ?? null };
  }
  return { minutes: line.minutes, booths: line.booths, shut: false, offered: offered(line),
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

/** The moment to ask the hours about: did they say the same when CBP said this (FeedSignal.saidDuring)? A closure that may have
 *  begun in the night, still repeated after the opening, is the night's until CBP has said it for 90 minutes; also on a first
 *  visit. A number posted for the closing hour is the last of the open line. */
const saidDuring = (read, now) => (read.shut ? Math.max(read.until ?? 0, now - read.age - LATE_AFTER) : now - read.age - MINUTE);
/** "Lanes Closed" from before the crossing opened is the night's and says nothing about the day (NumbersHours.line). */
const ofToday = (read, place, now) => (read?.shut && !isOpen(place.hours, place.zone, new Date(saidDuring(read, now))) ? null : read);

/**
 * Whether a line is open at `time`: true, false, or null when nobody can say (LaneAssessor.hoursState). CBP's "Lanes Closed"
 * counts for 3 hours after it last said so and its open booths for 90 minutes, but not against the hours when they changed since
 * CBP looked: a 3:50 AM "Lanes Closed" says nothing about 4:10 AM, and "At 10:00 pm" nothing about 10:10 PM.
 */
function isLineOpen({ hours, read, zone, time, now }) {
  const byHours = openByHours(hours, wallClock(time, zone));
  if (read) {
    const seen = now - read.age, then = openByHours(hours, wallClock(saidDuring(read, now), zone));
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

/** CBP's averages and its last holidays (Shared/Resources/cbp-history.json), with what was usual in the latest weeks when the page was
 *  made (Shared/Resources/recent-weeks.json). */
class Averages {
  constructor(file) { this.file = file; }

  /** What was usual lately at each hour of the week `at` falls in (RecentWeeks.swift, with the same sums), or null: from 90 days after the
   *  last day learned, when CBP's average does as well, and for a whole month (`at` without a year). */
  lately(port, line, { year, month, day }) {
    const week = this.file.weeks?.[port]?.[line], last = Date.parse(this.file.through);
    if (!week || year == null || !(utcDay(year, [month, day]) * DAY < last + 91 * DAY)) return null;
    this.steady ??= {};
    const hours = this.steady[`${port} ${line}`] ??= (() => {
      const real = week.map((tenths) => (tenths < 0 ? null : tenths < 10 ? 0 : tenths / 10));
      return real.map((here, slot) => {
        if (!here) return here;
        const [before, after] = [167, 1].map((step) => real[(slot + step) % 168] || here);
        return (before + 2 * here + after) / 4;
      });
    })();
    // How much busier CBP's averages have this month than the twelve weeks these numbers come from.
    // A month under a tenth of the busiest says nothing about the season: the lane hadn't opened yet, or was shut nearly all of it.
    const levels = this.file.years[port][line].map((level, _, year) => (10 * level >= Math.max(...year) ? level : 0));
    let sum = 0, total = 0;
    for (let k = 0; k < 12; k++) {
      const level = levels[new Date(last - k * 7 * DAY).getUTCMonth()];
      if (level > 0) { sum += 0.8 ** k * level; total += 0.8 ** k; }
    }
    const season = levels[month - 1] > 0 && sum > 0 ? Math.min(Math.max((levels[month - 1] / (sum / total)) ** 0.75, 0.5), 2) : 1;
    return (slot) => (hours[slot] == null ? null : hours[slot] * season);
  }

  /** One hour of the usual week around `at`, the way the card counts it: { value } in whole minutes, { shut } or { unsure }. `hours`: the line's posted hours. */
  hourOfWeek(port, line, at, hours) {
    const value = this.typical(port, line, at), byHours = openByHours(hours, { ...at, minute: 30 });
    if (value == null || byHours === false) return { shut: true };
    if (value === 0 && byHours !== true && this.zeroLooksShut(port, line, at)) return { shut: true };
    if (value === 0 && byHours !== true && this.ambiguousZero(port, line, at)) return { unsure: true };
    return { value: Math.round(value) };
  }

  /** The usual wait at a moment, from the latest weeks; for a month (`at` without a year) and where those say nothing, CBP's average for
   *  that month, weekday and hour. Or null. `port` is the app's id ("09250401"). */
  typical(port, line, at) {
    const { month, weekday, hour } = at, lately = this.lately(port, line, at)?.(weekday * 24 + hour);
    if (lately != null) return lately;
    const value = this.file.months[port]?.[month - 1]?.[(weekday * 24 + hour) * LINES.length + LINES.indexOf(line)];
    return value == null || value < 0 ? null : value;
  }

  /** Whether CBP has ever logged a wait above zero for this line (HistoricalProfile.hasAnyData). */
  hasAnyData(port, line) {
    return this.file.weeks?.[port]?.[line] != null || (this.file.months[port] ?? []).some((month) => month.some((value, slot) => value > 0 && slot % LINES.length === LINES.indexOf(line)));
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
  zeroLooksShut(port, line, at) {
    if (this.typical(port, line, at) !== 0) return false;
    for (const step of [-1, 1]) {
      let slot = at.weekday * 24 + at.hour;
      for (let tries = 0; tries < 24; tries++) {
        slot = (slot + step + 168) % 168;
        const value = this.typical(port, line, { ...at, weekday: Math.floor(slot / 24), hour: slot % 24 });
        if (value == null) break;
        if (value === 0) continue;
        if (value >= 10) return true;
        break;
      }
    }
    return false;
  }

  /** Exactly 0 where the same line reaches 20 minutes that day, or never has anything else: no line, or a closed one. Nobody can say. */
  ambiguousZero(port, line, at) {
    if (this.typical(port, line, at) !== 0) return false;
    return Array.from({ length: 24 }, (_, hour) => this.typical(port, line, { ...at, hour }) ?? 0).some((v) => v >= 20) || !this.hasAnyData(port, line);
  }

  /** A 0 nobody can vouch for (HistoricalProfile.zeroMayBeShut). */
  zeroMayBeShut(port, line, slot) { return this.zeroLooksShut(port, line, slot) || this.ambiguousZero(port, line, slot); }
}

// MARK: What to show

/** San Ysidro and Otay Mesa lean on each other: only they were measured. */
const BESIDE = { '09250401': '09250601', '09250601': '09250401' };
/** How much of the other crossing's gap shows up here once our own reading says nothing any more. SENTRI hardly follows it. */
const SHARE = {
  '09250401': { 'vehicle.general': 0.5, 'vehicle.ready': 0.45, 'pedestrian.general': 0.3 },
  '09250601': { 'vehicle.general': 0.55, 'vehicle.ready': 0.6, 'pedestrian.general': 0.25 },
};
/** By the hours since our own last reading: what is left of its gap, how much the other crossing's counts, and how far the estimate
 *  missed at most, 8 times in 10. */
const OWN = [[0, 1], [1, 0.83], [3, 0.57], [6, 0.3], [12, 0.1], [24, 0]], OTHER = [[0, 0], [1, 0.2], [3, 0.55], [6, 0.8], [12, 1]];
const MISSED = { vehicle: [[1, 16], [2, 24], [3, 30], [6, 36], [12, 38]], pedestrian: [[1, 12], [2, 16], [3, 19], [6, 21]] };

/**
 * The best estimate while CBP is silent (BestEstimate.swift, with its numbers): the usual wait, moved by CBP's last number here, the
 * less the older it is, and by how far the other crossing is from its own usual now (`next` = its { place, live }). Null for a line
 * that was not measured, and where neither adds anything.
 */
function estimate({ place, line, live, averages, now, next }) {
  const share = SHARE[place.id]?.[line], usual = averages?.typical(place.id, line, wallClock(now, place.zone));
  if (share == null || !(usual > 0)) return null;
  const gap = (from, look, limit) => {
    const read = reading(look?.lines[line], from.zone, now, from.postsAhead);
    if (!read || read.shut || read.minutes == null || read.stamp == null || read.age >= limit) return null;
    const then = averages.typical(from.id, line, wallClock(read.stamp, from.zone));
    return then > 0 ? { stamp: read.stamp, minutes: read.minutes - then } : null;
  };
  const own = gap(place, live, 24 * HOUR), other = next ? gap(next.place, next.live, LATE_AFTER) : null;
  const age = own ? Math.max(0, now - own.stamp) / HOUR : 24, left = along(OWN, age), pull = share * along(OTHER, age);
  if (!(own && left > 0) && !(other && pull >= 0.1)) return null;
  const value = Math.max(0, usual + (own ? left * own.minutes : 0) + (other ? pull * other.minutes : 0));
  const half = along(MISSED[line.startsWith('pedestrian') ? 'pedestrian' : 'vehicle'], other ? age : Math.max(age * 2, 3));
  return { minutes: Math.round(value / 5) * 5, low: Math.max(0, Math.floor((value - half) / 5) * 5), high: Math.ceil((value + half) / 5) * 5 };
}

/**
 * The first of these that is true (FigureResolver): the line isn't there; it is closed; CBP's number, under 3 hours old;
 * the best estimate, for the pair (`next`: the other one); what is usual at this hour; nothing. `place` = { id, zone, hours: CBP's
 * text, missing: lines it doesn't have }, `hours` = the line's own.
 */
function display({ place, line, hours, live, averages, now, next }) {
  const clock = wallClock(now, place.zone), read = reading(live?.lines[line], place.zone, now, place.postsAhead);
  if (read && !read.offered) return { kind: 'absent' };
  // Where CBP says nothing the crossing's own list decides, until CBP has averages for a lane opened since (Lane.orStandard). Right
  // after midnight, when CBP lists every lane as "Update Pending", Otay's page had "0 min" for a Ready Lane on foot.
  const said = live?.lines[line], silent = !said || (pending(said) && said.minutes == null);
  if (silent && place.missing?.includes(line) && !averages?.hasAnyData(place.id, line)) return { kind: 'absent' };
  if (!isOpen(place.hours, place.zone, new Date(now))) return { kind: 'closed', reopens: placeOpens(place, now) };
  const open = isLineOpen({ hours, read: ofToday(read, place, now), zone: place.zone, time: now, now });
  if (open === false) return { kind: 'closed', reopens: reopens(hours, place.zone, now) };
  if (hasNumber(read)) {
    return { kind: 'live', minutes: read.minutes, stamp: read.stamp, age: read.age, late: read.age >= LATE_AFTER, booths: read.booths };
  }
  const usual = averages?.typical(place.id, line, clock);
  // On an open line a 0 is a real "no wait"; otherwise it may only be a closed one.
  if (usual != null && (usual > 0 || open === true || !averages.zeroMayBeShut(place.id, line, clock))) {
    const better = next && estimate({ place, line, live, averages, now, next });
    if (better) return { kind: 'best', ...better, stamp: read?.stamp ?? null, last: read?.minutes ?? null };
    return { kind: 'usual', minutes: Math.round(usual), stamp: read?.stamp ?? null }; // The latest weeks have decimals.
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

/** Which of two live numbers is worth choosing by (the app's LinePair): under ten minutes they are about the same. With one an hour
 *  behind the other it takes 15: below that the tip sent people to the longer line 1 time in 5 on 70 recorded days. */
function between(a, b) {
  const gap = Math.abs(a.minutes - b.minutes), sure = Math.abs(a.stamp - b.stamp) < 30 * MINUTE;
  if (gap < 10) return { verdict: 'same' };
  if (gap < (sure ? 10 : 15)) return { verdict: 'close' };
  return { verdict: 'shorter', first: a.minutes < b.minutes, by: sure ? gap : Math.floor((gap + 2) / 5) * 5, sure };
}

// MARK: The hours ahead

/** How far the forecasts missed, 9 times in 10, by hours ahead (Shared/Resources/forecast-error.json, measured on all of 2026). */
const MISS = {
  vehicle: [[1, 23], [3, 41], [6, 52], [12, 57], [24, 58]], sentri: [[1, 9], [3, 12], [6, 12], [12, 12]], pedestrian: [[1, 16], [3, 25], [6, 26], [12, 27], [24, 29]],
};
function halfWidth(line, value, ahead) {
  return Math.min(along(MISS[line.startsWith('pedestrian') ? 'pedestrian' : line.endsWith('sentri') ? 'sentri' : 'vehicle'], ahead), Math.max(10, value));
}

/** How much of the gap between now and usual is left an hour later, by the hour of the day (Forecaster.gapLeftPerHour, measured on 2025
 *  and 2026): on the Standard and Ready lines it lasts longest, but not at night. A calm evening stays calm; then the line empties and the
 *  morning's rush starts afresh. `calm`: a line below its usual, which keeps its share of usual instead of the minutes. */
function gapLeftPerHour(line, calm, hour) {
  if (line !== 'vehicle.general' && line !== 'vehicle.ready') return calm && line.startsWith('pedestrian') ? 0.9 : 0.8;
  if (calm) return hour >= 1 && hour < 7 ? 0.8 : hour >= 7 && hour < 14 ? 0.9 : 0.97;
  return hour >= 4 && hour < 21 ? 0.9 : 0.8;
}
/** What is left after `hours` of a gap seen at `hour` o'clock. */
function gapLeft(line, calm, hour, hours) {
  let left = 1;
  for (let step = 0; step < hours; step++) left *= gapLeftPerHour(line, calm, (hour + step) % 24) ** Math.min(1, hours - step);
  return left;
}

/**
 * This hour and the next twelve (Forecaster.nextHours): the usual wait for the hour, near a holiday halfway to the hour it recorded
 * around the same one last time, plus what is left of the gap between now and usual. The first is CBP's own number when there is
 * one; without one the gap is the best estimate's (`next`: the other crossing of the pair), so they start from the number above them.
 */
function nextHours({ place, line, hours, live, averages, now, next, count = 13 }) {
  const base = (time) => {
    const clock = wallClock(time, place.zone), typical = averages.typical(place.id, line, clock);
    if (typical == null) return null;
    const past = averages.holiday(place.id, line, clock);
    return { clock, typical, past, value: (typical + (past?.minutes ?? typical)) / 2 };
  };
  const read = reading(live?.lines[line], place.zone, now, place.postsAhead);
  const start = Math.floor(now / HOUR) * HOUR, points = [], state = (time) => isLineOpen({ hours, read: ofToday(read, place, now), zone: place.zone, time, now });
  // A number from 9:55 PM is not the wait at 10:10 of a line that closed at 10: "Closed" stands over it above.
  const closedNow = !isOpen(place.hours, place.zone, new Date(now)) || state(now) === false;
  const then = hasNumber(read) ? base(read.stamp) : null, lent = !then && next && !closedNow ? estimate({ place, line, live, averages, now, next }) : null;
  const from = then ?? (lent && base(start)), said = then ? read.minutes : lent?.minutes;
  const gap = from && { value: said - from.value, at: then ? read.stamp : start };
  if (gap) {
    gap.calm = gap.value < 0 && said > 0; // A 0 is no share of anything: CBP posts it now and then for no reason.
    gap.hour = from.clock.hour;
  }
  let zeros = then?.typical === 0; // A live number in an hour CBP averages at 0: these zeros are "no wait", not a shut lane.
  for (let step = 0; step < count; step++) {
    const time = start + step * HOUR, usual = base(time);
    if (!usual) continue;
    const open = state(Math.max(time, now)), saysOpen = open === true;
    const closed = !isOpen(place.hours, place.zone, new Date(time)) || open === false;
    const after = gap ? time >= gap.at - 30 * MINUTE : false;
    if (after && usual.typical !== 0) zeros = false;
    const vouched = after && zeros;
    const looksShut = !closed && !saysOpen && usual.value === 0 && !vouched && averages.zeroLooksShut(place.id, line, usual.clock);
    const unsure = !saysOpen && !vouched && usual.typical === 0 && usual.value === 0 && averages.ambiguousZero(place.id, line, usual.clock);
    const carried = after ? (gap.calm ? (usual.value * gap.value) / from.value : gap.value) * gapLeft(line, gap.calm, gap.hour, (time - gap.at) / HOUR) : 0;
    const value = Math.max(0, usual.value + carried);
    let spread = halfWidth(line, value, Math.max(1, (time - now) / HOUR));
    if (lent && after) spread = Math.max(spread, Math.min((lent.high - lent.low) / 2, Math.max(10, value))); // Never surer about a later hour than about this one.
    points.push({ time, minutes: value, low: Math.max(0, value - spread), high: value + spread, usual: usual.typical,
      closed: closed || looksShut, unsure, live: false, estimated: !!lent && after, exact: step === 0 && !after && !usual.past, holiday: usual.past });
  }
  if (!closedNow && hasNumber(read) && points[0]?.time === start) {
    points[0] = { ...points[0], minutes: read.minutes, low: read.minutes, high: read.minutes, closed: false, unsure: false, live: true, exact: true, holiday: null };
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

/** CBP's reading and the usual wait for the hour we are in, as they are: the big number above says the same. A later hour, or an estimate, to
 *  the nearest 5 minutes. */
const shown = (point) => (point.exact ? Math.round(point.minutes) : Math.round(point.minutes / 5) * 5);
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

/** The other crossing of the pair: where CBP is silent here, what it says there still helps. */
function beside(place) {
  const other = places[BESIDE[place.id]];
  return other ? { place: other, live: state.live[other.port] } : null;
}
function lineAt(place, key, now) {
  const own = place.lines?.find((line) => line.key === key && !line.port);
  return display({ place, line: key, hours: own?.hours ?? null, live: state.live[place.port], averages: place.usual ? state.averages : null, now, next: beside(place) });
}
/** Not CBP's number of now: it never looks like one. */
const guess = (what) => ({ usual: words.usual, best: words.estimated })[what.kind] ?? null;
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
      // San Ysidro's is often stamped with the coming hour. CBP sends such a number again and again: since when it stands, nobody can say.
      if (what.stamp > now) return say(words.fromAhead, values);
      return say(what.late ? words.lateFrom : what.age < 2 * MINUTE ? words.from : words.fromAge, values);
    }
    case 'best': return say(words.estimatedRange, { range: span([what.low, what.high]) });
    case 'usual': return say(words.usualFrom, { day: dayName(now, zone), hour: spoken(now - (now % HOUR), zone) });
    case 'closed': return closedNote(what, zone, now);
    default: return words.noNumber;
  }
}
const booths = (what, text = words.booths) => (what.kind === 'live' && what.booths ? (what.booths === 1 ? words.booth : say(text, { n: what.booths })) : null);
/** A live number against what is usual at the hour it was read. */
function versus(place, key, what) {
  if (what.kind !== 'live' || !state.averages || !place.usual) return null;
  const at = wallClock(what.stamp, place.zone), usual = state.averages.typical(place.id, key, at);
  if (usual == null || (usual === 0 && state.averages.zeroMayBeShut(place.id, key, at))) return null;
  const gap = Math.round(what.minutes - usual);
  return Math.abs(gap) < 5 ? words.about : say(gap > 0 ? words.over : words.under, { x: duration(Math.abs(gap)) });
}

// MARK: The picture

/** The app's own 3D scene (`PortScene`): the light of this hour, and as many cars as the wait. On foot, or with no number, the picture
 *  ends at the port's roof: no line is claimed. Two layers, the land behind and the port with its line, shown together or not at all. */
function paint(card, place, key, what, now) {
  const scene = one('.scene', card);
  if (!scene) return;
  const sun = light(place.latitude, place.longitude, now);
  scene.dataset.sun = sun;
  const traffic = what.kind === 'closed' ? 'closed' : level(what.minutes);
  const road = key.startsWith('vehicle') && traffic;
  if (!state.answered && !state.failed && !state.slow && what.kind !== 'live') return; // The first answer is a moment away: no picture yet.
  const far = `port-${place.art}-${sun}`, near = `${far}-${road ? traffic : 'moderate'}`, frame = road ? 'road' : 'sky';
  if (scene.dataset.picture === near + frame) return;
  scene.dataset.picture = near + frame;
  const view = make('div', `view ${frame}`);
  const layers = [[far, 'far'], [near, 'near']].map(([name, depth]) => {
    const picture = make('picture'), modern = make('source'), image = make('img', depth), file = `${page.root}img/${name}`;
    modern.type = 'image/avif';
    modern.sizes = '(min-width: 900px) 620px, (max-width: 440px) 360px, 100vw';
    modern.srcset = `${file}-1080.avif 1080w, ${file}-1440.avif 1440w`;
    image.alt = '';
    image.decoding = 'async';
    image.fetchPriority = card.matches('.port + .port') ? 'low' : 'high'; // On a phone the second one is far below.
    picture.append(modern, image);
    view.append(picture);
    image.src = `${file}-1080.webp`;
    return image;
  });
  Promise.all(layers.map((image) => image.decode().catch(() => { if (!image.naturalWidth) throw new Error('no picture'); }))).then(() => {
    if (scene.dataset.picture !== near + frame) return;
    one('.pictures', scene).append(view);
    requestAnimationFrame(() => requestAnimationFrame(() => view.classList.add('in')));
    setTimeout(() => { while (view.previousElementSibling) view.previousElementSibling.remove(); }, 900); // Only what lies under it: after quick taps there is a newer one above.
  }, () => { if (scene.dataset.picture === near + frame) delete scene.dataset.picture; }); // No connection: asked for again at the next look.
}

function drawFigure(card, place, key, what, now) {
  const figure = one('.figure', card), number = one('.number', figure);
  const parts = what.minutes == null ? null : what.minutes === 0 ? [[words.none, null]] : pieces(what.minutes).map(([n, unit]) => [n, units[unit]]);
  const text = parts ? JSON.stringify(parts) : what.kind, waiting = what.kind === 'none' && !state.answered && !state.failed;
  if (number.dataset.text !== text + waiting) {
    number.dataset.text = text + waiting;
    number.replaceChildren();
    if (parts) parts.forEach(([value, unit], index) => {
      if (index) number.append(' ');
      number.append(make(unit ? 'b' : 'strong', '', String(value)));
      if (unit) number.append('\u202f', make('small', '', unit));
    });
    else number.append(make('strong', '', what.kind === 'closed' ? words.closed : waiting ? '···' : words.noNumberShort));
  }
  card.dataset.kind = waiting ? 'waiting' : guess(what) ? 'usual' : what.kind;
  card.dataset.mode = key.startsWith('vehicle') ? 'car' : 'foot';
  // How long the wait is, in its color, and against a usual one. A usual or estimated wait never looks like a live one: its chip says so.
  const step = guess(what) ? 'usual' : what.kind === 'closed' ? null : level(what.minutes), chip = one('.chip', figure);
  show(chip, step);
  if (step) { chip.dataset.level = step; put(chip, guess(what) ?? [words.levels[step], versus(place, key, what)].filter(Boolean).join(' · ')); }
  put(one('.which', figure), words.lines[key]);
  put(one('.booths', figure), booths(what, words.boothsShort) ?? '');
  put(one('.source', figure), source(what, place.zone, now));
  const last = what.kind === 'best' && what.last != null ? say(words.estimatedLast, { x: wait(what.last), time: spoken(what.stamp, place.zone, true) }) : null;
  show(one('.extra', figure), last);
  put(one('.extra', figure), last ?? '');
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
    one('.dot', row).dataset.level = guess(what) ? 'unknown' : step ?? 'unknown';
    put(one('.wait', row), what.minutes != null ? wait(what.minutes) : what.kind === 'closed' ? words.closed : '–');
    const note = what.kind === 'live' ? [`CBP ${bare(what.stamp, from.zone, true)}`, what.late ? ago(what.age) : null, booths(what)]
      : what.kind === 'closed' ? [closedNote(what, from.zone, now)] : [guess(what) ?? words.noNumber];
    put(one('.note', row), note.filter(Boolean).join(' · '));
    row.classList.toggle('quiet', what.kind !== 'live');
    if (row.tagName === 'BUTTON') row.setAttribute('aria-pressed', String(key === shownLine(place, now)));
  }
}

// MARK: The hours ahead

const charts = new Map();
function hoursAhead(place, now) {
  const key = shownLine(place, now), own = place.lines.find((line) => line.key === key && !line.port);
  return { key, points: nextHours({ place, line: key, hours: own?.hours ?? null, live: state.live[place.port], averages: state.averages, now, next: beside(place) }) };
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
      column.append(make('span', 'value'), make('i', 'bar'), make('span', 'tick'));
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
    column.dataset.level = empty ? '' : level(Math.round(minutes));
    put(one('.value', column), empty ? '' : minutes === 0 ? '0' : duration(minutes));
    put(one('.tick', column), point.live ? words.now : bare(point.time, place.zone)); // An average never sits under "Now".
    one('.tick', column).classList.toggle('minor', !point.live && i % 3 !== 0); // Only every third hour has room on a phone.
    column.setAttribute('aria-label', readout(point, place.zone));
  });
  plot.classList.add('ready');
  refreshReadout(card, place);
  put(one('.how', box), points[0].live ? words.ahead : points[0].closed ? words.aheadClosed : points[0].estimated ? words.aheadEstimated : words.aheadUsual);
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

/** The waits that have a color of their own in the app (`HeatScale.stops`); any other takes the nearest one's. */
const HEAT = [10, 18, 25, 32, 44, 55, 67, 85, 102, 120];

function drawWeek(now) {
  const box = one('#week');
  if (!box || !state.averages) return;
  const place = places[box.dataset.port], key = shownLine(place, now), at = wallClock(now, place.zone);
  const stamp = [key, at.month, at.weekday, at.hour].join();
  if (box.dataset.drawn === stamp) return;
  box.dataset.drawn = stamp;
  const own = place.lines.find((line) => line.key === key && !line.port);
  // The week around now, with the numbers of the card and the hours ahead.
  const week = Array.from({ length: 24 }, (_, hour) => Array.from({ length: 7 }, (_, weekday) => state.averages.hourOfWeek(place.id, key, { ...at, weekday, hour }, own?.hours ?? null)));
  // A date in winter whose hour is the row's: only its name is used.
  const hourName = (hour) => bare(Date.UTC(2027, 0, 5, hour), 'UTC');
  one('tbody', box).replaceChildren(...week.map((days, hour) => {
    const row = make('tr'), head = make('th', '', hourName(hour));
    head.scope = 'row';
    row.append(head, ...days.map((c, day) => {
      const td = make('td', c.shut ? 'shut' : c.unsure ? 'unsure' : '', c.shut ? '×' : c.unsure ? '?' : String(c.value));
      if (c.value != null) td.dataset.heat = HEAT.reduce((a, b) => (Math.abs(b - c.value) < Math.abs(a - c.value) ? b : a));
      else td.title = c.shut ? words.shut : words.unsure;
      if (day === at.weekday && hour === at.hour) { td.classList.add('here'); td.setAttribute('aria-current', 'time'); }
      return td;
    }));
    return row;
  }));
  all('thead th[data-day]', box).forEach((th) => th.classList.toggle('today', +th.dataset.day === at.weekday));
  put(one('.month', box), state.averages.lately(place.id, key, at) ? words.weekLately : say(words.weekMonth, { month: format({ month: 'long' }, place.zone).format(now) }));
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
  const pair = page.pair.map((id) => {
    const place = places[id], key = shownLine(place, now);
    return { place, key, what: lineAt(place, key, now) };
  });
  const live = pair.every(({ what }) => what.kind === 'live' && !what.late); // "Right now" needs two numbers of now.
  show(node, live);
  if (!live) return;
  const [a, b] = pair, tip = between(a.what, b.what), line = words.lines[a.key === b.key ? a.key : 'pedestrian.general'];
  if (tip.verdict !== 'shorter') return put(node, say(tip.verdict === 'same' ? words.even : words.close, { line }));
  put(node, say(tip.sure ? words.shorter : words.shorterAbout, { line, place: (tip.first ? a : b).place.name, x: duration(tip.by) }));
}

/** Both waits at the very top of a phone, before the pictures. */
function drawTiles(now) {
  const tiles = all('.tile').map((tile) => ({ tile, what: lineAt(places[tile.dataset.port], shownLine(places[tile.dataset.port], now), now) }));
  for (const { tile, what } of tiles) {
    const step = what.kind === 'live' ? level(what.minutes) : null;
    one('.dot', tile).dataset.level = step ?? 'unknown';
    put(one('.wait', tile), what.minutes != null ? wait(what.minutes) : what.kind === 'closed' ? words.closed : state.answered || state.failed ? words.noNumberShort : '···');
    const { zone } = places[tile.dataset.port];
    put(one('.note', tile), what.kind === 'best' ? words.estimatedShort : guess(what) ?? (what.kind === 'closed' ? closedNote(what, zone, now) : what.kind !== 'live' ? '' : what.late ? words.late : `CBP ${bare(what.stamp, zone, true)}`));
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
  // One time for all of them; a line whose number is from another hour has its own beside it (LineShareModel in the app).
  const time = spoken(Math.max(...live.map(({ what }) => what.stamp)), place.zone, true);
  const line = ({ key, what }) => { const own = spoken(what.stamp, place.zone, true); return `${words.lines[key]} ${wait(what.minutes)}${own === time ? '' : ` (${own})`}`; };
  const text = live.length ? say(words.shareText, { place: place.name, time, lines: live.map(line).join(', ') }).replace(/\s/g, ' ') : place.name;
  try {
    if (navigator.share) await navigator.share({ text, url });
    else { await navigator.clipboard.writeText(`${text} ${url}`); const label = one('span', button), before = label.textContent; put(label, words.copied); setTimeout(() => put(label, before), 1800); }
  } catch { /* closed without sharing */ }
});

// A link to one part of the page ("#week"): the browser jumps there before the hours and the week above it are filled in. Again, then,
// unless the reader has already moved.
let unmoved = true;
for (const move of ['pointerdown', 'wheel', 'keydown']) addEventListener(move, () => { unmoved = false; }, { once: true, passive: true });
function land() {
  if (unmoved && location.hash) document.getElementById(location.hash.slice(1))?.scrollIntoView({ behavior: 'instant' });
}

draw();
fetch(`${page.root}${page.usual}`).then((response) => (response.ok ? response.json() : Promise.reject(new Error(response.status)))).then((file) => { state.averages = new Averages(file); draw(); land(); }, () => {});
refresh();
setTimeout(() => { state.slow = !state.answered; draw(); }, 1500); // CBP can take many seconds: the picture of a usual hour until then.
setInterval(() => { if (document.visibilityState === 'visible') draw(); }, 30_000);
setInterval(() => { if (document.visibilityState === 'visible') refresh(); }, 2 * MINUTE);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { draw(); refresh(); } });
addEventListener('online', () => { state.asked = 0; refresh(); });
