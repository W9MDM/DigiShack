// FT8 Showdown (ft8showdown.com): what a contact is worth, and who holds what this week.
//
// THE GAME, from ft8showdown.com/rules.php as read on 2026-12-24:
//
//   * A CLAIM is worth +10: working a station nobody holds for this competition week, band
//     and mode.
//   * A STEAL is worth +30: working a station another player holds on the same band and
//     mode. The holding moves to you, and the player it was taken from loses a random 1 to
//     30 points (never below zero).
//   * Working a station you already hold earns nothing: "Duplicate uploads earn 0 extra
//     points." There is no penalty, unlike a game that charges for duplicates.
//   * A week runs from Monday 00:00 UTC to the next Monday. Holdings and scores reset;
//     divisions carry over.
//   * FT8, FT4 and FT2 are separate games: a holding is keyed by the worked callsign, the
//     band and the mode.
//
// WHAT THE SITE PUBLISHES. `api.php?action=state` is the JSON its own scoreboard polls: the
// week, the leaders, and the LAST 25 rows (UTC time, player, station worked, band, mode,
// points, and on a steal whom it was taken from; the victim's loss is a row of its own, see
// parseState). Only 25, so the bridge polls it and keeps every
// contact in Ft8sdEvent (ft8showdown-tracker.ts), and the holdings are replayed from that.
//
// WHAT IT CANNOT KNOW. A holding claimed before the tracker first saw it. Such a station
// reads as unclaimed, +10, when working it would really be a +30 steal. Once the tracker has
// run since a Monday, and the bridge has not been down long enough for 25 contacts to pass
// it by, the week is complete and the numbers are exact. Said here so the column is not
// taken for more than it is.
//
// This file is pure: parsing and arithmetic, no network and no database.

/** What a claim and a steal are worth to the player who makes them. */
export const CLAIM_POINTS = 10;
export const STEAL_POINTS = 30;

export type ShowdownEventType = "claim" | "steal" | "dupe";

export interface ShowdownEvent {
  /** When the site recorded it. Their timestamps are UTC with no zone suffix. */
  at: Date;
  type: ShowdownEventType;
  /** The player who made the contact. */
  station: string;
  /** The station they worked. */
  contact: string;
  /** DigiShack spelling: "20M". */
  band: string;
  /** FT8 | FT4 | FT2. */
  mode: string;
  /** What the player earned: 10 for a claim, 30 for a steal, 0 for a duplicate. */
  points: number;
  /** On a steal, the player who lost the holding. */
  victim: string | null;
  /**
   * On a steal, how much the victim lost (their random 1 to 30), read from the victim's own
   * row (see parseState). Null when that row was not in the same read.
   */
  stolen: number | null;
}

export interface ShowdownEventJson extends Omit<ShowdownEvent, "at"> {
  at: string;
}

export interface ShowdownLeader {
  call: string;
  qsos: number;
  points: number;
  steals: number;
  division: string;
}

/** What the scoreboard JSON says, parsed. */
export interface ShowdownState {
  /** The week as the site names it: its Monday, "2026-12-21". */
  week: string | null;
  leaders: ShowdownLeader[];
  events: ShowdownEvent[];
  qsoCount: number | null;
  operatorCount: number | null;
}

/** Who holds a station on a band and mode this week. */
export interface Holding {
  contact: string;
  band: string;
  mode: string;
  holder: string;
  at: Date;
}

export interface HoldingJson extends Omit<Holding, "at"> {
  at: string;
}

/** What /api/contest/ft8showdown answers. */
export interface ShowdownFeedResponse {
  week: string;
  leaders: ShowdownLeader[];
  /** Recent contacts, newest first. */
  activity: ShowdownEventJson[];
  holdings: HoldingJson[];
  /** The oldest contact the tracker has for this week, or null when it has none yet. */
  trackedSince: string | null;
  updatedAt: string;
}

/** Monday 00:00 UTC of the week `at` falls in: when the site's week starts. */
export function weekStart(at: Date): Date {
  const day = at.getUTCDay(); // Sunday 0 .. Saturday 6
  const back = (day + 6) % 7; // days since Monday
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate() - back));
}

/**
 * "2026-12-25T00:59:54" and "2026-12-24 06:28:00" are both UTC. Checked against the clock on
 * 2026-12-25: the newest entry read 00:59:54 at 01:06 UTC. Null for anything else.
 */
export function parseShowdownTime(raw: unknown): Date | null {
  if (typeof raw !== "string") return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(raw.trim());
  if (!m) return null;
  const d = new Date(
    Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])),
  );
  return Number.isNaN(d.getTime()) ? null : d;
}

const callsign = (raw: unknown): string => String(raw ?? "").trim().toUpperCase();
const int = (raw: unknown): number | null =>
  typeof raw === "number" && Number.isFinite(raw) ? Math.round(raw) : null;

/** "20m" -> "20M", which is how every band in this project is spelled. */
export function normaliseBand(raw: unknown): string {
  return String(raw ?? "").trim().toUpperCase();
}

/**
 * The scoreboard JSON. Malformed entries are skipped rather than thrown: it is somebody
 * else's file, and one bad entry must not cost the good ones. Null when it is not JSON at all.
 */
export function parseState(text: string): ShowdownState | null {
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!j || typeof j !== "object") return null;

  type Row = Omit<ShowdownEvent, "type" | "stolen">;
  const rows: Row[] = [];
  for (const a of Array.isArray(j.activity) ? (j.activity as Record<string, unknown>[]) : []) {
    const at = parseShowdownTime(a.time);
    const station = callsign(a.call);
    const contact = callsign(a.dx);
    const band = normaliseBand(a.band);
    const mode = String(a.mode ?? "").trim().toUpperCase();
    const points = int(a.points);
    if (!at || !station || !contact || !band || !mode || points === null) continue;
    rows.push({ at, station, contact, band, mode, points, victim: callsign(a.previous) || null });
  }

  // A STEAL ARRIVES AS TWO ROWS, read from the live feed on 2026-12-25: the thief's (+30,
  // `previous` naming the victim, `stolen: 1`) and, at the same second, the victim's own row
  // for the same station, band and mode, carrying their loss as NEGATIVE points and no
  // `previous`. `stolen` is a flag, not the amount; 1.294.0 took it for the amount and showed
  // every steal as "(-1)", with the loss beside it as if the victim had worked the station.
  // The loss is folded into its steal here, and a loss row is never a contact of its own.
  const key = (call: string, r: Row) => `${r.at.getTime()}|${call}|${r.contact}|${r.band}|${r.mode}`;
  const stealFor = new Set(rows.filter((r) => r.victim).map((r) => key(r.victim!, r)));
  const loss = new Map<string, Row>();
  for (const r of rows) if (!r.victim && stealFor.has(key(r.station, r))) loss.set(key(r.station, r), r);

  const events: ShowdownEvent[] = [];
  for (const r of rows) {
    if (!r.victim && (loss.get(key(r.station, r)) === r || r.points < 0)) continue;
    const lost = r.victim ? loss.get(key(r.victim, r)) : undefined;
    events.push({
      ...r,
      type: r.victim ? "steal" : r.points > 0 ? "claim" : "dupe",
      // Never below zero, so a victim already at 0 loses nothing and their row says 0.
      stolen: lost ? Math.max(0, -lost.points) : null,
    });
  }

  const leaders: ShowdownLeader[] = [];
  for (const l of Array.isArray(j.leaders) ? (j.leaders as Record<string, unknown>[]) : []) {
    const call = callsign(l.call);
    if (!call) continue;
    leaders.push({
      call,
      qsos: int(l.qsos) ?? 0,
      points: int(l.points) ?? 0,
      steals: int(l.steals) ?? 0,
      division: String(l.division ?? ""),
    });
  }

  return {
    week: typeof j.week === "string" ? j.week : null,
    leaders,
    events,
    qsoCount: int(j.qso_count),
    operatorCount: int(j.operator_count),
  };
}

export function holdKey(contact: string, band: string, mode: string): string {
  return `${contact.toUpperCase()}|${band.toUpperCase()}|${mode.toUpperCase()}`;
}

/**
 * Who holds what this week. Replayed oldest first, so the last player to work a station on a
 * band and mode holds it. A duplicate moves nothing: it was already theirs.
 */
export function deriveHoldings(events: ShowdownEvent[], now: Date): Map<string, Holding> {
  const from = weekStart(now).getTime();
  const out = new Map<string, Holding>();
  const week = events.filter((e) => e.at.getTime() >= from).sort((a, b) => a.at.getTime() - b.at.getTime());
  for (const e of week) {
    if (e.type === "dupe") continue;
    out.set(holdKey(e.contact, e.band, e.mode), {
      contact: e.contact,
      band: e.band,
      mode: e.mode,
      holder: e.station,
      at: e.at,
    });
  }
  return out;
}

export interface ShowdownScore {
  /** What working them now would earn: 30, 10 or 0. */
  points: number;
  kind: "steal" | "claim" | "held";
  /** On a steal, whose holding it takes. */
  from: string | null;
  /** Why, for a tooltip. */
  reasons: string[];
}

/**
 * What one station is worth to us on this band and mode, given who holds it.
 *
 * `holder` is whoever the tracked feed says holds them this week, or null when nobody does
 * as far as the tracker has seen (see the top of this file for what that cannot know).
 */
export function scoreShowdown(holder: string | null, myCall: string | null): ShowdownScore {
  const me = (myCall ?? "").toUpperCase();
  if (holder && me && holder.toUpperCase() === me) {
    return { points: 0, kind: "held", from: null, reasons: ["you hold them this week: 0"] };
  }
  if (holder) {
    return {
      points: STEAL_POINTS,
      kind: "steal",
      from: holder,
      reasons: [`STEAL from ${holder} +${STEAL_POINTS}`, `${holder} loses 1 to 30`],
    };
  }
  return {
    points: CLAIM_POINTS,
    kind: "claim",
    from: null,
    reasons: [`unclaimed this week +${CLAIM_POINTS}`],
  };
}

/**
 * Best first: steals, then claims, then stations we already hold. Stable, so equal scores
 * keep the order they came in (newest decode first on this page).
 */
export function rankByShowdown<T>(items: T[], score: (item: T) => ShowdownScore | undefined): T[] {
  return items
    .map((item, i) => ({ item, i, p: score(item)?.points ?? -1 }))
    .sort((a, b) => b.p - a.p || a.i - b.i)
    .map((r) => r.item);
}

export function serializeEvent(e: ShowdownEvent): ShowdownEventJson {
  return { ...e, at: e.at.toISOString() };
}

export function serializeHolding(h: Holding): HoldingJson {
  return { ...h, at: h.at.toISOString() };
}
