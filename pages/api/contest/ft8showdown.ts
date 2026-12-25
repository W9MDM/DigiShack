import type { NextApiRequest, NextApiResponse } from "next";

import { sendJson } from "@/lib/api/respond";
import { authedRoute } from "@/lib/auth/guard";
import { prisma } from "@/lib/db/prisma";
import {
  deriveHoldings,
  parseState,
  serializeEvent,
  serializeHolding,
  weekStart,
  type ShowdownEvent,
  type ShowdownEventType,
  type ShowdownFeedResponse,
  type ShowdownLeader,
} from "@/lib/contest/ft8showdown";
import { fetchState } from "@/lib/contest/ft8showdown-tracker";

// The FT8 Showdown feed the bridge has been keeping, who holds what this week, and the
// leaderboard.
//
// HOLDINGS come from every tracked contact since Monday 00:00 UTC, not only the recent ones
// shown, because a station claimed on Tuesday is still held, and still stealable, on Sunday.
//
// THE LEADERBOARD is read from the site here, at most once a minute however many screens are
// open, because the tracker keeps contacts and the board is a total the site computes. A
// failed read keeps the last board rather than showing an empty one.
//
// VIEWER: it is a view of a public scoreboard and changes nothing about the station.

const SHOWN = 60;
const LEADERS_TTL_MS = 60_000;
let leaders: { at: number; list: ShowdownLeader[] } = { at: 0, list: [] };

async function currentLeaders(): Promise<ShowdownLeader[]> {
  if (Date.now() - leaders.at < LEADERS_TTL_MS) return leaders.list;
  try {
    const state = parseState(await fetchState());
    leaders = { at: Date.now(), list: state?.leaders ?? leaders.list };
  } catch {
    // Try again on the next minute rather than on every poll while the site is down.
    leaders = { at: Date.now(), list: leaders.list };
  }
  return leaders.list;
}

async function get(_req: NextApiRequest, res: NextApiResponse) {
  const now = new Date();
  const from = weekStart(now);
  const rows = await prisma.ft8sdEvent.findMany({
    where: { at: { gte: from } },
    orderBy: { at: "desc" },
    take: 20_000,
  });
  const events: ShowdownEvent[] = rows.map((r) => ({
    at: r.at,
    type: r.type as ShowdownEventType,
    station: r.station,
    contact: r.contact,
    band: r.band,
    mode: r.mode,
    points: r.points,
    victim: r.victim,
    stolen: r.stolen,
  }));

  const body: ShowdownFeedResponse = {
    week: from.toISOString().slice(0, 10),
    leaders: await currentLeaders(),
    activity: events.slice(0, SHOWN).map(serializeEvent),
    holdings: [...deriveHoldings(events, now).values()].map(serializeHolding),
    trackedSince: events.length > 0 ? events[events.length - 1]!.at.toISOString() : null,
    updatedAt: now.toISOString(),
  };
  sendJson(res, 200, body);
}

export default authedRoute({
  GET: { role: "VIEWER", handler: get },
});
