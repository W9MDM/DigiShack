/* eslint-disable no-console */
// Assertions on FT8 Showdown: reading its scoreboard, who holds what, what a contact is worth,
// and the datagrams the relay is sent.
// Run: npm run check:ft8showdown
//
// THE FIXTURE IS THE REAL SHAPE. Field names and types are what api.php?action=state sent on
// 2026-12-25 (week, leaders, activity with time/call/dx/band/mode/points/stolen/previous,
// qso_count, operator_count). The callsigns are placeholders, not the players who were in it:
// every real call in this repository is a real person on a public page. If the site changes
// shape this will not notice; the tracker logs its first failure, and the fixture should then
// be rebuilt from what it sends.

import { readFileSync } from "node:fs";

import {
  CLAIM_POINTS,
  STEAL_POINTS,
  deriveHoldings,
  holdKey,
  parseShowdownTime,
  parseState,
  rankByShowdown,
  scoreShowdown,
  weekStart,
  type ShowdownEvent,
} from "../lib/contest/ft8showdown";
import { qsoLoggedDatagram } from "../lib/logging/adif-udp";
import { decodePacket, WsjtxType } from "../lib/wsjtx/protocol";

let failed = 0;
function ok(cond: boolean, what: string, extra?: unknown): void {
  if (cond) {
    console.log(`  ok    ${what}`);
  } else {
    failed++;
    console.log(`  FAIL  ${what}`, extra ?? "");
  }
}
function eq(a: unknown, b: unknown, what: string): void {
  ok(Object.is(a, b), what, `expected ${String(b)}, got ${String(a)}`);
}

const ME = "KC9QRS";

const STATE = JSON.stringify({
  week: "2026-12-21",
  leaders: [
    { call: "K9WANT", qsos: 154, points: 1526, steals: 3, division: "Bronze" },
    { call: "K1DUP", qsos: 93, points: 1075, steals: 8, division: "Rookie" },
  ],
  activity: [
    { time: "2026-12-25T00:59:54", call: "K9WANT", dx: "K1ABC", band: "40m", mode: "FT4", points: 10, stolen: 0, previous: null },
    // A steal as the site sends it: the victim's loss row, then the thief's, the same second.
    { time: "2026-12-24T22:33:16", call: "K9WANT", dx: "W1XYZ", band: "20m", mode: "FT4", points: -23, stolen: 0, previous: null },
    { time: "2026-12-24T22:33:16", call: "K1DUP", dx: "W1XYZ", band: "20m", mode: "FT4", points: 30, stolen: 1, previous: "K9WANT" },
    { time: "2026-12-24T22:00:00", call: "K9WANT", dx: "W1XYZ", band: "20m", mode: "FT4", points: 10, stolen: 0, previous: null },
    { time: "2026-12-24T21:00:00", call: ME, dx: "N0ONE", band: "20m", mode: "FT8", points: 10, stolen: 0, previous: null },
    { time: "not a time", call: "K9WANT", dx: "N0ONE", band: "20m", mode: "FT8", points: 10 },
    { time: "2026-12-24T20:00:00", call: "", dx: "N0ONE", band: "20m", mode: "FT8", points: 10 },
  ],
  qso_count: 294,
  operator_count: 6,
});

// ---------------------------------------------------------------------------
console.log("the week starts Monday 00:00 UTC");
// ---------------------------------------------------------------------------
{
  const iso = (d: Date) => d.toISOString();
  eq(iso(weekStart(new Date("2026-12-25T01:06:00Z"))), "2026-12-21T00:00:00.000Z", "a Friday is in the week of Monday the 21st");
  eq(iso(weekStart(new Date("2026-12-21T00:00:00Z"))), "2026-12-21T00:00:00.000Z", "Monday 00:00 is the first instant of its own week");
  eq(iso(weekStart(new Date("2026-12-20T23:59:59Z"))), "2026-12-14T00:00:00.000Z", "Sunday 23:59 is the last week's");
  eq(iso(weekStart(new Date("2027-01-01T12:00:00Z"))), "2026-12-28T00:00:00.000Z", "and a week runs across New Year");
}

// ---------------------------------------------------------------------------
console.log("the scoreboard JSON parses, and a bad entry costs only itself");
// ---------------------------------------------------------------------------
{
  eq(parseShowdownTime("2026-12-25T00:59:54")?.toISOString(), "2026-12-25T00:59:54.000Z", "a T-separated time is UTC");
  eq(parseShowdownTime("2026-12-24 06:28:00")?.toISOString(), "2026-12-24T06:28:00.000Z", "and so is the space-separated one the records use");
  eq(parseShowdownTime("yesterday"), null, "anything else is null, not a guess");
  eq(parseState("<html>Not Acceptable!</html>"), null, "a ModSecurity refusal page is not a scoreboard");

  const st = parseState(STATE)!;
  eq(st.week, "2026-12-21", "the week");
  eq(st.leaders.length, 2, "both leaders");
  eq(st.leaders[0]!.points, 1526, "with their points");
  eq(st.events.length, 4, "four contacts: the loss row belongs to its steal, the bad time and the empty call are skipped");
  const steal = st.events.find((e) => e.type === "steal")!;
  ok(steal !== undefined, "a contact with a previous holder is a steal");
  eq(steal.victim, "K9WANT", "taken from whoever held it");
  eq(steal.stolen, 23, "for what the victim lost, read from their own row: `stolen: 1` is only a flag");
  ok(!st.events.some((e) => e.points < 0), "no loss row survives as a contact");
  ok(
    !st.events.some((e) => e.station === "K9WANT" && e.at.getTime() === steal.at.getTime()),
    "the victim is not shown working the station they lost",
  );

  const T = "2026-12-24T23:00:00";
  const thief = { time: T, call: "K1DUP", dx: "W1XYZ", band: "20m", mode: "FT8", points: 30, stolen: 1, previous: "K9WANT" };
  const lossOf = (points: number) => ({ time: T, call: "K9WANT", dx: "W1XYZ", band: "20m", mode: "FT8", points, stolen: 0, previous: null });
  const read = (activity: unknown[]) => parseState(JSON.stringify({ activity }))!.events;
  eq(read([thief, lossOf(-7)])[0]?.stolen, 7, "the pair is matched by what it is, not by which comes first");
  eq(read([thief])[0]?.stolen, null, "a steal whose loss row was not in the read has an unknown amount, not 1");
  const atZero = read([lossOf(0), thief]);
  eq(atZero.length, 1, "a victim already at zero sends a 0 row, and it is still not a duplicate");
  eq(atZero[0]?.stolen, 0, "they lost nothing");
  eq(read([lossOf(-7)]).length, 0, "a loss row on its own is nobody's contact");
  eq(steal.band, "20M", "bands are spelled the DigiShack way");
  eq(st.events[0]!.type, "claim", "a contact with no previous holder is a claim");
  eq(st.events[0]!.victim, null, "and names no victim");
  const dupe = parseState(
    JSON.stringify({ activity: [{ time: "2026-12-24T10:00:00", call: ME, dx: "N0ONE", band: "20m", mode: "FT8", points: 0, previous: null }] }),
  )!.events[0]!;
  eq(dupe.type, "dupe", "a contact worth 0 with no victim is a duplicate");
}

// ---------------------------------------------------------------------------
console.log("the last player to work a station on a band and mode holds it for the week");
// ---------------------------------------------------------------------------
{
  const now = new Date("2026-12-25T01:06:00Z");
  const events = parseState(STATE)!.events;
  const lastWeek: ShowdownEvent = {
    at: new Date("2026-12-20T23:00:00Z"),
    type: "claim",
    station: "K1DUP",
    contact: "K1ABC",
    band: "40M",
    mode: "FT8",
    points: 10,
    victim: null,
    stolen: null,
  };
  const dupeByThief: ShowdownEvent = { ...events[1]!, at: new Date("2026-12-24T23:00:00Z"), type: "dupe", station: "K9WANT", points: 0, victim: null };
  const h = deriveHoldings([...events, lastWeek, dupeByThief], now);
  eq(h.get(holdKey("W1XYZ", "20M", "FT4"))?.holder, "K1DUP", "the steal moved the holding, whatever order they arrive in");
  eq(h.get(holdKey("N0ONE", "20M", "FT8"))?.holder, ME, "our own claim is ours");
  eq(h.get(holdKey("K1ABC", "40M", "FT8")), undefined, "a claim from last week holds nothing now");
  eq(h.get(holdKey("K1ABC", "40M", "FT4"))?.holder, "K9WANT", "FT4 is its own game, separate from FT8");
  eq(h.get(holdKey("W1XYZ", "20M", "FT4"))?.holder, "K1DUP", "and a later duplicate does not move a holding");
}

// ---------------------------------------------------------------------------
console.log("what a contact is worth, and the order the list is ranked in");
// ---------------------------------------------------------------------------
{
  eq(scoreShowdown("K9WANT", ME).points, STEAL_POINTS, "another player's holding is a steal");
  eq(scoreShowdown("K9WANT", ME).from, "K9WANT", "and says whose");
  eq(scoreShowdown(null, ME).points, CLAIM_POINTS, "nobody's holding is a claim");
  eq(scoreShowdown(ME, ME).points, 0, "our own holding earns nothing");
  eq(scoreShowdown("kc9qrs", ME).kind, "held", "whatever case either callsign is in");
  eq(scoreShowdown("K9WANT", null).kind, "steal", "with no callsign of our own known, a holding is still somebody else's");

  const items = ["held", "none", "claim", "steal", "claim2"];
  const sc = {
    held: scoreShowdown(ME, ME),
    claim: scoreShowdown(null, ME),
    steal: scoreShowdown("K9WANT", ME),
    claim2: scoreShowdown(null, ME),
  } as Record<string, ReturnType<typeof scoreShowdown>>;
  eq(rankByShowdown(items, (i) => sc[i]).join(","), "steal,claim,claim2,held,none", "steals first, claims in arrival order, then held, then unscored");
}

// ---------------------------------------------------------------------------
console.log("the relay gets the binary record WSJT-X sends beside the ADIF one");
// ---------------------------------------------------------------------------
{
  const row = {
    callsign: "K1ABC",
    band: "20M",
    mode: "FT4",
    freqHz: BigInt(14_081_500),
    startTime: new Date("2026-12-25T01:00:00Z"),
    endTime: new Date("2026-12-25T01:00:45Z"),
    rstSent: "-10",
    rstRcvd: "-12",
    gridSquare: "FN42",
    txPowerW: 50,
    name: null,
    sigRefs: [],
    myGridSquare: null,
    station: { callsign: ME, grid: "EN61" },
    operator: null,
  } as unknown as Parameters<typeof qsoLoggedDatagram>[0];
  const d = decodePacket(qsoLoggedDatagram(row, { id: "DigiShack", comment: "" }));
  ok(d.ok, "it decodes with the same decoder that reads WSJT-X", d);
  if (d.ok && d.message.type === WsjtxType.QSOLogged) {
    const m = d.message;
    eq(m.id, "DigiShack", "it says it is DigiShack");
    eq(m.dxCall, "K1ABC", "the station worked");
    eq(m.mode, "FT4", "the mode as WSJT-X names it, not ADIF's MFSK");
    eq(m.myCall, ME, "our callsign, which is who the site scores");
    eq(m.myGrid, "EN61", "our grid, for the distance board");
    eq(m.dxGrid, "FN42", "theirs");
    eq(m.txFrequency, 14_081_500, "the frequency in Hz");
    eq(m.dateTimeOn?.toISOString(), "2026-12-25T01:00:00.000Z", "time on");
    eq(m.dateTimeOff?.toISOString(), "2026-12-25T01:00:45.000Z", "time off");
  } else {
    ok(false, "and it is a QSOLogged message", d);
  }
}

// ---------------------------------------------------------------------------
console.log("the switch and its settings");
// ---------------------------------------------------------------------------
{
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { SETTINGS, SETTING_GROUPS } = require("../lib/settings/registry") as {
    SETTINGS: { key: string; group: string; default?: string }[];
    SETTING_GROUPS: { id: string }[];
  };
  const def = (key: string) => SETTINGS.find((s) => s.key === key);
  eq(def("sd.enabled")?.default, "false", "Showdown mode defaults to OFF");
  eq(def("sd.port")?.default, "2235", "the port defaults to the one ft8showdown.com publishes");
  eq(def("sd.host")?.default, "", "no address is built in: the operator enters the one the site publishes");
  ok(SETTING_GROUPS.some((g) => g.id === "ft8showdown"), "the group exists");
  ok(!SETTINGS.some((s) => s.key.startsWith("br.")), "and the retired mode's settings are gone");

  // THE MODE IT REPLACED SWITCHED AUTO OFF, because that contest banned automation. This one
  // does not, and the operator chose to run automated: neither switch path may stop auto.
  for (const f of ["pages/api/digital/broadcast.ts", "pages/api/settings/index.ts"]) {
    ok(!/stopAutomation\(/.test(readFileSync(f, "utf8")), `${f} does not turn the auto operator off`);
  }

  // A deploy migrates before it restarts the bridge, and the old bridge stores loss rows again
  // in between (measured, 1.294.2). The tracker repairs them before it polls for the first time.
  const tracker = readFileSync("lib/contest/ft8showdown-tracker.ts", "utf8");
  const tick = tracker.slice(tracker.indexOf("const tick = async"));
  ok(
    tick.indexOf("await foldStoredLosses()") >= 0 && tick.indexOf("await foldStoredLosses()") < tick.indexOf("await pollState()"),
    "the tracker folds stored loss rows before its first poll",
  );
  ok(
    /SET s\.stolen = GREATEST\(0, -l\.points\)\s+WHERE s\.type = 'steal'`/.test(tracker),
    "and takes the amount from the loss row wherever there is one: the old bridge stores the flag, 1",
  );
}

if (failed > 0) {
  console.log(`\n${failed} ft8showdown assertion(s) FAILED`);
  process.exit(1);
}
console.log("\nall ft8showdown assertions passed");
