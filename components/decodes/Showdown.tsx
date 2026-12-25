// FT8 Showdown on the Digital page: where the week stands, and the contacts the bridge has
// tracked (who worked whom, every steal), which is what the points column is scored from.

import { useState } from "react";

import { CallChip } from "@/components/decodes/controls";
import type { DecodeEvent } from "@/components/decodes/types";
import { Button } from "@/components/ui/primitives";
import type { ShowdownFeedResponse, ShowdownScore } from "@/lib/contest/ft8showdown";
import { formatUtcTime } from "@/lib/time";
import { cn } from "@/lib/utils";

export function ShowdownFeed({
  feed,
  myCall,
  heardNow,
  scores,
  onCall,
}: {
  feed: ShowdownFeedResponse | null;
  myCall: string | null;
  /** The latest decode per callsign from the last two minutes, upper-case keys. */
  heardNow: Map<string, DecodeEvent>;
  scores: Map<string, ShowdownScore>;
  onCall: (d: DecodeEvent) => void;
}) {
  // On a phone the list is not a scroll box inside the scrolling page: it shows the latest
  // few and grows on request. From `sm` up it is a fixed-height scroll box.
  const [phoneShown, setPhoneShown] = useState(PHONE_FIRST);
  const total = feed?.activity.length ?? 0;
  const rank = feed && myCall ? feed.leaders.findIndex((l) => l.call === myCall) : -1;
  const mine = rank >= 0 ? feed!.leaders[rank]! : null;
  const held = feed && myCall ? feed.holdings.filter((h) => h.holder === myCall).length : 0;

  return (
    <section className="border border-line rounded-md bg-surface shadow-panel overflow-hidden">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 px-3 py-1.5 bg-surface-2 text-xs">
        <h2 className="font-medium text-fg">FT8 Showdown{feed ? `, week of ${feed.week}` : ""}</h2>
        <span className="text-fg-subtle tnum">
          {!feed
            ? "loading…"
            : mine
              ? `${myCall} #${rank + 1}: ${mine.points} pts, ${mine.qsos} QSOs, ${mine.steals} steals · holding ${held}`
              : `${feed.holdings.length} stations held this week`}
        </span>
      </div>
      {feed && feed.leaders.length > 0 && (
        <div className="flex flex-wrap gap-x-3 gap-y-0.5 px-3 py-1 border-b border-line text-xs tnum text-fg-muted">
          {feed.leaders.slice(0, 6).map((l, i) => (
            <span key={l.call} className={cn(l.call === myCall && "text-fg font-semibold")}>
              {i + 1}. {l.call} {l.points}
            </span>
          ))}
        </div>
      )}
      <div className="sm:max-h-44 sm:overflow-y-auto divide-y divide-line text-xs font-mono">
        {feed && feed.activity.length === 0 && (
          <p className="px-3 py-2 text-fg-muted font-sans">
            Nothing tracked this week yet. The bridge reads the scoreboard every 20 s while
            Showdown mode is on, and every 2 minutes while it is off.
          </p>
        )}
        {feed?.activity.map((e, i) => {
          // A station we can hear right now gets a Call, labelled with what it is worth on
          // OUR band and mode; one we already hold is worth nothing and says so.
          const heard = heardNow.get(e.contact);
          const sc = scores.get(e.contact);
          return (
            <div
              key={`${e.at}|${e.station}|${e.contact}|${e.band}|${e.mode}`}
              className={cn(
                "px-3 py-0.5 flex flex-wrap items-center gap-x-2",
                e.type === "steal" && "text-warn",
                i >= phoneShown && "max-sm:hidden",
              )}
            >
              <span className="text-fg-subtle tnum">
                <span className="sm:hidden">{shortTime(e.at)}</span>
                <span className="max-sm:hidden">{formatUtcTime(e.at)}</span>
              </span>
              <span>
                {e.station === myCall ? <strong>{e.station}</strong> : e.station}
                {e.type === "steal" ? " STOLE " : " → "}
                {heard ? <strong>{e.contact}</strong> : e.contact}
                {e.victim && (
                  <>
                    {" from "}
                    {e.victim === myCall ? <strong>YOU</strong> : e.victim}
                    {e.stolen ? ` (-${e.stolen})` : ""}
                  </>
                )}
              </span>
              <span aria-hidden="true" className="h-0 basis-full sm:hidden" />
              <span className="text-fg-subtle">
                {e.band} {e.mode}
              </span>
              <span className="ml-auto tnum">{e.points > 0 ? `+${e.points}` : e.points}</span>
              {heard && sc && (
                sc.kind === "held" ? (
                  <span
                    className="text-fg-subtle text-[0.85em] uppercase tracking-wide"
                    title="You hold them on this band and mode this week: working them again earns nothing."
                  >
                    yours
                  </span>
                ) : (
                  <CallChip
                    tone={sc.kind === "steal" ? "warn" : "neutral"}
                    title={
                      `Call ${e.contact} now: heard ${formatUtcTime(heard.timestamp)} at ` +
                      `${heard.freqOffset} Hz, ${heard.snr} dB.` +
                      (sc.from ? ` Takes the holding from ${sc.from}.` : "")
                    }
                    onClick={() => onCall(heard)}
                  >
                    {sc.kind === "steal" ? "Steal" : "Call"} {sc.points}
                  </CallChip>
                )
              )}
            </div>
          );
        })}
      </div>
      {total > PHONE_FIRST && (
        <div
          className={cn(
            "flex items-center gap-2 px-3 py-1.5 text-xs sm:hidden",
            phoneShown >= total && "border-t border-line",
          )}
        >
          {phoneShown < total && (
            <Button size="sm" variant="ghost" onClick={() => setPhoneShown((n) => n + PHONE_STEP)}>
              {`Show ${Math.min(PHONE_STEP, total - phoneShown)} more`}
            </Button>
          )}
          {phoneShown > PHONE_FIRST && (
            <Button size="sm" variant="ghost" onClick={() => setPhoneShown(PHONE_FIRST)}>
              Show fewer
            </Button>
          )}
          <span className="ml-auto text-fg-subtle tnum">
            {Math.min(phoneShown, total)} of {total}
          </span>
        </div>
      )}
    </section>
  );
}

/** Events a phone shows before "Show more", and how many each press adds. */
const PHONE_FIRST = 5;
const PHONE_STEP = 20;

/** "21:23Z": the feed's times to the minute, for the phone's narrower line. */
function shortTime(at: Parameters<typeof formatUtcTime>[0]): string {
  const full = formatUtcTime(at);
  return full.length >= 5 ? `${full.slice(0, 5)}Z` : full;
}
