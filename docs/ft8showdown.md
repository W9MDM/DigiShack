# FT8 Showdown

[ft8showdown.com](https://ft8showdown.com/) is a weekly league for FT8, FT4 and FT2. Players
claim and steal stations; scores reset every Monday 00:00 UTC, and divisions carry over.
DigiShack plays it with one switch, **Showdown mode**, which ranks the decode list by what
each station is worth there and reports every logged contact to the site's relay.

The site's published rules (rules.php and policies.php, read 2026-12-24) say nothing about
automated operation either way. They forbid manipulated, fabricated or flooded submissions,
and the administrator judges by "contact patterns". Showdown mode leaves the auto operator
as it is: turning it on does not start or stop anything on the air.

## Showdown mode

The switch is on the decodes page next to **UDP**, and under Settings → Spotting & broadcast →
FT8 Showdown. Operators switch it; everyone sees it. While it is on:

- **The decode list is ranked by points** on the band and mode the station is on:
  **30** (flame) to steal a station another player holds this week, **10** to claim one
  nobody holds, **0** for one we already hold.
- **Every logged contact is sent to the Showdown relay**, as the two datagrams WSJT-X sends
  when a contact is logged: QSOLogged (type 5) and LoggedADIF (type 12). The site's setup is
  "put our address in WSJT-X's Reporting settings and log a QSO", and WSJT-X then sends both;
  which one the relay reads is not published.
- **The panel above the decodes** shows the week's leaderboard, our place in it, how many
  stations we hold, and the contacts the bridge has tracked, with a Call or Steal button on
  any station we can hear right now.

The relay address is not built in. Enter the one the site publishes under its setup steps
in **Showdown relay address**; the port defaults to the published 2235.

### What the relay is told

The datagram's station id and the ADIF program id say **DigiShack** unless they are set.
The site's rules forbid manipulating submitted fields, and nothing it publishes says the
relay filters on the program name. If it turns out to ignore anything but WSJT-X, that is
the **UDP station id** setting, and the panel under the settings shows exactly what is sent.

## The rules the score follows

From rules.php:

- Claim **+10**: a station no other player holds for this week, band and mode.
- Steal **+30**: a station another player holds on the same band and mode. The holding
  moves, and the player it was taken from loses a random 1 to 30 points (never below 0).
- A duplicate earns **0**. There is no penalty.
- FT8, FT4 and FT2 are separate: a holding is per worked callsign, band and mode.

## What the points column can and cannot know

The site publishes `api.php?action=state`, the JSON its own scoreboard polls, and it carries
only the **last 25 contacts**. The bridge reads it every 20 s while Showdown mode is on and
every 2 minutes while it is off, and keeps every contact for nine days (`Ft8sdEvent`). The
holdings are replayed from that.

A steal is **two rows** in that feed, at the same second: the thief's (+30, naming the victim,
`stolen: 1`) and the victim's own row for the same station, band and mode, with their loss as
negative points. `stolen` is only a flag. The parser folds the loss into its steal, so the
activity list reads "STOLE W1XYZ from K9WANT (-23)" once, and the victim is never shown
working a station they just lost. The bridge also folds any loss row already stored when it
starts, so an update that migrates before it restarts the bridge cannot leave them behind.

A station claimed **before the tracker first saw it** reads as unclaimed (10) when working
it would really be a steal (30). Once the tracker has run since a Monday, and the bridge has
not been down long enough for 25 contacts to pass it by, the week is complete and the column
is exact.

The leaderboard is read from the same JSON by the web tier, at most once a minute however
many screens are open.

## Reference

- `lib/contest/ft8showdown.ts`: parsing, the week, holdings, the score.
- `lib/contest/ft8showdown-tracker.ts`: the bridge's poller.
- `pages/api/contest/ft8showdown.ts`: what the decodes page reads.
- `lib/logging/adif-udp.ts`: the broadcast.
- `scripts/check-ft8showdown.ts`: the assertions.
