// Keeping the FT8 Showdown scoreboard feed, so Showdown mode knows who holds what this week.
//
// WHY A TABLE. The site's JSON carries only the last 25 contacts, and holdings last a whole
// week (Monday 00:00 UTC). The bridge restarts several times a day, so every contact goes in
// Ft8sdEvent and the holdings are replayed from there by /api/contest/ft8showdown. Nine days
// are kept: the current week plus enough of the last one to read across a Monday.
//
// CADENCE. Every 20 s while Showdown mode is on, every 120 s while it is off, so the week is
// still tracked when the switch is thrown. One request each time, identified as DigiShack,
// read-only: the same JSON every visitor's browser pulls. At today's rate (a few hundred
// contacts a week) 25 entries cover hours, so a poll missed here and there loses nothing.
//
// FIRE AND FORGET. This runs beside the radio and must never take it down. Every failure is
// caught; the first is logged and the rest are quiet until it recovers.

import { prisma } from "@/lib/db/prisma";
import { parseState, type ShowdownEvent } from "@/lib/contest/ft8showdown";

export const STATE_URL = "https://ft8showdown.com/api.php?action=state";

export const POLL_ACTIVE_MS = 20_000;
export const POLL_IDLE_MS = 120_000;
export const KEEP_MS = 9 * 24 * 3_600_000;
const FETCH_TIMEOUT_MS = 10_000;

/**
 * Honest, and it is accepted: the site sits behind ModSecurity, which refused a bare curl,
 * and answered this one. Measured 2026-12-25.
 */
export const USER_AGENT = "DigiShack (+https://github.com/W9MDM/DigiShack)";

export async function fetchState(): Promise<string> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(STATE_URL, {
      headers: { "user-agent": USER_AGENT, accept: "application/json" },
      cache: "no-store",
      signal: ctl.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(t);
  }
}

/** Store contacts. The unique key is the contact itself, so a re-read is skipped, not doubled. */
export async function recordEvents(events: ShowdownEvent[]): Promise<number> {
  if (events.length === 0) return 0;
  const r = await prisma.ft8sdEvent.createMany({
    data: events.map((e) => ({
      at: e.at,
      type: e.type,
      station: e.station,
      contact: e.contact,
      band: e.band,
      mode: e.mode,
      points: e.points,
      victim: e.victim,
      stolen: e.stolen,
    })),
    skipDuplicates: true,
  });
  return r.count;
}

export async function pollState(): Promise<{ seen: number; added: number }> {
  const state = parseState(await fetchState());
  if (!state) throw new Error("the scoreboard did not answer with JSON");
  return { seen: state.events.length, added: await recordEvents(state.events) };
}

export async function pruneEvents(now = new Date()): Promise<number> {
  const r = await prisma.ft8sdEvent.deleteMany({
    where: { at: { lt: new Date(now.getTime() - KEEP_MS) } },
  });
  return r.count;
}

export interface TrackerOptions {
  /** Is Showdown mode on? Read each tick, through the settings cache. */
  on: () => Promise<boolean>;
  log: (line: string) => void;
}

/**
 * Start polling. A timeout chain rather than an interval, so the cadence follows the switch
 * and a slow fetch cannot overlap the next one.
 */
export function startShowdownTracker(o: TrackerOptions): { stop(): void } {
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  let failing = false;
  let polls = 0;

  const tick = async () => {
    if (stopped) return;
    let delay = POLL_IDLE_MS;
    try {
      delay = (await o.on()) ? POLL_ACTIVE_MS : POLL_IDLE_MS;
      const r = await pollState();
      polls++;
      if (failing) {
        failing = false;
        o.log(`[ft8sd] scoreboard is back (${r.added} new of ${r.seen})`);
      } else if (polls === 1) {
        o.log(`[ft8sd] tracking the FT8 Showdown scoreboard: ${r.added} new of ${r.seen}, every ${delay / 1000} s`);
      }
      if (polls % 30 === 0) await pruneEvents();
    } catch (err) {
      if (!failing) {
        failing = true;
        o.log(`[ft8sd] scoreboard failed: ${err instanceof Error ? err.message : err} - will keep trying quietly`);
      }
    }
    if (!stopped) timer = setTimeout(() => void tick(), delay);
  };

  timer = setTimeout(() => void tick(), 5_000);
  return {
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
  };
}
