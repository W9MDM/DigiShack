import { Fragment, useEffect, useMemo, useState } from "react";

import { Checkbox } from "@/components/log/Checkbox";
import { Notice } from "@/components/log/Notice";
import { ResendQslButton } from "@/components/qsl/ResendQslButton";
import {
  Badge,
  Button,
  ErrorBanner,
  Field,
  Input,
  Select,
  Textarea,
} from "@/components/ui/primitives";
import { formatRefList, parseRefList } from "@/lib/pota/ref-list";
import { utcDayStart } from "@/lib/pota/activation";
import { ApiError, apiGet } from "@/lib/client/api";
import {
  BAND_NAMES,
  COMMON_BANDS,
  formatFreqMHz,
  freqToBand,
  parseFreqToHz,
} from "@/lib/ham/bands";
import { LOGGABLE_MODES, defaultRst } from "@/lib/ham/modes";
import { formatUtc, fromUtcInputValue, toUtcInputValue, utcNowInputValue } from "@/lib/time";
import type { DupeCheckResponse, Qso, Station } from "@/lib/types";
import { cn } from "@/lib/utils";

export interface QsoFormValues {
  callsign: string;
  freqMHz: string;
  band: string;
  mode: string;
  startTime: string; // UTC "YYYY-MM-DDTHH:mm"
  endTime: string;
  rstSent: string;
  rstRcvd: string;
  gridSquare: string;
  name: string;
  qth: string;
  dxcc: string;
  state: string;
  cqZone: string;
  iota: string;
  sig: string;
  sigInfo: string;
  /** ADIF MY_SIG — the programme WE are activating. Belongs to the SESSION. */
  mySig: string;
  /** ADIF MY_SIG_INFO — the reference WE are activating. Belongs to the SESSION. */
  mySigInfo: string;
  /** ADIF MY_GRIDSQUARE — where WE are. Blank means the station's grid. SESSION. */
  myGridSquare: string;
  continent: string;
  notes: string;
  stationId: string;
  operatorId: string;
  qslSent: string;
  qslRcvd: string;
  lotwSent: boolean;
  lotwRcvd: boolean;
  qrzSent: boolean;
  qrzRcvd: boolean;
  eqslSent: boolean;
  emailQslSent: boolean;
  eqslRcvd: boolean;
}

export function emptyValues(): QsoFormValues {
  return {
    callsign: "",
    freqMHz: "",
    band: "",
    mode: "FT8",
    startTime: utcNowInputValue(),
    endTime: "",
    rstSent: defaultRst("FT8"),
    rstRcvd: defaultRst("FT8"),
    gridSquare: "",
    name: "",
    qth: "",
    dxcc: "",
    state: "",
    cqZone: "",
    iota: "",
    sig: "",
    sigInfo: "",
    mySig: "",
    mySigInfo: "",
    myGridSquare: "",
    continent: "",
    notes: "",
    stationId: "",
    operatorId: "",
    qslSent: "NONE",
    qslRcvd: "NONE",
    lotwSent: false,
    lotwRcvd: false,
    qrzSent: false,
    qrzRcvd: false,
    eqslSent: false,
    emailQslSent: false,
    eqslRcvd: false,
  };
}

export function valuesFromQso(qso: Qso): QsoFormValues {
  return {
    callsign: qso.callsign,
    freqMHz: formatFreqMHz(qso.freqHz),
    band: qso.band,
    mode: qso.mode,
    startTime: toUtcInputValue(qso.startTime),
    endTime: toUtcInputValue(qso.endTime),
    rstSent: qso.rstSent ?? "",
    rstRcvd: qso.rstRcvd ?? "",
    gridSquare: qso.gridSquare ?? "",
    name: qso.name ?? "",
    qth: qso.qth ?? "",
    dxcc: qso.dxcc === null ? "" : String(qso.dxcc),
    state: qso.state ?? "",
    cqZone: qso.cqZone === null ? "" : String(qso.cqZone),
    iota: qso.iota ?? "",
    sig: qso.sig ?? "",
    sigInfo: formatRefList(
      qso.sigRefs?.length
        ? [...qso.sigRefs]
            .sort((a, b) => Number(b.primary) - Number(a.primary))
            .map((r) => r.sigInfo)
        : qso.sigInfo
          ? [qso.sigInfo]
          : [],
    ),
    mySig: qso.mySig ?? "",
    mySigInfo: qso.mySigInfo ?? "",
    myGridSquare: qso.myGridSquare ?? "",
    continent: qso.continent ?? "",
    notes: qso.notes ?? "",
    stationId: qso.stationId,
    operatorId: qso.operatorId ?? "",
    qslSent: qso.qslSent,
    qslRcvd: qso.qslRcvd,
    lotwSent: qso.lotwSent,
    lotwRcvd: qso.lotwRcvd,
    qrzSent: qso.qrzSent,
    qrzRcvd: qso.qrzRcvd,
    eqslSent: qso.eqslSent,
    emailQslSent: qso.emailQslSent,
    eqslRcvd: qso.eqslRcvd,
  };
}

/** Turn form strings into the JSON body the API expects. */
export function toRequestBody(v: QsoFormValues) {
  const freqHz = parseFreqToHz(v.freqMHz);
  const start = fromUtcInputValue(v.startTime);
  const end = fromUtcInputValue(v.endTime);

  return {
    callsign: v.callsign.trim().toUpperCase(),
    freqHz: freqHz ?? 0, // 0 fails validation server-side with a clear message
    band: v.band || undefined,
    mode: v.mode,
    startTime: start ? start.toISOString() : "",
    endTime: end ? end.toISOString() : null,
    rstSent: v.rstSent.trim() || null,
    rstRcvd: v.rstRcvd.trim() || null,
    gridSquare: v.gridSquare.trim() || null,
    // Not upper-cased: it is a person's name and a place, and both get printed.
    name: v.name.trim() || null,
    qth: v.qth.trim() || null,
    dxcc: v.dxcc.trim() === "" ? null : Number(v.dxcc),
    state: v.state.trim() || null,
    cqZone: v.cqZone.trim() === "" ? null : Number(v.cqZone),
    iota: v.iota.trim() || null,
    sig: v.sig.trim() || null,
    // The field holds a list; the primary is its first entry.
    sigRefs: parseRefList(v.sigInfo),
    sigInfo: parseRefList(v.sigInfo)[0] ?? null,
    // OUR OWN activation. One reference, not a list — an n-fer activation is one POTA
    // upload per reference rather than one record carrying several, so `parseRefList` is
    // deliberately not used here.
    mySig: v.mySig.trim().toUpperCase() || null,
    mySigInfo: v.mySigInfo.trim().toUpperCase() || null,
    myGridSquare: v.myGridSquare.trim().toUpperCase() || null,
    continent: v.continent.trim() || null,
    notes: v.notes.trim() || null,
    stationId: v.stationId,
    operatorId: v.operatorId || null,
    qslSent: v.qslSent,
    qslRcvd: v.qslRcvd,
    lotwSent: v.lotwSent,
    lotwRcvd: v.lotwRcvd,
    qrzSent: v.qrzSent,
    qrzRcvd: v.qrzRcvd,
    eqslSent: v.eqslSent,
    emailQslSent: v.emailQslSent,
    eqslRcvd: v.eqslRcvd,
  };
}

// ---------------------------------------------------------------------------
// Draft persistence
// ---------------------------------------------------------------------------
//
// THE FAULT THIS EXISTS FOR. A contact typed into this form lived in React state and
// nowhere else, and nothing in the tree wrote to localStorage, IndexedDB or a
// background sync queue — a sweep for all four returned zero hits. `public/sw.js`
// deliberately declines to intercept anything that is not a GET (`isLive()` returns
// true for every mutation, and the fetch handler returns without `respondWith`), which
// is the right call for a radio — a cached or replayed mutation is worse than a failed
// one — but it means `POST /api/qsos` has no offline path whatsoever.
//
// So on a tethered phone halfway up a hill, the sequence was: tap Log QSO, `apiPost`
// throws `ApiError(0, "Failed to fetch")`, the red banner renders at the TOP of a
// 21-field form the operator has already scrolled past, and the visible result is
// "nothing happened". Then ANY of switching apps (Android discards the tab), tapping a
// manifest shortcut, hitting back, or the phone locking unmounts the component and the
// contact is gone. Not recoverable: the other operator is 800 miles away and off the
// air.
//
// The fix needs no service worker and no API change. The form is a few hundred bytes of
// strings; localStorage holds it across a tab discard, a reload and a browser restart.
//
// WHAT WAS REJECTED. IndexedDB — the extra asynchrony buys durability this does not
// need for one in-progress contact, and an async read cannot run before the first
// paint. A background sync queue — that is a real offline log, and it needs conflict
// rules, a queue UI and a service worker that is allowed to replay mutations; none of
// that should be smuggled in under a bug fix.
//
// A KNOWN LIMIT, stated rather than hidden: there is ONE draft per origin, not one per
// tab. Two tabs on /qsos/new overwrite each other. That is deliberate — a per-tab key
// would be unreadable by the new tab Android opens after discarding the old one, which is
// the exact case this exists for — and it is the wrong trade only for someone logging two
// contacts side by side in two tabs on a desktop, where the network is not the problem
// this solves. UNVERIFIED on a real handset: the tab-discard behaviour here is reasoned
// from the reported symptom, not measured on the phone that reported it.

/** Namespaced and versioned: `parseDraft` refuses a payload written by another shape. */
export const QSO_DRAFT_KEY = "digishack:qso-draft:v1";

/**
 * Bumped only when a stored draft can no longer be read into the current
 * `QsoFormValues`. A draft carrying the wrong number is DISCARDED, never guessed at —
 * a half-restored contact with a plausible-looking wrong frequency is worse than an
 * empty form, because the empty form is obviously empty.
 */
export const QSO_DRAFT_VERSION = 1;

export interface QsoDraft {
  v: number;
  /** ISO-8601, so the page can say when the restored contact was last touched. */
  savedAt: string;
  /** The idempotency key this contact will be submitted under. See `newClientId`. */
  clientId: string;
  values: QsoFormValues;
}

/**
 * The fields that belong to the OPERATING SESSION rather than to one contact.
 *
 * The same distinction `pages/qsos/new.tsx` already makes when it clears the form after
 * a save: station, operator, frequency, band and mode carry to the next contact because
 * they describe where you are sitting, and everything else does not. Here it decides
 * whether there is a contact in progress at all — a form holding nothing but "14.074,
 * 20M, FT8, my station" is a form nobody has started typing into yet, and persisting
 * that would put a draft on disk every time this page was opened.
 *
 * `startTime` is in this list for a second reason: it is `utcNowInputValue()`, so it
 * differs from a freshly built `emptyValues()` within a second of mounting and would
 * make every untouched form look edited.
 */
export const SESSION_FIELDS: readonly string[] = [
  "stationId",
  "operatorId",
  "freqMHz",
  "band",
  "mode",
  "startTime",
  // OUR OWN activation. "I am at US-4567" is set once and is true for every contact of
  // the sitting — the same kind of fact as the station and the band, and emphatically
  // not the same kind as a signal report.
  //
  // Listed here for the reason the list exists at all: without it, a form holding
  // nothing but "I am activating US-4567" would count as a contact in progress, and
  // merely arriving at the page with an activation set would put a draft on disk and
  // then offer it back as an unlogged contact.
  "mySig",
  "mySigInfo",
  "myGridSquare",
];

/**
 * The fields that CARRY to the next contact after a save.
 *
 * Nearly `SESSION_FIELDS`, and the one difference is deliberate: `startTime` is a session
 * field for the purpose of deciding whether a form has been typed into, and is NOT
 * carried — the next contact happens at the next contact's time, and inheriting the last
 * one would backdate every QSO of a run to whenever the run began.
 */
const CARRIED_FIELDS = [
  "stationId",
  "operatorId",
  "freqMHz",
  "band",
  "mode",
  "mySig",
  "mySigInfo",
  "myGridSquare",
] as const satisfies readonly (keyof QsoFormValues)[];

/**
 * Clear the contact, keep the sitting. The behaviour that makes this usable during a run.
 *
 * ONE DEFINITION, used by the post-save reset and by discarding a recovered draft. It was
 * two copies of a field list, which is the shape where a field added to one and not the
 * other produces a logger that quietly forgets the park on every fortieth contact and
 * nowhere else.
 *
 * WHAT IS NOT CARRIED, and this is the load-bearing half: `rstSent` and `rstRcvd`. Station,
 * band, mode and the activation describe where the operator is sitting; a signal report
 * describes one contact, and inheriting the last one is how a log quietly fills with wrong
 * numbers. They fall back to the mode's default via `emptyValues()`.
 */
export function carrySession(v: QsoFormValues): QsoFormValues {
  const next = emptyValues();
  for (const key of CARRIED_FIELDS) next[key] = v[key];
  return next;
}

/**
 * Is there a contact in progress worth keeping?
 *
 * Used in both directions, and that symmetry is the point: a draft is written only when
 * this is true, and a stored draft is restored only into a form for which it is false.
 * So a restore can never overwrite something the operator has already typed.
 */
export function hasContactContent(v: QsoFormValues): boolean {
  const empty = emptyValues();
  for (const key of Object.keys(empty) as (keyof QsoFormValues)[]) {
    if (SESSION_FIELDS.includes(key)) continue;
    // The reports default from the CURRENT mode, not from the mode `emptyValues()`
    // happens to start on. Switching FT8 -> SSB rewrites both to "59", and treating
    // that as typed content would put a draft on disk for an untouched form.
    const def =
      key === "rstSent" || key === "rstRcvd" ? defaultRst(v.mode) : empty[key];
    if (v[key] !== def) return true;
  }
  return false;
}

/** Encode a draft. Pure and round-trippable — `parseDraft(serialiseDraft(x))` yields x. */
export function serialiseDraft(
  values: QsoFormValues,
  clientId: string,
  savedAt: Date = new Date(),
): string {
  const draft: QsoDraft = {
    v: QSO_DRAFT_VERSION,
    savedAt: savedAt.toISOString(),
    clientId,
    values,
  };
  return JSON.stringify(draft);
}

/**
 * Decode a stored draft. NEVER THROWS, for any input.
 *
 * This reads a string that a previous release of this application wrote, that a browser
 * extension may have mangled, or that somebody typed into devtools. Every one of those
 * has to end as `null` and an empty form, because the alternative — an exception inside
 * the mount effect — takes the whole logging page down at exactly the moment the
 * operator is trying to recover a contact from it.
 *
 * Unknown keys are dropped and missing keys fall back to `emptyValues()`, so a draft
 * written before a field existed still restores everything it does carry. Keys whose
 * stored type disagrees with the current shape (a string where a boolean belongs) are
 * dropped rather than coerced: `Boolean("false")` is `true`, and a coercion like that
 * would silently flip a QSL flag.
 */
export function parseDraft(raw: string | null | undefined): QsoDraft | null {
  if (!raw) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;

  // Typed as unknown fields rather than as `Partial<QsoDraft>`: this came out of
  // storage, so claiming its members already have their declared types is the assumption
  // that makes a decoder throw.
  const d = parsed as {
    v?: unknown;
    savedAt?: unknown;
    clientId?: unknown;
    values?: unknown;
  };
  if (d.v !== QSO_DRAFT_VERSION) return null;
  if (!d.values || typeof d.values !== "object" || Array.isArray(d.values)) return null;

  const stored = d.values as Record<string, unknown>;
  const values = emptyValues();
  const out = values as unknown as Record<string, unknown>;
  for (const key of Object.keys(values) as (keyof QsoFormValues)[]) {
    const got = stored[key];
    if (typeof got === typeof values[key]) out[key] = got;
  }

  return {
    v: QSO_DRAFT_VERSION,
    savedAt: typeof d.savedAt === "string" ? d.savedAt : "",
    // Empty rather than minted here, so this function stays pure and its round trip is
    // testable. `readDraft` mints one when storage handed back a draft without a usable
    // key.
    clientId: isClientIdShape(d.clientId) ? d.clientId : "",
    values,
  };
}

/**
 * A client id we are willing to submit under.
 *
 * Checked on the way OUT of storage as well as in, because the stored value reaches the
 * server as an idempotency key: a mangled one is either rejected there or — worse —
 * collides with another contact's key and returns somebody else's QSO.
 */
export function isClientIdShape(v: unknown): v is string {
  return typeof v === "string" && /^[A-Za-z0-9._:-]{8,64}$/.test(v);
}

/**
 * A per-contact idempotency key, sent with the QSO and stored on it under a unique
 * index so that a retry or a double tap cannot log the contact twice.
 *
 * THREE RUNGS, and the middle one is the one that matters here. `crypto.randomUUID`
 * exists only in a SECURE CONTEXT, and this application is routinely reached over plain
 * http on a LAN address — `http://192.0.2.1:3100` — where it is undefined.
 * `crypto.getRandomValues` carries no such requirement and is present on http, so that
 * is the working path for the deployment this project actually has. UNVERIFIED on the
 * phone in question: reasoned from the specification, not measured on that handset.
 *
 * The last rung is `Math.random`, which is NOT cryptographically random and is not
 * claimed to be. It does not need to be: this value is never a secret, it only has to
 * be unique among one operator's contacts, and the clock is folded in so that two draws
 * within the same millisecond are the only case relying on `Math.random` alone. It
 * exists so a browser with no Web Crypto at all still gets idempotency rather than an
 * exception on the logging page.
 */
export function newClientId(): string {
  const c: Crypto | undefined =
    typeof globalThis === "undefined" ? undefined : globalThis.crypto;

  try {
    if (c && typeof c.randomUUID === "function") return c.randomUUID();
  } catch {
    // Some embedded browsers expose the name and throw on the call.
  }

  const bytes = new Uint8Array(16);
  let filled = false;
  try {
    if (c && typeof c.getRandomValues === "function") {
      c.getRandomValues(bytes);
      filled = true;
    }
  } catch {
    // Fall through to the last rung.
  }

  if (!filled) {
    for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
    // Fold the wall clock into the leading bytes, so a collision needs two draws inside
    // one millisecond rather than merely two unlucky `Math.random` sequences.
    let t = Date.now();
    for (let i = 5; i >= 0; i--) {
      bytes[i] = (bytes[i]! ^ (t & 0xff)) & 0xff;
      t = Math.floor(t / 256);
    }
  }

  // UUID v4 version and variant nibbles, so all three rungs produce one shape and the
  // column holds one kind of value.
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;

  const hex: string[] = [];
  for (let i = 0; i < 16; i++) hex.push(bytes[i]!.toString(16).padStart(2, "0"));
  return [
    hex.slice(0, 4).join(""),
    hex.slice(4, 6).join(""),
    hex.slice(6, 8).join(""),
    hex.slice(8, 10).join(""),
    hex.slice(10, 16).join(""),
  ].join("-");
}

// localStorage itself throws, and not only in exotic setups: Safari's private mode
// historically threw on every `setItem`, Firefox throws on `getItem` when site data is
// blocked for the origin, and any browser throws `QuotaExceededError` on a full store.
// The logging page has to survive all of it, so every access below is wrapped and every
// failure degrades to "no draft" rather than to an exception.

function storage(): Storage | null {
  try {
    if (typeof window === "undefined") return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

/** The stored draft, or null. `clientId` on the result is always usable. */
export function readDraft(): QsoDraft | null {
  const s = storage();
  if (!s) return null;

  let raw: string | null;
  try {
    raw = s.getItem(QSO_DRAFT_KEY);
  } catch {
    return null;
  }

  const draft = parseDraft(raw);
  if (!draft) {
    // A draft we cannot read is a draft that will never be read. Drop it so it stops
    // being handed to `parseDraft` on every mount for the life of the browser profile.
    if (raw !== null) clearDraft();
    return null;
  }

  // A draft written before this field existed, or one whose key did not survive
  // storage. Mint a fresh one rather than submitting without a key: no key means no
  // protection against the double tap this whole mechanism exists to stop.
  return draft.clientId ? draft : { ...draft, clientId: newClientId() };
}

/**
 * Persist a draft. Returns whether it actually landed.
 *
 * The return value is load-bearing and not decoration. `pages/qsos/new.tsx` tells the
 * operator their contact is safe, and it is only entitled to say that when this
 * returned true. A browser with site data blocked has to be told the truth — the
 * contact is held in the page and nowhere else — rather than reassured.
 */
export function writeDraft(values: QsoFormValues, clientId: string): boolean {
  const s = storage();
  if (!s) return false;
  try {
    s.setItem(QSO_DRAFT_KEY, serialiseDraft(values, clientId));
    return true;
  } catch {
    return false;
  }
}

export function clearDraft(): void {
  const s = storage();
  if (!s) return;
  try {
    s.removeItem(QSO_DRAFT_KEY);
  } catch {
    // Nothing useful to do, and nothing depends on it having worked: a draft that
    // outlives its contact is caught on the next submit by the idempotency key.
  }
}

// ---------------------------------------------------------------------------
// The activation session
// ---------------------------------------------------------------------------
//
// "I am activating US-4567" is set once and inherited by every contact of the sitting.
// The draft above cannot carry it, and the reason is structural rather than a matter of
// taste: THE DRAFT DIES WITH THE CONTACT. It is cleared on every successful save, and it
// has to be — a draft that outlived its save would be offered back as an unlogged
// contact and logged twice. An activation has to outlive forty saves.
//
// So this is a second key, and NOT a second storage layer. It goes through the same
// `storage()` above, which is the piece that survives Safari's private mode, Firefox
// with site data blocked and a full quota. Every access below is wrapped for the same
// reasons written out there, and every failure degrades to "no activation" rather than
// to an exception on the logging page.
//
// STORED SEPARATELY FROM THE FORM, not derived from it, so the reference survives the
// case this exists for: Android discards the tab mid-activation, the operator reopens
// the app, and the form comes back empty. An empty form with the activation still set is
// ready for the next caller; an empty form without it silently logs the rest of the
// activation as ordinary contacts, and nothing about the page would look wrong.

/** Namespaced and versioned, like the draft key, and read the same way. */
export const ACTIVATION_KEY = "digishack:activation:v1";

/** Bumped only when a stored session can no longer be read. A mismatch is DISCARDED. */
export const ACTIVATION_VERSION = 1;

export interface ActivationSession {
  v: number;
  /** ADIF MY_SIG — "POTA". */
  sig: string;
  /** ADIF MY_SIG_INFO — "US-4567". Empty is not a session; see `writeActivation`. */
  ref: string;
  /** ADIF MY_GRIDSQUARE. Empty means the station's grid was right. */
  grid: string;
  /** ISO-8601, so the page can say since when. */
  startedAt: string;
}

/** Encode a session. Pure and round-trippable. */
export function serialiseActivation(s: ActivationSession): string {
  return JSON.stringify({ ...s, v: ACTIVATION_VERSION });
}

/**
 * Decode a stored session. NEVER THROWS, for any input — same contract as `parseDraft`,
 * and for the same reason: this runs inside a mount effect on the logging page.
 *
 * A session without a reference is not a session. `mySig` and `myGridSquare` are
 * meaningless on their own — a programme name with no park, or a grid that is simply the
 * operator's location — and treating either as an activation would light the counter for
 * an activation of nothing.
 */
export function parseActivation(raw: string | null | undefined): ActivationSession | null {
  if (!raw) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;

  const d = parsed as { v?: unknown; sig?: unknown; ref?: unknown; grid?: unknown; startedAt?: unknown };
  if (d.v !== ACTIVATION_VERSION) return null;

  const ref = typeof d.ref === "string" ? d.ref.trim().toUpperCase() : "";
  if (!ref) return null;

  return {
    v: ACTIVATION_VERSION,
    // Defaulted rather than rejected: a session that lost its programme name is still an
    // activation of a park, and POTA is what every reference in this application means
    // unless something says otherwise.
    sig: typeof d.sig === "string" && d.sig.trim() ? d.sig.trim().toUpperCase() : "POTA",
    ref,
    grid: typeof d.grid === "string" ? d.grid.trim().toUpperCase() : "",
    startedAt: typeof d.startedAt === "string" ? d.startedAt : "",
  };
}

/** The stored activation, or null. */
export function readActivation(): ActivationSession | null {
  const s = storage();
  if (!s) return null;

  let raw: string | null;
  try {
    raw = s.getItem(ACTIVATION_KEY);
  } catch {
    return null;
  }

  const session = parseActivation(raw);
  // A session we cannot read is one that will never be read. Drop it rather than hand it
  // to `parseActivation` on every mount for the life of the profile.
  if (!session && raw !== null) clearActivation();
  return session;
}

/**
 * Persist an activation. Returns whether it landed.
 *
 * An empty reference CLEARS rather than storing a blank, so "end the activation" and
 * "clear the field" are the same act and cannot leave a half-session behind that the
 * counter would then try to count.
 */
export function writeActivation(session: ActivationSession): boolean {
  const ref = session.ref.trim().toUpperCase();
  if (!ref) {
    clearActivation();
    return false;
  }
  const s = storage();
  if (!s) return false;
  try {
    s.setItem(ACTIVATION_KEY, serialiseActivation({ ...session, ref }));
    return true;
  } catch {
    return false;
  }
}

export function clearActivation(): void {
  const s = storage();
  if (!s) return;
  try {
    s.removeItem(ACTIVATION_KEY);
  } catch {
    // Degrades to a stale activation being offered on the next visit, which the banner
    // on /qsos/new names explicitly and offers a way out of.
  }
}

/** The session a form's values describe, or null when no reference is set. */
export function activationFromValues(
  v: QsoFormValues,
  startedAt: Date = new Date(),
): ActivationSession | null {
  const ref = v.mySigInfo.trim().toUpperCase();
  if (!ref) return null;
  return {
    v: ACTIVATION_VERSION,
    sig: v.mySig.trim().toUpperCase() || "POTA",
    ref,
    grid: v.myGridSquare.trim().toUpperCase(),
    startedAt: startedAt.toISOString(),
  };
}

/** Put a stored session back into a form. */
export function applyActivation(
  v: QsoFormValues,
  session: ActivationSession | null,
): QsoFormValues {
  if (!session) return { ...v, mySig: "", mySigInfo: "", myGridSquare: "" };
  return { ...v, mySig: session.sig, mySigInfo: session.ref, myGridSquare: session.grid };
}

/**
 * What to say when the save never reached the server.
 *
 * `ApiError(0, ...)` is the sentinel for "the request did not arrive", and the message
 * behind it is `Failed to fetch` — true, useless, and it reads as data loss. The
 * operator's question is not what the browser called the failure, it is whether the
 * contact still exists. So the answer leads with that, and it is derived from what
 * `writeDraft` actually returned rather than assumed.
 */
export function draftFailureMessage(cause: string, kept: boolean): string {
  const head = `Not logged — the server was not reached (${cause}).`;
  return kept
    ? `${head} The contact is held on this device: it survives closing the tab, switching apps and locking the phone. Tap Retry when you have signal — logging it twice is safe, it cannot be duplicated.`
    : `${head} This browser is blocking site storage, so the contact is held only in this page — do not close it. Tap Retry when you have signal.`;
}

const QSL_STATUSES = ["NONE", "REQUESTED", "SENT", "CONFIRMED"] as const;
const QSL_STATUS_LABEL: Record<(typeof QSL_STATUSES)[number], string> = {
  NONE: "None",
  REQUESTED: "Requested",
  SENT: "Sent",
  CONFIRMED: "Confirmed",
};

/**
 * Where each API field-error key lives on the form, so the summary beside the submit
 * button can name the field and jump to it. A key missing here is still shown, as text:
 * an error the form has no field for used to be dropped on the floor entirely.
 */
const FIELD_TARGETS: Record<string, { id: string; label: string }> = {
  callsign: { id: "callsign", label: "Callsign" },
  name: { id: "name", label: "Name" },
  qth: { id: "qth", label: "QTH" },
  rstSent: { id: "rstSent", label: "RST sent" },
  rstRcvd: { id: "rstRcvd", label: "RST rcvd" },
  startTime: { id: "startTime", label: "Start (UTC)" },
  endTime: { id: "endTime", label: "End (UTC)" },
  freqHz: { id: "freq", label: "Frequency" },
  band: { id: "band", label: "Band" },
  mode: { id: "mode", label: "Mode" },
  sig: { id: "sig", label: "Their activity" },
  sigInfo: { id: "sigInfo", label: "Their references" },
  sigRefs: { id: "sigInfo", label: "Their references" },
  gridSquare: { id: "grid", label: "Grid square" },
  state: { id: "state", label: "State" },
  dxcc: { id: "dxcc", label: "DXCC" },
  cqZone: { id: "cqZone", label: "CQ zone" },
  continent: { id: "continent", label: "Continent" },
  iota: { id: "iota", label: "IOTA" },
  mySig: { id: "mySig", label: "My activity" },
  mySigInfo: { id: "mySigInfo", label: "My reference" },
  myGridSquare: { id: "myGridSquare", label: "My grid" },
  stationId: { id: "stationId", label: "My station" },
  operatorId: { id: "operatorId", label: "Operator" },
  qslSent: { id: "qslSent", label: "Paper card sent" },
  qslRcvd: { id: "qslRcvd", label: "Paper card received" },
  notes: { id: "notes", label: "Notes" },
};

function focusField(id: string): void {
  const el = document.getElementById(id);
  if (!el) return;
  el.scrollIntoView({ block: "center" });
  el.focus({ preventScroll: true });
}

// Field grids query the FORM's width, not the viewport's: the same form is full-width on
// /qsos/new and two-thirds of the page on a contact. Two columns on a phone, four from a
// 36rem form, and the time row goes to eight from 72rem.
const GRID = "grid grid-cols-2 gap-x-3 gap-y-4 @xl:grid-cols-4 @xl:gap-x-4";

// Full width below a 36rem form, one column of four above it. For the fields whose label or
// hint is a sentence: at half a phone's width "Their references (SIG_INFO)" broke onto two
// lines and pushed its input below its neighbour's, a four-line hint stood beside a
// one-line one, and the station select cut its own callsign and grid short. The short
// pairs (RST, band and mode, state, zone) stay side by side, where they read as pairs.
const WIDE_ON_PHONE = "col-span-2 @xl:col-span-1";

function Group({
  id,
  title,
  className,
  titleClassName,
  children,
}: {
  id: string;
  title: string;
  className?: string;
  titleClassName?: string;
  children: React.ReactNode;
}) {
  return (
    <div role="group" aria-labelledby={id} className={cn("min-w-0", className)}>
      <h3 id={id} className={cn("mb-3 text-base text-fg-muted", titleClassName)}>
        {title}
      </h3>
      {children}
    </div>
  );
}

export interface QsoFormProps {
  values: QsoFormValues;
  onChange: (values: QsoFormValues) => void;
  stations: Station[];
  submitting: boolean;
  error: ApiError | null;
  onSubmit: () => void;
  submitLabel: string;
  /** Editing an existing QSO — enables the QSL/confirmation panel. */
  qsoId?: string;
  /**
   * Where the emailed card went, and when. From the QslEmail row rather than the QSO: the
   * flag says a card was emailed, this says to whom.
   */
  emailedTo?: string | null;
  emailedAt?: string | null;
  /** Rendered in the submit row, after the submit button. */
  secondaryAction?: React.ReactNode;
  /**
   * Rendered directly above the submit row — the network-failure notice and its Retry.
   * Beside the button that failed is the one place a phone user is certain to see it. The
   * wording lives in the page, because only the page knows whether the draft was written.
   */
  submitFooter?: React.ReactNode;
  /**
   * Below sm, pin the submit row to the bottom of the screen, its buttons at equal width.
   * For a form whose buttons and secondary action are all peers, as on /qsos/new; the edit
   * page's row holds a status line and Delete, which do not belong in a pinned bar.
   */
  stickySubmit?: boolean;
  /**
   * VIEWER role: show the QSO but allow no edits. Cosmetic only — the API
   * rejects the mutation regardless.
   */
  readOnly?: boolean;
}

interface DxccLookup {
  status: "found" | "not-found" | "no-entity" | "no-data";
  reason?: string;
  match?: {
    adif: number;
    name: string;
    deleted: boolean;
    continent: string | null;
    cqZone: number | null;
  };
}

export function QsoForm({
  values,
  onChange,
  stations,
  submitting,
  error,
  onSubmit,
  submitLabel,
  qsoId,
  emailedTo,
  emailedAt,
  secondaryAction,
  submitFooter,
  stickySubmit = false,
  readOnly = false,
}: QsoFormProps) {
  const [dupe, setDupe] = useState<DupeCheckResponse | null>(null);
  const [dxcc, setDxcc] = useState<DxccLookup | null>(null);

  const set = <K extends keyof QsoFormValues>(key: K, value: QsoFormValues[K]) =>
    onChange({ ...values, [key]: value });

  const station = stations.find((s) => s.id === values.stationId);
  const operators = station?.operators ?? [];

  // Band follows frequency: the frequency is the authoritative value, and a
  // band that disagrees with it is rejected by the API anyway.
  const derivedBand = useMemo(() => {
    const hz = parseFreqToHz(values.freqMHz);
    return hz === null ? null : freqToBand(hz);
  }, [values.freqMHz]);

  useEffect(() => {
    if (derivedBand && derivedBand !== values.band) {
      onChange({ ...values, band: derivedBand });
    }
    // Only react to a frequency change, not to every keystroke elsewhere.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [derivedBand]);

  // A NEW contact defaults to whoever is signed on at the radio (lib/operators/shift.ts), once
  // per station chosen: clearing the operator afterwards is the operator's choice and stands.
  const [shiftFilledFor, setShiftFilledFor] = useState<string | null>(null);
  useEffect(() => {
    if (qsoId || readOnly || !values.stationId || values.operatorId || shiftFilledFor === values.stationId) return;
    const stationId = values.stationId;
    setShiftFilledFor(stationId);
    let cancelled = false;
    fetch("/api/operators/current")
      .then((r) => (r.ok ? r.json() : null))
      .then((s: { operator: { id: string; stationId: string } | null } | null) => {
        if (cancelled || !s?.operator || s.operator.stationId !== stationId) return;
        if (!operators.some((o) => o.id === s.operator!.id)) return;
        onChange({ ...values, operatorId: s.operator.id });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
    // Only when the station changes; values are read at that moment.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [values.stationId, qsoId, readOnly]);

  const fieldErrors = (name: string) => error?.fieldErrors(name);

  async function checkDupe() {
    const call = values.callsign.trim().toUpperCase();
    if (!call || !values.band || !values.mode) {
      setDupe(null);
      return;
    }
    try {
      const params = new URLSearchParams({
        callsign: call,
        band: values.band,
        mode: values.mode,
      });
      // SCOPED TO THE ACTIVATION when there is one.
      //
      // THE FAULT. The check is all-time, so on a busy activation it fires on people
      // worked last year at another park on another continent. That is true and useless:
      // the badge ends up lit for a large share of callers, and a warning that is
      // usually on is a warning nobody reads — including on the one occasion it means
      // the caller is a repeat inside THIS activation, which is the only dupe an
      // activation cares about, because a second contact does not count toward the ten.
      //
      // The UTC day is the boundary, matching POTA's own, so this asks exactly the
      // question the counter beside it is answering. Still advisory: the catch below
      // swallows every failure, and nothing here can stop a save.
      if (values.mySigInfo.trim()) {
        params.set("since", utcDayStart(new Date()).toISOString());
      }
      if (qsoId) params.set("excludeId", qsoId);
      setDupe(await apiGet<DupeCheckResponse>(`/api/qsos/dupe-check?${params}`));
    } catch {
      // Advisory only — never block logging because the check failed.
      setDupe(null);
    }
  }

  /**
   * Resolve the DXCC entity for the entered callsign, as of the QSO date so a
   * backdated contact gets the entity that existed then.
   *
   * Only fills an EMPTY dxcc field — a value already there was either typed
   * deliberately or came from an import, and neither should be overwritten by a
   * prefix guess.
   */
  async function lookupDxcc() {
    const call = values.callsign.trim().toUpperCase();
    if (call.length < 3) {
      setDxcc(null);
      return;
    }
    try {
      const params = new URLSearchParams({ callsign: call });
      const when = fromUtcInputValue(values.startTime);
      if (when) params.set("at", when.toISOString());

      const result = await apiGet<DxccLookup>(`/api/dxcc/lookup?${params}`);
      setDxcc(result);

      // Fill each award field only when it's empty. cqZone and continent come
      // from the same lookup, and WAZ/WAC are unreachable without them.
      if (result.status === "found" && result.match) {
        const patch: Partial<QsoFormValues> = {};
        if (values.dxcc.trim() === "") patch.dxcc = String(result.match.adif);
        if (values.cqZone.trim() === "" && result.match.cqZone !== null) {
          patch.cqZone = String(result.match.cqZone);
        }
        if (values.continent.trim() === "" && result.match.continent) {
          patch.continent = result.match.continent;
        }
        if (Object.keys(patch).length > 0) onChange({ ...values, ...patch });
      }
    } catch {
      // Advisory, like the dupe check.
      setDxcc(null);
    }
  }

  async function onCallsignBlur() {
    await Promise.all([checkDupe(), lookupDxcc()]);
  }

  const problems = error?.details
    ? Object.entries(error.details).filter(([, msgs]) => msgs && msgs.length > 0)
    : [];
  const startErrors = fieldErrors("startTime");
  const refErrors = [...(fieldErrors("sigInfo") ?? []), ...(fieldErrors("sigRefs") ?? [])];

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit();
      }}
      className="@container"
    >
      <div className="grid gap-x-6 gap-y-7 @6xl:grid-cols-3">
        {/* `disabled` on a fieldset cascades to every control inside it, which is
            why this wraps the whole form rather than each input. */}
        <fieldset disabled={readOnly} className="contents">
          <Group id="qso-contact" title="Contact" className="@6xl:col-span-2">
            <div className={GRID}>
              <Field
                label="Callsign"
                htmlFor="callsign"
                required
                errors={fieldErrors("callsign")}
                className="col-span-2 @xl:col-span-1"
              >
                <Input
                  id="callsign"
                  value={values.callsign}
                  onChange={(e) => set("callsign", e.target.value.toUpperCase())}
                  onBlur={() => void onCallsignBlur()}
                  placeholder="W1AW"
                  autoComplete="off"
                  autoCapitalize="characters"
                  spellCheck={false}
                  className="font-display text-lg tracking-wide"
                />
              </Field>

              <Field
                label="Name"
                htmlFor="name"
                errors={fieldErrors("name")}
                hint="Their name — what a QSL card opens with"
                className="col-span-2 @xl:col-span-1"
              >
                <Input
                  id="name"
                  value={values.name}
                  onChange={(e) => set("name", e.target.value)}
                  placeholder="Matt"
                  autoComplete="off"
                />
              </Field>

              <Field
                label="QTH"
                htmlFor="qth"
                errors={fieldErrors("qth")}
                hint="Where they said they were, in their words"
                className="col-span-2"
              >
                <Input
                  id="qth"
                  value={values.qth}
                  onChange={(e) => set("qth", e.target.value)}
                  placeholder="Example County, Indiana"
                  autoComplete="off"
                />
              </Field>
            </div>

            {dupe?.duplicate && dupe.previous && (
              <Notice tone="warn" role="status" className="mt-3">
                <Badge tone="warn">Dupe</Badge>
                {/* Two findings, worded differently on purpose: a repeat inside this
                    activation does not count again; a contact from 2024 is only a note. */}
                <span>
                  {dupe.scope === "session"
                    ? `Already worked at this activation on ${values.band} ${values.mode} at ${formatUtc(dupe.previous.startTime)} — it will not count again, but logging it is fine.`
                    : `Already worked on ${values.band} ${values.mode} at ${formatUtc(dupe.previous.startTime)} — logging anyway is fine.`}
                </span>
              </Notice>
            )}
          </Group>

          <Group id="qso-reports" title="Reports">
            <div className={cn(GRID, "@6xl:grid-cols-2")}>
              <Field label="RST sent" htmlFor="rstSent" errors={fieldErrors("rstSent")}>
                <Input
                  id="rstSent"
                  value={values.rstSent}
                  onChange={(e) => set("rstSent", e.target.value)}
                  autoComplete="off"
                  className="tnum"
                />
              </Field>
              <Field label="RST rcvd" htmlFor="rstRcvd" errors={fieldErrors("rstRcvd")}>
                <Input
                  id="rstRcvd"
                  value={values.rstRcvd}
                  onChange={(e) => set("rstRcvd", e.target.value)}
                  autoComplete="off"
                  className="tnum"
                />
              </Field>
            </div>
          </Group>

          <Group id="qso-time" title="Time & frequency" className="@6xl:col-span-3">
            <div className={cn(GRID, "@6xl:grid-cols-8")}>
              <Field
                label="Start (UTC)"
                htmlFor="startTime"
                required
                errors={startErrors}
                className="col-span-2"
              >
                {/* Field describes its direct child, which here is the row, so the input
                    is pointed at the error itself. `min-w-0 flex-1` / `shrink-0` keep the
                    Now button whole at every width (1.219.0). */}
                <div className="flex gap-1.5">
                  <Input
                    id="startTime"
                    type="datetime-local"
                    value={values.startTime}
                    onChange={(e) => set("startTime", e.target.value)}
                    className="tnum min-w-0 flex-1"
                    aria-invalid={Boolean(startErrors)}
                    aria-describedby={startErrors ? "startTime-error" : undefined}
                  />
                  <Button className="shrink-0" onClick={() => set("startTime", utcNowInputValue())}>
                    Now
                  </Button>
                </div>
              </Field>

              <Field
                label="End (UTC)"
                htmlFor="endTime"
                errors={fieldErrors("endTime")}
                hint="Optional"
                className="col-span-2"
              >
                <Input
                  id="endTime"
                  type="datetime-local"
                  value={values.endTime}
                  onChange={(e) => set("endTime", e.target.value)}
                  className="tnum"
                />
              </Field>

              <Field
                label="Frequency (MHz)"
                htmlFor="freq"
                required
                errors={fieldErrors("freqHz")}
                hint={derivedBand ? `→ ${derivedBand}` : "e.g. 14.074"}
                className="col-span-2"
              >
                <Input
                  id="freq"
                  value={values.freqMHz}
                  onChange={(e) => set("freqMHz", e.target.value)}
                  placeholder="14.074"
                  inputMode="decimal"
                  autoComplete="off"
                  className="tnum"
                />
              </Field>

              <Field label="Band" htmlFor="band" required errors={fieldErrors("band")}>
                <Select id="band" value={values.band} onChange={(e) => set("band", e.target.value)}>
                  <option value="">—</option>
                  <optgroup label="Common">
                    {COMMON_BANDS.map((b) => (
                      <option key={b} value={b}>
                        {b}
                      </option>
                    ))}
                  </optgroup>
                  <optgroup label="All bands">
                    {BAND_NAMES.map((b) => (
                      <option key={b} value={b}>
                        {b}
                      </option>
                    ))}
                  </optgroup>
                </Select>
              </Field>

              <Field label="Mode" htmlFor="mode" required errors={fieldErrors("mode")}>
                <Select
                  id="mode"
                  value={values.mode}
                  onChange={(e) => {
                    const mode = e.target.value;
                    // Re-default the reports, but never overwrite something typed.
                    const wasDefault =
                      values.rstSent === defaultRst(values.mode) &&
                      values.rstRcvd === defaultRst(values.mode);
                    onChange({
                      ...values,
                      mode,
                      ...(wasDefault && {
                        rstSent: defaultRst(mode),
                        rstRcvd: defaultRst(mode),
                      }),
                    });
                  }}
                >
                  {LOGGABLE_MODES.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </Select>
              </Field>
            </div>
          </Group>

          {/* Their side and ours are stacked column for column — Their activity above My
              activity, Their references above My reference, Grid above My grid — because
              on a park-to-park contact all of them are set, and the pairs are most often
              confused with each other. */}
          <Group id="qso-location" title="Their location & awards" className="@6xl:col-span-3">
            <div className={GRID}>
              <Field
                label="Their activity (SIG)"
                htmlFor="sig"
                errors={fieldErrors("sig")}
                hint="POTA, SOTA, WWFF…"
                className={WIDE_ON_PHONE}
              >
                <Input
                  id="sig"
                  value={values.sig}
                  onChange={(e) => set("sig", e.target.value.toUpperCase())}
                  placeholder="POTA"
                  spellCheck={false}
                />
              </Field>

              <Field
                label="Their references (SIG_INFO)"
                htmlFor="sigInfo"
                errors={refErrors.length > 0 ? refErrors : undefined}
                hint="Comma-separate several parks; the first is the one ADIF exports."
                className={WIDE_ON_PHONE}
              >
                <Input
                  id="sigInfo"
                  value={values.sigInfo}
                  onChange={(e) => set("sigInfo", e.target.value.toUpperCase())}
                  placeholder="US-0765, US-2258"
                  spellCheck={false}
                  className="tnum"
                />
              </Field>

              <Field
                label="Grid square"
                htmlFor="grid"
                errors={fieldErrors("gridSquare")}
                hint="Maidenhead, e.g. EN61"
              >
                <Input
                  id="grid"
                  value={values.gridSquare}
                  onChange={(e) => set("gridSquare", e.target.value.toUpperCase())}
                  className="tnum"
                  spellCheck={false}
                  autoComplete="off"
                />
              </Field>

              <Field label="State" htmlFor="state" errors={fieldErrors("state")} hint="Needed for WAS">
                <Input
                  id="state"
                  value={values.state}
                  onChange={(e) => set("state", e.target.value.toUpperCase())}
                  placeholder="IN"
                  spellCheck={false}
                  autoComplete="off"
                />
              </Field>

              <Field
                label="DXCC"
                htmlFor="dxcc"
                errors={fieldErrors("dxcc")}
                hint={
                  dxcc?.status === "found" && dxcc.match
                    ? `${dxcc.match.name}${dxcc.match.continent ? ` · ${dxcc.match.continent}` : ""}${dxcc.match.deleted ? " · deleted entity" : ""}`
                    : dxcc?.status === "no-data"
                      ? "No DXCC data loaded — an admin can load cty.xml on the DXCC page"
                      : dxcc?.status === "no-entity"
                        ? "Maritime/aeronautical mobile — no entity applies"
                        : dxcc?.status === "not-found"
                          ? "No entity matches this callsign"
                          : "Entity code, filled from the callsign"
                }
              >
                <Input
                  id="dxcc"
                  value={values.dxcc}
                  onChange={(e) => set("dxcc", e.target.value.replace(/[^\d]/g, ""))}
                  inputMode="numeric"
                  className="tnum"
                />
              </Field>

              <Field label="CQ zone" htmlFor="cqZone" errors={fieldErrors("cqZone")} hint="Needed for WAZ">
                <Input
                  id="cqZone"
                  value={values.cqZone}
                  onChange={(e) => set("cqZone", e.target.value.replace(/[^\d]/g, ""))}
                  inputMode="numeric"
                  className="tnum"
                />
              </Field>

              <Field
                label="Continent"
                htmlFor="continent"
                errors={fieldErrors("continent")}
                hint="Needed for WAC"
              >
                <Select
                  id="continent"
                  value={values.continent}
                  onChange={(e) => set("continent", e.target.value)}
                >
                  <option value="">—</option>
                  {["NA", "SA", "EU", "AF", "AS", "OC", "AN"].map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </Select>
              </Field>

              <Field label="IOTA" htmlFor="iota" errors={fieldErrors("iota")} hint="e.g. NA-001">
                <Input
                  id="iota"
                  value={values.iota}
                  onChange={(e) => set("iota", e.target.value.toUpperCase())}
                  placeholder="NA-001"
                  spellCheck={false}
                  className="tnum"
                />
              </Field>
            </div>
          </Group>

          <Group id="qso-station" title="Your station" className="@6xl:col-span-3">
            <div className={GRID}>
              <Field
                label="My activity (MY_SIG)"
                htmlFor="mySig"
                errors={fieldErrors("mySig")}
                hint="The programme YOU are activating"
                className={WIDE_ON_PHONE}
              >
                <Input
                  id="mySig"
                  value={values.mySig}
                  onChange={(e) => set("mySig", e.target.value.toUpperCase())}
                  placeholder="POTA"
                  spellCheck={false}
                />
              </Field>

              <Field
                label="My reference (MY_SIG_INFO)"
                htmlFor="mySigInfo"
                errors={fieldErrors("mySigInfo")}
                hint="The park YOU are in. Carries to the next contact — set it once."
                className={WIDE_ON_PHONE}
              >
                <Input
                  id="mySigInfo"
                  value={values.mySigInfo}
                  onChange={(e) => {
                    const ref = e.target.value.toUpperCase();
                    // The programme comes along free. A park number with MY_SIG empty is a
                    // record POTA cannot read, and POTA is what a reference means here.
                    onChange({
                      ...values,
                      mySigInfo: ref,
                      mySig: values.mySig.trim() || (ref.trim() ? "POTA" : ""),
                    });
                  }}
                  placeholder="US-4567"
                  spellCheck={false}
                  className="tnum"
                />
              </Field>

              <Field
                label="My grid"
                htmlFor="myGridSquare"
                errors={fieldErrors("myGridSquare")}
                hint={
                  station
                    ? `Where YOU were. Blank exports the station's ${station.grid}.`
                    : "Where YOU were. Blank exports the station's grid."
                }
                className={WIDE_ON_PHONE}
              >
                <Input
                  id="myGridSquare"
                  value={values.myGridSquare}
                  onChange={(e) => set("myGridSquare", e.target.value.toUpperCase())}
                  placeholder={station?.grid ?? "EN61"}
                  spellCheck={false}
                  className="tnum"
                />
              </Field>

              <Field
                label="My station"
                htmlFor="stationId"
                required
                errors={fieldErrors("stationId")}
                className={WIDE_ON_PHONE}
              >
                <Select
                  id="stationId"
                  value={values.stationId}
                  onChange={(e) =>
                    // Changing station invalidates the selected operator.
                    onChange({ ...values, stationId: e.target.value, operatorId: "" })
                  }
                >
                  <option value="">—</option>
                  {stations.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.callsign} ({s.grid})
                    </option>
                  ))}
                </Select>
              </Field>

              <Field
                label="Operator"
                htmlFor="operatorId"
                errors={fieldErrors("operatorId")}
                hint={
                  values.stationId && operators.length === 0
                    ? "No operators on this station yet"
                    : "Optional"
                }
                className={WIDE_ON_PHONE}
              >
                <Select
                  id="operatorId"
                  value={values.operatorId}
                  onChange={(e) => set("operatorId", e.target.value)}
                  disabled={!values.stationId || operators.length === 0}
                >
                  <option value="">—</option>
                  {operators.map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.callsign} — {o.name}
                    </option>
                  ))}
                </Select>
              </Field>
            </div>
          </Group>

          <Group
            id="qso-qsl"
            title={qsoId ? "QSL & notes" : "Notes"}
            className="@6xl:col-span-3"
            // On a new contact the group holds one field, also labelled "Notes": on a phone
            // the heading over it is a wasted line that reads as a stutter. Still there for
            // a screen reader, which names the group by it.
            titleClassName={qsoId ? undefined : "max-sm:sr-only"}
          >
            {/* QSL state is only meaningful once the contact exists. */}
            {qsoId && (
              <div className="mb-5 flex flex-col gap-4">
                <div className={GRID}>
                  <Field label="Paper card sent" htmlFor="qslSent" errors={fieldErrors("qslSent")}>
                    <Select
                      id="qslSent"
                      value={values.qslSent}
                      onChange={(e) => set("qslSent", e.target.value)}
                    >
                      {QSL_STATUSES.map((s) => (
                        <option key={s} value={s}>
                          {QSL_STATUS_LABEL[s]}
                        </option>
                      ))}
                    </Select>
                  </Field>
                  <Field
                    label="Paper card received"
                    htmlFor="qslRcvd"
                    errors={fieldErrors("qslRcvd")}
                  >
                    <Select
                      id="qslRcvd"
                      value={values.qslRcvd}
                      onChange={(e) => set("qslRcvd", e.target.value)}
                    >
                      {QSL_STATUSES.map((s) => (
                        <option key={s} value={s}>
                          {QSL_STATUS_LABEL[s]}
                        </option>
                      ))}
                    </Select>
                  </Field>
                </div>

                {/* One question — who has this contact and who confirmed it — as one grid.
                    Each box is named in full ("LoTW received") for a screen reader; the
                    column headings are for the eye. */}
                <div className="grid w-fit grid-cols-[auto_auto_auto] items-center gap-x-6 gap-y-1">
                  <span aria-hidden="true" />
                  <span aria-hidden="true" className="text-xs text-fg-subtle">
                    Sent
                  </span>
                  <span aria-hidden="true" className="text-xs text-fg-subtle">
                    Received
                  </span>
                  {(
                    [
                      ["LoTW", "lotwSent", "lotwRcvd"],
                      ["eQSL", "eqslSent", "eqslRcvd"],
                      ["QRZ", "qrzSent", "qrzRcvd"],
                    ] as const
                  ).map(([label, sentKey, rcvdKey]) => (
                    <Fragment key={label}>
                      <span className="text-sm text-fg">{label}</span>
                      <Checkbox
                        id={sentKey}
                        srLabel={`${label} sent`}
                        checked={values[sentKey]}
                        onChange={(v) => set(sentKey, v)}
                      />
                      <Checkbox
                        id={rcvdKey}
                        srLabel={`${label} received`}
                        checked={values[rcvdKey]}
                        onChange={(v) => set(rcvdKey, v)}
                      />
                    </Fragment>
                  ))}
                  {/* Its own row, not part of "paper card sent": someone who mails you a
                      card and wants one back still needs a card. */}
                  <span className="text-sm text-fg">Emailed card</span>
                  <Checkbox
                    id="emailQslSent"
                    srLabel="Card image emailed"
                    checked={values.emailQslSent}
                    onChange={(v) => set("emailQslSent", v)}
                  />
                  <ResendQslButton qsoId={qsoId} callsign={values.callsign} variant="button" />
                </div>
                <p className="text-sm text-fg-subtle">
                  {emailedTo
                    ? `Card image sent to ${emailedTo}${emailedAt ? ` on ${emailedAt}` : ""}.`
                    : "Emailed card is a card image sent by email, not a paper QSL."}
                </p>
              </div>
            )}

            <Field label="Notes" htmlFor="notes" errors={fieldErrors("notes")}>
              <Textarea
                id="notes"
                value={values.notes}
                onChange={(e) => set("notes", e.target.value)}
                rows={3}
              />
            </Field>
          </Group>
        </fieldset>

        {readOnly ? (
          <p className="text-sm text-fg-subtle @6xl:col-span-3">
            Your account is read-only. Ask an admin for the OPERATOR role to log or
            edit contacts.
          </p>
        ) : (
          <div
            className={cn(
              "flex flex-col gap-3 border-t border-line pt-4 @6xl:col-span-3",
              // A sticky grid item sticks for the height of the whole form, so on a phone the
              // buttons sit at the bottom of the screen from the first field rather than
              // three screens down under every optional one. -mx-4/px-4 meets the Card's
              // edges; the bottom padding clears a home indicator.
              stickySubmit &&
                "max-sm:sticky max-sm:bottom-0 max-sm:z-15 max-sm:-mx-4 max-sm:bg-surface max-sm:px-4 max-sm:pb-[calc(0.75rem+env(safe-area-inset-bottom))]",
            )}
          >
            {/* Above the button rather than at the top of the form: the top is scrolled
                out of sight on a phone by the time Log is tapped. */}
            {error && (
              <ErrorBanner>
                {problems.length > 0 ? (
                  <>
                    <span className="font-medium">
                      Not saved —{" "}
                      {problems.length === 1 ? "one field needs" : `${problems.length} fields need`}{" "}
                      fixing:
                    </span>
                    <ul className="mt-1 flex flex-col gap-0.5">
                      {problems.map(([key, msgs]) => {
                        const target = FIELD_TARGETS[key];
                        return (
                          <li key={key}>
                            {target ? (
                              <Button
                                variant="link"
                                onClick={() => focusField(target.id)}
                                className="tap-inline inline font-medium text-current underline"
                              >
                                {target.label}
                              </Button>
                            ) : (
                              <span className="font-medium">{key}</span>
                            )}
                            {": "}
                            {msgs.join(". ")}
                          </li>
                        );
                      })}
                    </ul>
                  </>
                ) : (
                  error.message
                )}
              </ErrorBanner>
            )}
            {submitFooter}
            <div
              className={cn(
                "flex flex-wrap items-center gap-2",
                stickySubmit && "max-sm:flex-nowrap max-sm:*:flex-1",
              )}
            >
              <Button type="submit" variant="primary" loading={submitting}>
                {submitLabel}
              </Button>
              {secondaryAction}
            </div>
          </div>
        )}
      </div>
    </form>
  );
}
