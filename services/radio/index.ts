// The DigiShack bridge — the process that owns the radio.
//
// Called the "omega bridge" until 1.5.0, after wsjtx-omega, which is one program it can
// take decodes FROM and has nothing to do with the two radios it drives itself. The
// settings are `bridge.*` now, and the external-decoder ones `wsjtx.*`.
//
//   npm run radio           (tsx services/radio/index.ts)
//   pm2 start ecosystem.config.js   (enable the digishack-bridge app)
//
// Runs as its OWN process, not inside Next.js, for a concrete reason: it binds a
// UDP socket, and a bound UDP socket cannot be shared across cluster workers.
// Keeping it separate is what lets the web tier scale.
//
// Responsibilities:
//   * listen for an external decoder's UDP broadcasts, in the WSJT-X protocol
//     (Heartbeat / Status / Decode / QSOLogged)
//   * persist Decode rows to DigitalDecode
//   * auto-log QSOLogged to Qso, when enabled
//   * broadcast everything to browsers over WebSocket
//   * expose a token-guarded control API so the web app can send Reply / HaltTx /
//     HighlightCallsign back to the decoder

import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import dgram from "node:dgram";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import { loadEnvConfig } from "@next/env";

loadEnvConfig(process.cwd());

import { WebSocketServer, type WebSocket } from "ws";
import { createWsGate, tokensEqual, type UpgradeHandler } from "@/lib/bridge/ws-auth";

import { prisma } from "@/lib/db/prisma";
import { pruneDecodes } from "@/lib/db/retention";
import { type OperatingGuards, parseMessage } from "@/lib/digital/qso";
import { FlexDaxTransmitter, RF_POWER_WARN_PCT } from "@/lib/flex/tx";
import type { QsoController } from "./qso-controller";
import { MAX_TX_OFFSET_HZ, resolveMaxTxOffset } from "./qso-controller";
import { buildOperating, callingFrequencyHz } from "./operating";
import { runAutoQsl } from "@/lib/qsl/auto";
import { runInboundImport } from "@/lib/qsl/inbound/run";
import { getLotwCredentials, syncLotwConfirmations } from "@/lib/integrations/lotw";
import type { AutoOperator, AutoMode } from "./auto-operator";
import { isAutoMode } from "@/lib/radio/auto-mode";
import { FlexClient } from "@/lib/flex/client";
import { resolveAntenna } from "@/lib/flex/antennas";
import { replaceTxSliceBlockers, txSliceBlockers } from "@/lib/flex/tx-slice";
import { LivenessWatchdog, windowTimeoutMs } from "@/lib/radio/watchdog";
import {
  closeTransmitGateForExit,
  isTransmitArmed,
  setDigitalTransmitHold,
  transmitGate,
  transmitGateKey,
  type RadioKind,
} from "@/lib/radio/transmit-gate";
import type { DigitalTransmitter } from "@/lib/radio/types";
import { icomTarget, startIcomSource } from "@/services/radio/icom-source";
import type { IcomSource } from "@/lib/icom/rig";
import { float32ToS16le } from "@/lib/icom/audio-stream";
import {
  digitalCallingFrequency,
  fromFlexMode,
  modulationForFrequency,
  nearestDigitalFrequency,
  toFlexMode,
} from "@/lib/radio/modes";
import { spectrumMessage } from "@/lib/radio/spectrum";
import { logDedupKey, normaliseCallsign, normaliseMode } from "@/lib/radio/log-dedup";
import { WaterfallCanvas, overlayText } from "@/lib/stream/frame";
import {
  drawBandStrip,
  drawMap,

  tickerLine,
  type BandChip,
  type MapPoint,
} from "@/lib/stream/panels";
import { youtubeConnected, renderTitle, renderTemplate } from "@/lib/integrations/youtube-api";
import {
  setBroadcastDetails,
  liveChatIdForStream,
  fetchChatPage,
} from "@/lib/integrations/youtube-broadcast";
import {
  parseChatRequest,
  mergeRequests,
  nextPollDelay,
  type ChatRequest,
} from "@/lib/integrations/youtube-chat";
import {
  FRAME_W,
  FRAME_H,
  FONT_SIZE,
  LINE_H,
  SIDE_CHARS,
  TOP_MARGIN,
  LEFT_MARGIN,
  MAP_AREA,
  BAND_X,
  BAND_Y,
  BAND_PER_ROW,
  BAND_CHARS,
  MAX_DECODES,
  DECODE_CHARS,
} from "@/lib/stream/layout";
import { fetchSolar, fetchPskActivity, estimateUsability, gridToLatLon } from "@/lib/propagation";
import { YouTubeStream } from "@/lib/stream/youtube";
import { broadcastAction } from "@/lib/radio/broadcast-policy";
import { panadapterMessage } from "@/lib/radio/panadapter";
import { AUDIO_STALL_MS } from "@/lib/flex/panadapter";
import {
  conventionalSideband,
  idleVoiceState,
  isVoiceCapableMode,
  VOICE_REFUSAL,
  type VoiceState,
} from "@/lib/radio/voice";
import { DecodeCsvLog } from "@/lib/radio/decode-log";
import { applyMeasurement, clearCorrection, clockState } from "@/lib/time/clock";
import { querySntp } from "@/lib/time/sntp";
import {
  PaDutyTracker,
  parseRange,
  parseSchedule,
  type ScheduleConfig,
} from "@/lib/radio/schedule";
import { startScheduleRunner } from "@/lib/radio/schedule-runner";
import { FlexDaxSource, DAX_SAMPLE_RATE } from "@/lib/flex/dax";
import { discoverRadios } from "@/lib/flex/discovery";
import { startClusterService } from "@/lib/cluster/service";
import { freqToBand } from "@/lib/ham/bands";
import {
  DIGITAL_FREQUENCIES,
  inferDigitalMode,
  ituRegionFromGrid,
  type DigitalMode,
  type ModeGuess,
} from "@/lib/ham/digital-freqs";
import { clearAlert, raiseAlert } from "@/lib/alerts";
import { guardFaultsCleared, watchGuardFaults } from "./guard-alerts";
import {
  NO_POWER_RECOVERY_DEFAULTS,
  NO_POWER_TAG,
  NoPowerWatch,
  TxPowerTracker,
  UNMETERED_TAG,
  applyNoPowerVerdict,
  noPowerRecovery,
  noPowerRecoveryConfig,
  type NoPowerRecoveryConfig,
  type NoPowerVerdict,
} from "@/lib/radio/power";
import { TxTrace } from "@/lib/radio/tx-trace";
import { operatorIdFor } from "@/lib/operators/shift";
import { NoiseFloor } from "@/lib/radio/noise";
import { UNREAD_RECEIVER, type ReceiverControls } from "@/lib/radio/receiver-controls";
import { getEqslCredentials, syncEqslInbox } from "@/lib/integrations/eqsl";
import { reconcileLotwSent } from "@/lib/integrations/lotw-reconcile";
import { forEachStation } from "@/lib/station/scope";
import { pickDiscoveredFlex } from "@/lib/radio/identity";
import { writeRadioState } from "@/lib/radio/state";
import { BRIDGE_RADIO_ID } from "@/lib/radio/identity";
import { startShowdownTracker } from "@/lib/contest/ft8showdown-tracker";
import { runUploads } from "@/lib/integrations/upload-runner";
import { locksFor } from "@/lib/radio/api";
import { postWsprSpots, wsprSpotOf, type WsprSpotReport } from "@/lib/wsprnet/upload";
import { RTTY_CENTRE_HZ, RTTY_SHIFT_HZ, rttyDurationMs, rttyTones } from "@/lib/digital/rtty";
import { cwDurationMs } from "@/lib/digital/cw";
import { rsidAnnouncementMs, type RsidHeard } from "@/lib/digital/rsid";
import { isModemId, modem, modemSub, registeredModems, type ModemId } from "@/lib/radio/modems";
import { textRsidCode } from "@/lib/radio/text-waveform";
import { isPskSpeed, PSK31_CENTRE_HZ, psk31DurationMs, type PskSpeed } from "@/lib/digital/psk31";
import { appPskrDepth } from "@/lib/digital/pskr";
import { OLIVIA_MODES, oliviaDurationMs, type OliviaBandwidth, type OliviaCode, type OliviaTones } from "@/lib/digital/olivia";
import {
  HELL_CENTRE_HZ,
  HELL_COLUMN_RATE,
  HELL_RX_ROWS,
  HELL_VARIANTS,
  hellDurationMs,
  hellPaintedColumns,
  isHellVariant,
  type HellVariant,
} from "@/lib/digital/hell";
import { JTTY_DEFAULT_HZ, jttyDurationMs } from "@/lib/digital/jtty";
import { isStreamMode, type Js8DecodeExtra } from "@/lib/radio/decode-pipeline";
import {
  Js8MessageAssembler,
  js8BuildFrames,
  js8ParseFrame,
  js8StationOf,
  type Js8OutFrame,
  type Js8ParsedFrame,
} from "@/lib/digital/js8-message";
import { Js8Sender, type Js8SenderState } from "@/lib/radio/js8-sender";
import { Js8AutoReplier, type Js8AutoReplyLevel } from "@/lib/radio/js8-autoreply";
import { encodePng } from "@/lib/digital/png";
import { sstvModeByName, sstvRsv, sstvWaveform } from "@/lib/digital/sstv";
import { readSstvPicture } from "@/lib/digital/sstv-read";
import { parseLicenceClass, sstvTransmitRefusal } from "@/lib/radio/sstv-licence";
import type { SstvEvent, StreamOptions } from "@/lib/radio/decode-pipeline";
import { js8SubmodeNow, PERIOD_MS, setJs8Submode } from "@/lib/radio/timing";
import { sequencerOffFrequency, gateAutomation, hopModeFor, NO_SEQUENCER_MODES, noSequencerReason } from "@/lib/radio/automation-gate";
import type { SchedulableAuto } from "@/lib/radio/schedule-runner";
import { collectReceptionReports } from "@/lib/pskreporter/collect";
import { MIN_QUERY_INTERVAL_MS } from "@/lib/pskreporter/retrieve";
import type { PskReporterUploader } from "@/lib/pskreporter/upload";
import {
  getBooleanSetting,
  getNumberSetting,
  getSetting,
  invalidateSettingsCache,
  writeSettings,
} from "@/lib/settings";
import {
  WsjtxType,
  callsignFromMessage,
  decodePacket,
  decodeTimeToDate,
  encodeClear,
  encodeFreeText,
  encodeHaltTx,
  encodeHighlightCallsign,
  encodeReplay,
  encodeReply,
  type DecodeMsg,
  type QSOLoggedMsg,
  type StatusMsg,
} from "@/lib/wsjtx/protocol";
import { activeStation } from "@/lib/station/scope";

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

interface RigStatus {
  connected: boolean;
  lastHeartbeat: number | null;
  /**
   * The last reason a source failed to connect or dropped — the string the log already
   * carried ("No traffic on the control stream — session lost") but which never reached
   * the browser, so the page could only ever say "reconnecting" with no WHY. Null while
   * connected. Surfaced by the Debug toggle on the decodes page.
   */
  connectionError: string | null;
  /** Which attempt the current startup/reconnect loop is on. 0 while connected. */
  connectAttempt: number;
  dialFrequency: number | null;
  band: string | null;
  mode: string | null;
  subMode: string | null;
  /** The RTTY tone pair while listening to RTTY, for the page's panel and waterfall. */
  rtty: {
    centreHz: number;
    shiftHz: number;
    sideband: "USB" | "LSB";
    markHz: number;
    spaceHz: number;
    /** Mark and space swapped: for a station sending the other way round. */
    reverse: boolean;
    baud: number;
  } | null;
  /** The CW pitch the decoder listens on and the speed the keyer sends at, while on CW. */
  cw: { pitchHz: number; wpm: number; pitchFromRadio: boolean } | null;
  /** The PSK31 carrier and speed, while on PSK31. */
  psk: { centreHz: number; speed: PskSpeed; qpsk: boolean; pskr: boolean } | null;
  /** The Olivia centre, size and code, while on Olivia. */
  olivia: { centreHz: number; tones: OliviaTones; bandwidth: OliviaBandwidth; code: OliviaCode } | null;
  /** The Feld Hell carrier, while on Hell. */
  hell: { centreHz: number; variant: HellVariant } | null;
  /** A registered modem's centre and size, while on it: MFSK, DominoEX, MT63. */
  modem: { mode: ModemId; centreHz: number; sub: string; label: string; bandwidthHz: number } | null;
  /** RSID: the settings, and the last one heard (its mode, where, and whether we switched). */
  rsid: {
    receive: "switch" | "notify" | "off";
    transmit: boolean;
    last: { name: string; hz: number; at: number; supported: boolean; switched: boolean } | null;
  };
  /** Where JTTY transmits (the lowest tone), while on JTTY. The receiver hears the whole passband. */
  jtty: { txHz: number } | null;
  /** A JS8 message going out, or the last one, with the offset it uses. See lib/radio/js8-sender.ts. */
  js8: (Js8SenderState & { offsetHz: number }) | null;
  /** JS8's speed: normal, fast, turbo or slow. */
  js8Speed: "normal" | "fast" | "turbo" | "slow";
  dxCall: string | null;
  deCall: string | null;
  deGrid: string | null;
  transmitting: boolean;
  decoding: boolean;
  /**
   * WSJT-X's own "Enable Tx" flag, from its status datagram.
   *
   * ONLY meaningful on the external-decoder path. Nothing sets it when decoding from
   * a Flex, so it is permanently false there — a UI badge bound to this would read
   * "transmit off" while the station is transmitting. Use `allowTransmit`.
   */
  txEnabled: boolean;
  /**
   * `flex.allowTransmit` — the master gate, and the one an operator needs to see.
   *
   * Off by default, cleared by FT-0, and re-read before every transmission. It
   * appeared nowhere in the UI, so the commonest way to lose an evening was to have
   * it off and get no indication of that anywhere.
   */
  allowTransmit: boolean;
  /**
   * WHY the gate is shut, when it is. Null when transmit is armed.
   *
   * The badge said "TX off" and nothing else, which is two very different situations
   * wearing one label: the operator's own setting is off, or voice mode is holding the
   * gate. The second survives a restart if voice mode does, and looks exactly like a
   * setting that failed to persist — which is how it was reported.
   */
  transmitOffReason: string | null;
  txMessage: string | null;
  rxDF: number | null;
  txDF: number | null;
  /** RF power, percent, as the radio reports it. Native flex path only. */
  rfPower: number | null;
  /**
   * The transmit filter's upper edge as the RADIO reports it, and the highest offset that
   * leaves us willing to answer at.
   *
   * Surfaced because 1.143.0 raised the ceiling from a hardcoded 2800 Hz to whatever the
   * radio says, and there was no way to tell whether that had taken effect. A `transmit`
   * status line carries only the fields that CHANGED, so a radio that never sent `hi`
   * would leave the ceiling at the default with nothing anywhere reporting it — the fix
   * doing nothing and the fix working look identical from outside.
   *
   * Null on a radio that does not report it, which is not a fault: an IC-7300 selects its
   * transmit passband in a menu CI-V cannot read, and the conservative default applies.
   */
  txFilterHiHz: number | null;
  /** What `txFilterHiHz` resolves to — the number a refusal message quotes. */
  maxTxOffsetHz: number;
  /**
   * Whether the radio's TCP command channel is up.
   *
   * Tracked separately from `connected` on purpose: DAX audio is UDP, so decodes
   * keep arriving after the command channel dies. Without this, a session with a
   * dead command channel looks completely healthy right up until something tries
   * to key, tune or change power — which is exactly how it was found.
   */
  commandChannel: boolean;
  /** From preflight() at attach: conditions that make keying wrong. */
  txBlockers: string[];
  /** From preflight(): unusual but not disqualifying. */
  txWarnings: string[];
  /**
   * The radio's MODULATION — USB, LSB-D, CW. Distinct from `mode`, which is the digital mode
   * on the Icom path and the slice's modulation on the FlexRadio: one field meaning two
   * things is why the CAT panel's modulation picker used to display "FT8".
   */
  radioMode: string | null;
  /**
   * AGC, noise blanker and noise reduction as the RADIO reports them.
   *
   * Null means not read yet, which is not the same as off — a panel showing "off" for a radio
   * with the noise blanker on is worse than one showing nothing.
   */
  receiver: ReceiverControls;
  /** Voice mode: digital is closed and the radio is in a microphone mode. */
  voice?: { active: boolean; mode: string | null; since: number | null };
  /**
   * FT-0 engaged: everything stopped, nothing connected, nothing transmitting.
   *
   * Named for the joke mode at ft-0.com — 0 baud, 0 Hz bandwidth, a 100% success
   * rate, and "when all else fails: nothing". The joke is the name; the behaviour
   * is a real kill switch, and it is the one control that should always work.
   */
  ft0: boolean;
  /**
   * Which source is selected, whether or not it has connected.
   *
   * Distinct from `radio` below, which is what a connected radio said it was. The
   * picker needs to show the current choice even when the radio is unreachable, and
   * "no radio answered" and "no radio selected" are different problems.
   */
  source: "flex" | "icom" | "wsjtx";
  /**
   * Which radio this is, as the radio itself reports it.
   *
   * Not the `Rig` table, which is operator-entered inventory that nothing in this
   * path reads. This is what answered on the wire: "FLEX-6400", "IC-7300MK2". Null on
   * the external-decoder path, which never says what it is driving.
   */
  radio: { vendor: string; model: string; host: string } | null;
  /** The decoder's instance id, needed on every outbound message. */
  decoderId: string | null;
  /** Where the decoder's packets came from, so replies go back to it. */
  peer: { address: string; port: number } | null;
  /**
   * Network transit to the radio, when it is measurable and matters.
   *
   * The SNTP clock line answers "is my machine's time right"; this answers "how far
   * away is the radio". Null on the external-decoder path (WSJT-X owns that timing)
   * and before the first measurement. See lib/radio/link-latency.ts.
   */
  link: { rttMs: number; oneWayMs: number } | null;
  /**
   * The operating schedule's current decision, when a schedule is enabled.
   *
   * On the status object because the schedule runs whether or not anyone is
   * watching: a browser opened mid-block gets the picture with its first status
   * message, instead of an Auto operate row that says what mode is running but
   * not who chose it or when it ends. Null when schedule.enabled is off.
   */
  schedule: { mode: AutoMode; reason: string; suppressed: boolean } | null;
}

const status: RigStatus = {
  connected: false,
  lastHeartbeat: null,
  connectionError: null,
  connectAttempt: 0,
  dialFrequency: null,
  band: null,
  mode: null,
  subMode: null,
  rtty: null,
  cw: null,
  psk: null,
  olivia: null,
  hell: null,
  rsid: { receive: "switch", transmit: false, last: null },
  modem: null,
  jtty: null,
  js8: null,
  js8Speed: "normal",
  dxCall: null,
  deCall: null,
  deGrid: null,
  transmitting: false,
  decoding: false,
  txEnabled: false,
  allowTransmit: false,
  transmitOffReason: null,
  txMessage: null,
  rxDF: null,
  txDF: null,
  rfPower: null,
  txFilterHiHz: null,
  maxTxOffsetHz: MAX_TX_OFFSET_HZ,
  commandChannel: false,
  txBlockers: [],
  txWarnings: [],
  radioMode: null,
  receiver: { ...UNREAD_RECEIVER },
  voice: { active: false, mode: null, since: null },
  ft0: false,
  source: "wsjtx",
  radio: null,
  decoderId: null,
  peer: null,
  link: null,
  schedule: null,
};

/**
 * Refresh status.link from whichever radio is measuring.
 *
 * Called lazily wherever status is about to leave the process, rather than on its own
 * timer — the estimate only moves when a probe lands, and a stale-by-one-broadcast
 * number here is a display nicety, not a timing input. The transmitters and decode
 * pipelines read the LinkLatency instances directly.
 */
function refreshLinkStatus(): void {
  const s = flexSource?.link.state() ?? icomSource?.linkState() ?? null;
  status.link = s ? { rttMs: s.rttMs, oneWayMs: s.oneWayMs } : null;
}

/** Recent decodes, newest last. Kept so a browser connecting mid-cycle sees context. */
const recentDecodes: unknown[] = [];
const RECENT_LIMIT = 200;

/**
 * Most recent waterfall row, so a browser that connects between FFT frames gets
 * scale information immediately rather than an unlabelled blank canvas.
 */
let lastSpectrum: unknown = null;
/**
 * The last RF panadapter row, replayed to a page that connects mid-stream.
 *
 * Held separately from `lastSpectrum` rather than sharing one slot: a page showing
 * both would otherwise get whichever arrived last and lose the other entirely.
 */
let lastPanadapter: unknown = null;

const clients = new Set<WebSocket>();

/**
 * Which radio this process is driving, from `digital.source`.
 *
 * The transmit gate is per radio (lib/radio/transmit-gate.ts), so every check in the
 * control API has to ask about THIS one. Reading `flex.allowTransmit` unconditionally is
 * what made the Icom refuse every automatic mode while its own gate was armed.
 *
 * The external-decoder path leaves it at flex, which is what it has always read.
 */
let activeRadio: RadioKind = "flex";

/** Is transmit armed for the radio we are actually driving? */
/**
 * Voice mode. Runtime state, deliberately not a stored setting.
 *
 * A restart must come back as a digital station with automatic operation off, because the
 * radio itself comes back in whatever mode this process last set — and resuming "voice" on
 * a radio nobody has looked at, with a browser that is no longer connected, is a state with
 * nothing good in it.
 */
let voice: VoiceState = idleVoiceState();

/**
 * The digital transmit gate.
 *
 * Voice mode closes it here rather than at each caller, because this one function is what
 * the auto operator, the QSO controller, the tune button and the ATU all consult — so a
 * path added later is covered by construction rather than by remembering.
 */
const transmitArmed = async (): Promise<boolean> => {
  if (voice.active) return false;
  return isTransmitArmed(activeRadio);
};

/** Why transmit is closed, for a message that sends the operator to the right place. */
const transmitRefusal = (): string =>
  voice.active ? VOICE_REFUSAL : `Enable Allow transmit on the ${gateSettingsTab()} tab`;

/** Where an operator turns it on, named so the message can say. */
const gateSettingsTab = (): string => (activeRadio === "icom" ? "Icom (network)" : "FlexRadio");

/**
 * Receiver audio to any browser that asked for it.
 *
 * Set by main() once the socket server exists; the radio sources call it for every audio
 * frame they receive, on both radios, so it must be cheap when nobody is listening.
 */
let sendAudio: (samples: Float32Array) => void = () => {};

/**
 * Tell every connected audio listener the stream's format again. Set by main() beside
 * sendAudio; called by switchSource().
 *
 * The hello at connect used to be the only time a listener was told, so a page that kept
 * listening across a switch resampled the new radio at the old radio's rate — Flex 24 kHz,
 * Icom 48 kHz, a factor of two either way (code review R08). A source with no audio of its
 * own (WSJT-X) announces 0, which a listener takes as the end of its stream.
 */
let announceAudioFormat: () => void = () => {};

/**
 * The sample rate the current source produces.
 *
 * The two radios differ — 48 kHz on the Icom's network stream, 24 kHz off FlexRadio DAX —
 * and this is the number a listener is told once, at connect, rather than a guess baked
 * into the browser.
 */
function audioSampleRate(): number {
  if (status.source === "icom") return 48_000;
  if (status.source === "flex") return 24_000;
  return 0;
}

/** Set when a source attaches its operating layer; the control API reaches it here. */
let activeQso: () => QsoController | null = () => null;

/**
 * How to tear the native source down. Module-level because the supervisor
 * replaces it after each rebuild, and main()'s shutdown path needs the current
 * one, not the one from startup.
 */
let flexTeardown: (() => Promise<void>) | null = null;

/** Slice the native path owns, for rig-control commands. */
let flexSliceIndex: number | null = null;

/**
 * The live Icom source, for the control actions that are CI-V rather than SmartSDR.
 *
 * The Flex equivalents are `flexGuiClient` and `flexRig`. Only /atu uses this so far —
 * /power and /rig are still SmartSDR commands and answer 503 on this path.
 */
let icomSource: IcomSource | null = null;

/**
 * The live FlexRadio source, for the few things that reach past the operating layer.
 *
 * Only the waterfall's profile switch needs it today. Module-level for the same reason
 * `icomSource` is: the control API runs outside the function that built the source.
 */
let flexSource: FlexDaxSource | null = null;

/** Reports our decodes to PSKReporter, when enabled. */
let pskUploader: PskReporterUploader | null = null;

/**
 * Every decode to a CSV per UTC day, when `digital.decodeCsvDir` is set.
 *
 * Separate from the database on purpose. `DigitalDecode` is pruned after thirty days
 * because it is a table the application queries and 42,000 rows a day is 3.7 GB a year;
 * this is the raw feed kept for its own sake, in a format that outlives the schema.
 */
let decodeCsv: DecodeCsvLog | null = null;

/** Latest radio health, included in /status for a fresh page load. */
let lastTelemetry: unknown = null;

/** The active guard set, so telemetry can feed it. */
let activeGuards: OperatingGuards | null = null;
/**
 * The active power tracker, so the meter stream can feed it.
 *
 * Module-level for the same reason `activeGuards` is: the source's meter handler is
 * wired up before the operating layer exists, and both are replaced on every
 * reconnect.
 */
let activeTxPower: TxPowerTracker | null = null;

/**
 * The YouTube stream, when one is running.
 *
 * Module scope beside the other actives because the spectrum tap, the audio tap and the
 * control endpoint are built in different places and all three need it. Null is the normal
 * state: nothing about streaming runs unless somebody started it.
 */
let liveStream: YouTubeStream | null = null;
let liveCanvas: WaterfallCanvas | null = null;
/** Frames are emitted on a timer rather than per spectrum row — see the tap. */
let liveTimer: NodeJS.Timeout | null = null;
let streamOverlayTimer: NodeJS.Timeout | null = null;
/**
 * Why the last stream stopped, kept after the stream object is gone.
 *
 * A rejected key kills ffmpeg about a second after it connects, so by the time anybody
 * looks at the page the stream is already null and the reason would otherwise have gone
 * with it — leaving "not streaming" and no explanation, which is the least useful
 * thing a status can say.
 */
let lastStreamError: string | null = null;

/**
 * The schedule's hook into the stream, assigned once `main()` has built the streamer.
 *
 * A module-level indirection because `runSchedule` is module scope and `startStream` lives
 * inside `main()`, and the alternative — hoisting the streamer out — would put an encoder's
 * lifetime in the same scope as the radio's. A no-op until wired, so a schedule tick during
 * startup does nothing rather than throwing.
 */
let followScheduleWithStream: (mode: string) => Promise<void> = async () => {};

/**
 * Did the radio report any real forward power during the transmission in progress?
 *
 * "you're not making any power out" - keyed, 2,370 DAX packets streamed, PA cold at 34 C,
 * SWR 1.0, nothing on the air. The TX slice was sitting in USB instead of DIGU: in a voice
 * mode the radio takes audio from a microphone that is not there and ignores the DAX
 * stream entirely.
 *
 * The preflight had ALREADY detected it, filed it as a warning nothing surfaces, computed
 * once at attach and never re-checked - so it also went on claiming USB after the mode was
 * corrected. A transmitter that keys and makes no power is never acceptable and never
 * ambiguous, so it is judged here against the one source that cannot go stale: the radio's
 * own forward-power meter, read while we are actually on the air.
 *
 * Module scope because the two radios' meter handlers and the transmit handler are built
 * in different places and all three feed the same judgement, and the Tune and ATU paths
 * mark it so a carrier that makes nothing is not blamed on DAX. See NoPowerWatch.
 */
const noPower = new NoPowerWatch();
/** What the radio said and did during each transmission, logged at the unkey. See lib/radio/tx-trace.ts. */
const txTrace = new TxTrace();
const tracedClients = new WeakSet<object>();
/**
 * The receive noise floor, per running session.
 *
 * Fed from the same meter stream as transmit power and reset whenever the band
 * changes — a floor measured on 40 m says nothing about 20 m.
 */
const noiseFloor = new NoiseFloor();
/**
 * The live transmitter, so FT-0 can unkey without going through the sequencer.
 *
 * Typed to the narrow interface rather than to either driver: FT-0 wants the radio to
 * stop, and both radios stop the same way.
 */
let activeTx: DigitalTransmitter | null = null;
/** Set once the Icom path is wired: the decoder moved to another mode. */
let icomModeChanged: (mode: string) => void = () => {};
/**
 * Auto mode to restore after a radio reconnect, and the run it belonged to.
 *
 * A dropped command channel forces auto off — transmitting is impossible with it
 * down — but nothing used to turn it back on, so an outage silently ended the
 * session and the operator found it stopped hours later. These survive the source
 * rebuild so the mode can be resumed.
 *
 * The run start is carried forward deliberately: resetting it on every resume would
 * let a flapping radio extend an unattended session indefinitely, each outage
 * granting a fresh watchdog window.
 */
/** Settings keys backing resume-after-restart. */
const KEY_AUTO_MODE = "auto.resumeMode";
const KEY_AUTO_RUN_STARTED = "auto.runStartedAt";
/**
 * The schedule's last applied answer, so a restart is not a fresh "change".
 *
 * Without this the first tick after every restart re-stamped the block's mode over
 * whatever the operator chose mid-block — and the bridge restarts on its own
 * (deploys, the liveness watchdog), so hunt-pota kept silently reverting to the
 * scheduled hunt. State, not configuration: like the two keys above it is written
 * directly and never appears on the Settings page.
 */
const KEY_SCHED_LAST = "schedule.lastApplied";

/**
 * Write the running mode to the database so a restart can pick it up.
 *
 * The run start goes with it: a resumed session must not get a fresh wall-clock
 * budget, or a crash loop would extend an unattended run indefinitely — exactly the
 * reasoning the reconnect path already uses.
 */
async function persistAutoMode(mode: AutoMode): Promise<void> {
  // Written straight to the table rather than through writeSettings().
  //
  // That helper requires a user id for its audit trail, and this is the bridge
  // recording its own runtime state — there is no user, and inventing one would put
  // a fictional name against a change nobody made. These two keys are deliberately
  // NOT in the settings registry either, so they never appear on the Settings page:
  // they are state, not configuration.
  const put = (key: string, value: string) => writeRadioState(key, value);
  try {
    if (mode === "off") {
      await put(KEY_AUTO_MODE, "");
      await put(KEY_AUTO_RUN_STARTED, "");
      invalidateSettingsCache();
      return;
    }
    const existing = await getSetting(KEY_AUTO_RUN_STARTED);
    await put(KEY_AUTO_MODE, mode);
    // Only stamp a new run when there was not one already, so switching between
    // modes mid-session does not reset the wall-clock watchdog.
    if (!existing) await put(KEY_AUTO_RUN_STARTED, new Date().toISOString());
    invalidateSettingsCache();
  } catch (err) {
    console.error(`[radio] could not persist auto mode: ${err instanceof Error ? err.message : err}`);
  }
}

/** Record the schedule's applied answer — same direct write, same reasoning. */
async function persistScheduleApplied(mode: AutoMode): Promise<void> {
  try {
    await writeRadioState(KEY_SCHED_LAST, mode);
    invalidateSettingsCache();
  } catch (err) {
    console.error(
      `[radio] could not persist schedule state: ${err instanceof Error ? err.message : err}`,
    );
  }
}

let autoResumeMode: AutoMode | null = null;

/**
 * What FT-0 switched off, so releasing it can switch the same things back on.
 *
 * IN MEMORY, DELIBERATELY. Persisting it would need registry entries, and the failure
 * mode of not persisting is the safe one: a bridge that restarts while FT-0 is engaged
 * forgets that transmit HAD been armed, and releasing FT-0 then leaves the station
 * disarmed. Silence is the correct answer to "I am not sure whether this operator wanted
 * their transmitter on."
 */
let ft0RestoreTx = false;
let ft0RestoreAuto: AutoMode = "off";
/**
 * A FlexRadio tune carrier (`transmit tune 1`, the Rig page's Tune) is ended by the bridge
 * itself after this long, and by every stop. Nothing used to end it: `xmit 0` — what HALT,
 * FT-0, a disarm and voice mode send — does not cover the tune carrier, so a Tune whose "off"
 * never arrived (tab closed, network blip, a stuck button) stayed on the air until the radio
 * was rebooted. Reported as "tuning can lock up and keep tuning, only way to stop is reboot".
 */
const TUNE_MAX_MS = 30_000;
let tuneOffTimer: NodeJS.Timeout | null = null;

/** End any Flex tune carrier. Idempotent, and harmless when nothing is tuning. */
async function stopFlexTune(why: string): Promise<void> {
  const wasTiming = tuneOffTimer !== null;
  if (tuneOffTimer) clearTimeout(tuneOffTimer);
  tuneOffTimer = null;
  const rig = flexGuiClient ?? flexRig;
  if (!rig) return;
  await rig.command("transmit tune 0").catch(() => {});
  if (wasTiming) console.log(`[radio] tune carrier stopped: ${why}`);
}

/** The auto mode a header disarm paused, so arming from the header can resume it. In memory for the same reason as the FT-0 notes. */
let disarmRestoreAuto: AutoMode = "off";
let autoRunStartedAt: number | null = null;
let autoQsosThisRun = 0;

/**
 * Put the running automatic mode aside while the radio is rebuilt.
 *
 * Transmitting is impossible with the radio gone, so a mode left running would spend the
 * outage failing. The run it belonged to is carried with it: resetting the wall clock on
 * every reconnect would let a flapping radio extend an unattended session indefinitely,
 * each outage granting a fresh watchdog window.
 */
function holdAutoMode(): void {
  const auto = activeAuto();
  if (!auto || auto.state.mode === "off") return;
  autoResumeMode = auto.state.mode;
  const rs = activeGuards?.runState;
  autoRunStartedAt = rs?.minutes != null ? Date.now() - rs.minutes * 60_000 : Date.now();
  autoQsosThisRun = rs?.qsos ?? 0;
  console.log(`[radio] auto mode "${autoResumeMode}" held for resume after reconnect`);
  auto.setMode("off");
}

/**
 * Put it back, if the operator still allows transmitting.
 *
 * The gate is re-read rather than trusted from before the outage: somebody may well have
 * turned it off while the radio was down, and that decision must win.
 *
 * Written once and used by both radios' supervisors. It was inline in the FlexRadio's
 * and would otherwise have been copied verbatim into the Icom's, which is how two
 * resume paths drift apart and only one of them gets the next fix.
 */
async function resumeHeldAutoMode(): Promise<void> {
  const resume = autoResumeMode;
  if (!resume || resume === "off") return;
  autoResumeMode = null;

  if (!(await transmitArmed())) {
    console.log(`[radio] not resuming auto "${resume}": ${transmitGateKey(activeRadio)} is off`);
    return;
  }
  const a = activeAuto();
  if (!a) return;
  gateAutomation(a, automationGate).setMode(resume);
  // Carry the original run forward so the wall-clock watchdog still bounds the whole
  // session across the outage.
  activeGuards?.beginRun(autoRunStartedAt ?? undefined, autoQsosThisRun);
  console.log(
    `[radio] resumed auto "${resume}" (run continues from ${
      autoRunStartedAt ? new Date(autoRunStartedAt).toISOString() : "now"
    }, ${autoQsosThisRun} QSOs so far)`,
  );
}

/**
 * HALT: the contact in progress, any automatic mode and any tune carrier, all stopped, and
 * the automatic mode SAVED as off.
 *
 * Unsaved, the stored mode outlived the halt and the next bridge restart (a deploy, the
 * watchdog) resumed the hunt the operator had stopped: N9ABC, 2026-10-20. One function so the
 * HALT button and the no-power recovery cannot drift into two different meanings of "stop".
 */
async function haltOperating(why: string): Promise<void> {
  activeAuto()?.setMode("off");
  const saved = persistAutoMode("off");
  void stopFlexTune(why);
  await activeQso()?.halt();
  await saved;
}

/** Resolves after `ms` whatever `p` does, so a dead socket cannot hold up an exit. */
async function atMost(p: Promise<unknown>, ms: number): Promise<void> {
  await Promise.race([p.catch(() => {}), new Promise((r) => setTimeout(r, ms))]);
}

/**
 * Exit so PM2 restarts the bridge, emailing first. The liveness watchdogs and the no-power
 * recovery all end here.
 *
 * UNKEYS FIRST, as /restart does: exiting mid-transmission leaves the finals keyed until the
 * radio's own timeout notices. Bounded, because the reason for restarting may well be a link
 * that no longer answers.
 *
 * The email races a 3 s cap, then the process goes regardless: the restart is the actual
 * remedy and must not wait on a mail server. The alert has no matching clear - a successful
 * restart IS the recovery, and the fresh process has no memory of raising it, which is the
 * correct amnesia. Every restart mails, cooldown or not: two in an evening is a materially
 * worse situation than one, and the whole value of the second message is that it is the
 * second.
 */
function exitForRestart(key: string, subject: string, lines: string[]): void {
  // Nothing keys in the seconds this spends unkeying and mailing: not a hunt's next window,
  // not a Call pressed at the wrong moment. Shut for good - only the fresh process reopens it.
  closeTransmitGateForExit();
  void (async () => {
    await atMost(
      (async () => {
        await stopFlexTune("restart");
        await activeTx?.unkey();
      })(),
      2_000,
    );
    await atMost(raiseAlert(key, subject, lines, { always: true }), 3_000);
  })().finally(() => setTimeout(() => process.exit(1), 250));
}

/**
 * When the bridge last restarted itself for no power out. State, not configuration, written
 * straight to the table like the resume mode above, so it survives the very restart it records
 * and the next run can tell that a restart was already tried.
 */
const KEY_NO_POWER_RESTART_AT = "bridge.noPowerRestartAt";
/** No-power transmissions in a row so far. See noPowerRecovery. */
let noPowerRun = 0;
/** Set once a recovery has begun, so a verdict arriving mid-exit cannot start a second one. */
let noPowerRecovering = false;

/**
 * A transmission has been judged: count it, and act if a run of them made no power.
 *
 * FlexRadio only. The Icom feeds NoPowerWatch meter readings but has no key and unkey hook
 * into it, so it never produces a verdict and this never sees one from it.
 */
async function onNoPowerVerdict(verdict: NoPowerVerdict | null): Promise<void> {
  if (noPowerRecovering || !verdict) return;
  // A database that cannot be read cannot say whether a restart was already tried, and a
  // restart that might be the tenth in a row is not one to make. So an unreadable setting
  // still counts the run, on the defaults, and ends it with auto off rather than an exit.
  let unreadable = false;
  let cfg: NoPowerRecoveryConfig;
  let lastAt: number | null = null;
  try {
    cfg = noPowerRecoveryConfig({
      enabled: await getBooleanSetting("bridge.watchdog.noPower.enabled", true),
      after: await getNumberSetting("bridge.watchdog.noPower.after", NO_POWER_RECOVERY_DEFAULTS.after),
      windowMinutes: await getNumberSetting(
        "bridge.watchdog.noPower.windowMinutes",
        NO_POWER_RECOVERY_DEFAULTS.windowMinutes,
      ),
      restartAllowed: await getBooleanSetting("bridge.watchdog.enabled", true),
    });
    const lastRaw = await getSetting(KEY_NO_POWER_RESTART_AT);
    const lastParsed = lastRaw ? Date.parse(lastRaw) : NaN;
    lastAt = Number.isFinite(lastParsed) ? lastParsed : null;
  } catch (err) {
    console.error(`[bridge] no-power recovery could not read its settings: ${err instanceof Error ? err.message : err}`);
    unreadable = true;
    cfg = noPowerRecoveryConfig({ enabled: true, ...NO_POWER_RECOVERY_DEFAULTS, restartAllowed: false });
  }
  const now = Date.now();
  const before = noPowerRun;
  const step = noPowerRecovery(noPowerRun, verdict, cfg, lastAt, now);
  noPowerRun = step.run;
  if (step.action === "none") return;
  noPowerRecovering = true;
  const count = before + 1;

  if (step.action === "restart") {
    const subject = `Bridge restarted itself (${count} transmissions in a row with no power out)`;
    console.error(`[bridge] ${subject} - unkeying and exiting so PM2 restarts it with a fresh connection to the radio`);
    // What was running or waiting for its window is stopped first, so nothing automated keys
    // while the restart is recorded. The automatic mode is stopped in memory only - the saved
    // one is what resumes after the restart, which is the point of restarting. exitForRestart
    // then shuts the gate for good.
    activeAuto()?.setMode("off");
    js8Sender.cancel();
    await atMost(activeQso()?.halt() ?? Promise.resolve(), 2_000);
    // Recorded BEFORE exiting, or the loop guard would never see it - and only a restart that
    // WAS recorded goes ahead. One that was not would leave the next process blind to it, and
    // PM2 restarts anything that ran past min_uptime, so a database that took writes badly
    // would turn into keying blind and restarting every few minutes for as long as it lasted.
    // Bounded, so a database that does not answer cannot hold the station either way.
    const value = new Date(now).toISOString();
    let recorded = false;
    await atMost(
      writeRadioState(KEY_NO_POWER_RESTART_AT, value)
        .then(() => {
          recorded = true;
          invalidateSettingsCache();
        })
        .catch((err: unknown) => {
          console.error(`[bridge] could not record the no-power restart: ${err instanceof Error ? err.message : err}`);
        }),
      3_000,
    );
    if (recorded) {
      exitForRestart("no-power", subject, [
        `The radio keyed ${count} times in a row and reported no forward power out each time.`,
        "The usual cause is traffic between the bridge and the radio stalling, which loses the transmit audio, so the bridge unkeyed and exited for PM2 to restart it with a fresh connection. A running automatic mode resumes on its own after the restart.",
        `If it happens again within ${Math.round(cfg.windowMs / 60_000)} minutes the bridge will not restart a second time: it turns the automatic mode off instead.`,
      ]);
      return;
    }
    await turnAutoOffForNoPower(count, "the restart could not be recorded, so it could not be told from a restart loop");
    return;
  }

  // AUTO OFF: a restart was already tried and did not cure it (or the bridge may not restart
  // itself). Stop transmitting, saved, and stay up so the operator can see why.
  const why = unreadable
    ? "the bridge could not read its settings, so it could not tell whether a restart was already tried"
    : cfg.restartAllowed
      ? `a restart ${Math.max(0, Math.round((now - (lastAt ?? now)) / 60_000))} min ago did not help`
      : "restarting is off (bridge.watchdog.enabled)";
  await turnAutoOffForNoPower(count, why);
}

/**
 * The end of a no-power run that does not restart: auto off and saved off, the alarm kept up
 * with the reason, an alert, and the bridge left running so the operator can see why.
 */
async function turnAutoOffForNoPower(count: number, why: string): Promise<void> {
  console.error(`[bridge] ${count} transmissions in a row with no power out and ${why} - automatic mode turned off`);
  // HALT's own steps. Bounded, because the likely cause is a link to the radio that has
  // stopped answering, and an unkey waiting on it must not keep the alarm off the screen.
  // The automatic mode is off before the first await inside, whatever happens after.
  await atMost(haltOperating("no power out"), 3_000);
  autoResumeMode = null;
  disarmRestoreAuto = "off";
  const note = `automatic mode was turned off after ${count} transmissions in a row with no power out`;
  const i = status.txWarnings.findIndex((w) => w.includes(NO_POWER_TAG));
  status.txWarnings =
    i >= 0
      ? status.txWarnings.map((w, j) => (j === i ? `${w} - ${note}` : w))
      : [`${NO_POWER_TAG}: ${note}`, ...status.txWarnings];
  broadcast({ kind: "status", status });
  void raiseAlert(
    "no-power-auto-off",
    `Automatic mode turned off (${count} transmissions in a row with no power out)`,
    [
      `The radio keyed ${count} times in a row and reported no forward power out each time, and ${why}.`,
      "The automatic mode is off and saved as off, so it will not resume after a restart. The bridge is still running.",
      "Check the radio's transmit path - the TX slice mode, the DAX TX channel, the antenna, and the network between the bridge and the radio - then start it again from the Rig page.",
    ],
    { always: true },
  );
  noPowerRecovering = false;
}

/** The flex rig-control connection, for settings like RF power. */
let flexRig: FlexClient | null = null;

/** Set by startFlexSource alongside the QSO controller. */
let activeAuto: () => AutoOperator | null = () => null;

/**
 * The GUI-client connection (the decode path's). Radio-changing commands go
 * through THIS one: the radio silently ignores several settings from non-GUI
 * clients — rfpower among them — exactly as it silently discarded TX audio.
 */
let flexGuiClient: FlexClient | null = null;

function broadcast(event: unknown): void {
  // Every status leaving the process carries the current link measurement. Done here,
  // at the one door status messages go through, rather than at each of the dozen call
  // sites that broadcast a status — one forgotten site would show a link stuck at
  // whatever it was when that code path last ran.
  const kind = (event as { kind?: string })?.kind;
  if (kind === "status") refreshLinkStatus();
  const payload = JSON.stringify(event);

  for (const ws of clients) {
    // See lib/radio/broadcast-policy.ts for what each outcome means and the measurements
    // behind the thresholds. The decision lives there so it can be asserted without
    // importing this module, which starts a radio.
    const action = broadcastAction({
      kind,
      bufferedAmount: ws.bufferedAmount,
      isOpen: ws.readyState === ws.OPEN,
    });
    if (action === "skip") continue;
    if (action === "terminate") {
      // Terminated, not merely forgotten: dropping the reference would leave the queue
      // attached to a live socket and reclaim nothing, which is the fault itself.
      clients.delete(ws);
      try {
        ws.terminate();
      } catch {
        /* already gone */
      }
      continue;
    }
    try {
      ws.send(payload);
    } catch {
      clients.delete(ws);
    }
  }
}

/**
 * What has been worked, for award-aware hunting.
 *
 * Distinct-value queries rather than loading rows: at 26 k QSOs the difference
 * is a few milliseconds against a few hundred, and the auto operator asks for
 * this whenever the cache expires.
 */
// ---------------------------------------------------------------------------
// Decode persistence
// ---------------------------------------------------------------------------

/**
 * Decodes arrive in bursts — an FT8 cycle can produce 30+ in the same instant —
 * so they are queued and flushed together rather than issuing an INSERT each.
 */
const pending: {
  timestamp: Date;
  freqOffset: number;
  snr: number;
  message: string;
  mode: string;
  band: string;
}[] = [];

let flushTimer: NodeJS.Timeout | null = null;

function queueDecode(row: (typeof pending)[number]): void {
  pending.push(row);
  if (flushTimer) return;
  flushTimer = setTimeout(() => void flushDecodes(), 1_000);
}

async function flushDecodes(): Promise<void> {
  flushTimer = null;
  if (pending.length === 0) return;

  const batch = pending.splice(0, pending.length);
  try {
    await prisma.digitalDecode.createMany({ data: batch });
  } catch (err) {
    // Losing decodes is survivable — they are a live feed, not log data — but it
    // must be visible rather than silent.
    console.error(
      `[bridge] failed to persist ${batch.length} decode(s):`,
      err instanceof Error ? err.message : err,
    );
  }
}

// ---------------------------------------------------------------------------
// Message handling
// ---------------------------------------------------------------------------

function onStatus(msg: StatusMsg): void {
  status.decoderId = msg.id;
  status.dialFrequency = msg.dialFrequency || null;
  status.band = msg.dialFrequency ? freqToBand(msg.dialFrequency) : null;
  status.mode = msg.mode || null;
  status.subMode = msg.subMode || null;
  status.dxCall = msg.dxCall;
  status.deCall = msg.deCall;
  js8Replier.configure({ mycall: msg.deCall ?? "", mygrid: msg.deGrid ?? "" });
  status.deGrid = msg.deGrid;
  status.transmitting = msg.transmitting;
  status.decoding = msg.decoding;
  status.txEnabled = msg.txEnabled;
  status.txMessage = msg.txMessage;
  status.rxDF = msg.rxDF;
  status.txDF = msg.txDF;

  broadcast({ kind: "status", status });
}

async function onDecode(msg: DecodeMsg): Promise<void> {
  // The decoder re-sends its whole list on request; only new lines are logged.
  if (!msg.isNew) return;

  const timestamp = decodeTimeToDate(msg.time);
  const band = status.dialFrequency ? freqToBand(status.dialFrequency) : null;

  // The submode is the useful label: WSJT-X reports FT4 as MFSK/FT4, and a feed
  // showing "MFSK" tells an operator nothing.
  const mode = (msg.mode || status.subMode || status.mode || "FT8").toUpperCase();

  const event = {
    kind: "decode" as const,
    timestamp: timestamp.toISOString(),
    snr: msg.snr,
    deltaTime: msg.deltaTime,
    freqOffset: msg.deltaFrequency,
    mode,
    band,
    message: msg.message,
    callsign: callsignFromMessage(msg.message),
    lowConfidence: msg.lowConfidence,
  };

  recentDecodes.push(event);
  if (recentDecodes.length > RECENT_LIMIT) recentDecodes.shift();

  broadcast(event);

  void decodeCsv?.append([
    {
      at: timestamp,
      band,
      mode,
      snr: msg.snr,
      dt: msg.deltaTime,
      offsetHz: msg.deltaFrequency,
      dialHz: status.dialFrequency,
      message: msg.message,
      callsign: callsignFromMessage(msg.message),
      radio: status.radio?.model ?? null,
    },
  ]);

  // A decode with no resolvable band can't be attributed, and DigitalDecode.band
  // is required — skip persistence rather than inventing one.
  if (band) {
    queueDecode({
      timestamp,
      freqOffset: msg.deltaFrequency,
      snr: msg.snr,
      message: msg.message.slice(0, 128),
      mode: mode.slice(0, 12),
      band,
    });
  }
}

/** Guards against the decoder re-sending a QSOLogged for the same contact. */
const recentlyLogged = new Map<string, number>();
const RESEND_WINDOW_MS = 60_000;

async function onQsoLogged(msg: QSOLoggedMsg): Promise<void> {
  broadcast({
    kind: "logged",
    callsign: msg.dxCall,
    grid: msg.dxGrid,
    mode: msg.mode,
    frequency: msg.txFrequency,
    at: (msg.dateTimeOn ?? new Date()).toISOString(),
  });

  if (!(await getBooleanSetting("wsjtx.autoLog", false))) {
    console.log(
      `[bridge] QSOLogged ${msg.dxCall} ignored — auto-log is off (Settings → External decoder)`,
    );
    return;
  }

  const band = freqToBand(msg.txFrequency || status.dialFrequency || 0);
  if (!band) {
    console.warn(
      `[bridge] cannot auto-log ${msg.dxCall}: ${msg.txFrequency} Hz is in no amateur band`,
    );
    return;
  }

  // WSJT-X reports FT4 as MFSK; the submode is what belongs in the log. Resolved HERE,
  // above the dedup key, and that placement is the entire fix.
  const mode = normaliseMode(msg.mode);
  const callsign = normaliseCallsign(msg.dxCall);

  // THE KEY MUST BE MADE OF WHAT GETS STORED, and it was not.
  //
  // It read `${msg.dxCall}|${band}|${msg.mode}` — the RAW fields — while the row it was
  // protecting stored `msg.dxCall.toUpperCase()` and `normaliseMode(msg.mode)`. So every
  // spelling of the same contact was a different key and none of them collided:
  //
  //     msg.mode "MFSK"  -> key ...|MFSK  -> stored mode FT4
  //     msg.mode "FT4"   -> key ...|FT4   -> stored mode FT4
  //     msg.dxCall "kb1qaa" -> key kb1qaa|... -> stored callsign KB1QAA
  //
  // Any two of those inside the window both got written, as two rows identical in the
  // columns anybody looks at. Reported from another station as three log entries per
  // callsign on FT4, one carrying the grid and the others not.
  //
  // This is the same fault as the frequency guard in 1.164.0 and the deploy check in
  // 1.170.4: a guard keyed on a value that is not the value it is guarding. The window
  // was never the problem — it was watching for a collision that could not happen.
  const key = logDedupKey(msg.dxCall, band, msg.mode);
  const now = Date.now();
  if (now - (recentlyLogged.get(key) ?? 0) < RESEND_WINDOW_MS) return;
  recentlyLogged.set(key, now);

  // Attribution: prefer a station whose callsign matches the decoder's own, so a
  // multi-station install logs to the right one.
  // The active station first when the decoder is calling as it, so two stations sharing a
  // callsign (K9EX at two grids) log to the one actually on the air.
  const myCall = (msg.myCall ?? status.deCall ?? "").toUpperCase();
  const active = await activeStation();
  // A decoder calling as a callsign no station has is NOT logged to the active station
  // anyway - that would put somebody else's contact in this station's log and upload it with
  // this station's accounts. Only a decoder that names no callsign falls back to the active one.
  const station =
    (active && (!myCall || active.callsign.toUpperCase() === myCall) ? active : null) ??
    (myCall ? await prisma.station.findFirst({ where: { callsign: myCall }, orderBy: { createdAt: "asc" } }) : active);

  if (!station) {
    console.warn(
      myCall
        ? `[bridge] not auto-logging ${msg.dxCall}: the decoder is calling as ${myCall}, which no station here is — add a ${myCall} station or fix the decoder's callsign`
        : `[bridge] cannot auto-log ${msg.dxCall}: no station exists — create one first`,
    );
    return;
  }

  const startTime = msg.dateTimeOn ?? new Date();

  try {
    await prisma.qso.create({
      data: {
        callsign,
        band,
        freqHz: BigInt(msg.txFrequency || 0),
        mode,
        startTime,
        endTime: msg.dateTimeOff ?? null,
        rstSent: msg.reportSent || null,
        rstRcvd: msg.reportReceived || null,
        gridSquare: msg.dxGrid || null,
        // Null on this path unless a native source is also up: an external decoder
        // reports the contact but never says what radio it was driving.
        radio: status.radio?.model ?? null,
        notes: msg.comments || null,
        stationId: station.id,
        // Whoever is signed on at the radio. See lib/operators/shift.ts.
        operatorId: await operatorIdFor(station.id),
      },
    });
    // Log the stored mode, not the wire value — "MFSK" here while the log
    // holds "FT4" reads like a bug when it isn't.
    console.log(`[bridge] auto-logged ${msg.dxCall} on ${band} ${mode}`);
  } catch (err) {
    console.error(
      `[bridge] auto-log failed for ${msg.dxCall}:`,
      err instanceof Error ? err.message : err,
    );
  }
}

// ---------------------------------------------------------------------------
// UDP
// ---------------------------------------------------------------------------

async function startUdp(): Promise<dgram.Socket> {
  const port = await getNumberSetting("wsjtx.udpPort", 2237);
  const host = (await getSetting("wsjtx.udpHost")) ?? "0.0.0.0";

  const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });

  socket.on("error", (err) => {
    console.error("[bridge] UDP socket error:", err.message);
    markDisconnected();
  });

  socket.on("message", (buf, rinfo) => {
    const outcome = decodePacket(buf);

    if (!outcome.ok) {
      // bad-magic means something other than the decoder is talking to this port,
      // which is a configuration problem worth saying out loud once in a while.
      if (outcome.reason !== "bad-magic") {
        console.warn(
          `[bridge] undecodable packet from ${rinfo.address}:${rinfo.port} (${outcome.reason}: ${outcome.detail})`,
        );
      }
      return;
    }

    status.peer = { address: rinfo.address, port: rinfo.port };
    markConnected();

    const msg = outcome.message;
    switch (msg.type) {
      case WsjtxType.Heartbeat:
        status.decoderId = msg.id;
        break;
      case WsjtxType.Status:
        onStatus(msg);
        break;
      case WsjtxType.Decode:
        void onDecode(msg);
        break;
      case WsjtxType.QSOLogged:
        void onQsoLogged(msg);
        break;
      case WsjtxType.Close:
        markDisconnected();
        break;
      default:
        break;
    }
  });

  socket.bind(port, host, () => {
    try {
      // WSJT-X can be configured to multicast; joining is harmless when it isn't.
      socket.addMembership("224.0.0.1");
    } catch {
      /* unicast only */
    }
    console.log(`[bridge] listening for a WSJT-X decoder on udp://${host}:${port}`);
  });

  return socket;
}

function markConnected(): void {
  status.lastHeartbeat = Date.now();
  if (!status.connected) {
    status.connected = true;
    console.log("[bridge] external decoder connected");
    broadcast({ kind: "status", status });
  }
}

function markDisconnected(): void {
  if (status.connected) {
    status.connected = false;
    console.log("[bridge] the external decoder went quiet");
    broadcast({ kind: "status", status });
  }
}

// ---------------------------------------------------------------------------
// Control API + WebSocket
// ---------------------------------------------------------------------------

function sendJson(res: ServerResponse, code: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(text),
  });
  res.end(text);
}

// NO_SEQUENCER_MODES and noSequencerReason live in lib/radio/automation-gate.ts, beside the
// gate that keeps the schedule and the restart resume off those modes.

/**
 * The mode the operator chose by name. It holds while the dial moves where nothing has a
 * calling frequency (an RTTY segment) and lets go the moment the dial lands on another
 * mode's calling frequency, so FT8 at 14.074 still means FT8.
 */
let stickyMode: DigitalMode | null = null;
/** Where a mode was chosen by name: a modem holds while the dial stays near it. */
let stickyAtHz: number | null = null;

/**
 * Which mode to decode at `hz`: the one living there, unless the operator chose one by
 * name. Both radios use it; the Icom inferred from the dial alone, so a mode chosen away
 * from a calling frequency (RTTY in its segment, a modem anywhere) fell back to FT8.
 *
 * A mode chosen by name holds while the dial wanders where nothing has a calling
 * frequency (an RTTY segment), and lets go when the dial lands on one - unless the
 * chosen mode shares that frequency. JS8 and FT4 both sit on 18.104 and 50.318, and the
 * inference prefers FT4 there; a shared frequency is exactly where the choice has to
 * count, so the chosen mode stays and is certain. A modem (MFSK, DominoEX, MT63) has no
 * calling frequencies and is worked among the others', so it holds within 5 kHz of where
 * it was chosen whatever lives there.
 */
function decideMode(hz: number, radioInCw: boolean): ModeGuess {
  let inferred: ModeGuess = radioInCw ? { mode: "CW", certain: true, matched: null } : inferDigitalMode(hz);
  if (!radioInCw && stickyMode && isModemId(stickyMode) && stickyAtHz !== null && Math.abs(hz - stickyAtHz) <= 5_000) {
    return { mode: stickyMode, certain: false, matched: null };
  }
  if (stickyMode && inferred.certain && inferred.mode !== stickyMode) {
    const chosen = stickyMode;
    const shared = DIGITAL_FREQUENCIES.find((f) => f.mode === chosen && Math.abs(f.hz - hz) <= 500);
    if (shared) inferred = { mode: shared.mode, certain: true, matched: shared };
    else stickyMode = null;
  }
  return stickyMode && !inferred.certain ? { mode: stickyMode, certain: false, matched: null } : inferred;
}
/** The Icom's re-read of the dial and the mode, forced: set when its source starts. */
let icomRefresh: (() => void) | null = null;
/** The FlexRadio's: re-apply the active slice. Set when its source starts. */
let flexRefresh: (() => void) | null = null;

/**
 * Where the station was: dial, slice mode, and the mode chosen by name, saved as it
 * changes and read back at start.
 *
 * The bridge's slice belongs to its own connection to the FlexRadio, so the radio deletes
 * it when the bridge restarts, and the bridge used to recreate it at flex.defaultFreqHz -
 * 7.074 FT8. Every deploy moved the radio off whatever the operator was watching: four
 * times on 15 October, from 14.085 RTTY and 14.040 CW. Now a recreated slice comes back
 * where the last one was, in the same slice mode, with the same chosen mode.
 *
 * State, not configuration: written directly, never on the Settings page.
 */
const KEY_LAST_TUNE = "radio.lastTune";
interface LastTune {
  hz: number;
  sliceMode: string | null;
  sticky: DigitalMode | null;
  /** Where the sticky mode was chosen: a modem's 5 kHz hold is measured from it. */
  stickyAtHz?: number | null;
  at: number;
}
let lastTuneSaved = "";
let lastTuneTimer: NodeJS.Timeout | null = null;

async function readLastTune(): Promise<LastTune | null> {
  try {
    const raw = await getSetting(KEY_LAST_TUNE);
    if (!raw) return null;
    const t = JSON.parse(raw) as LastTune;
    if (!Number.isFinite(t.hz) || t.hz < 1_000_000 || t.hz > 60_000_000) return null;
    return t;
  } catch {
    return null;
  }
}

/** Saved a few seconds after the dial settles, and only when something changed. */
function saveLastTune(hz: number | null, sliceMode: string | null): void {
  if (!hz) return;
  const next = JSON.stringify({ hz, sliceMode, sticky: stickyMode, stickyAtHz });
  // A pending save is always superseded, including by a return to what is already saved:
  // a restored profile slice reports USB for a moment before the bridge puts it in CW,
  // and returning early here left that USB save queued - 1.201.8 saved it.
  if (lastTuneTimer) {
    clearTimeout(lastTuneTimer);
    lastTuneTimer = null;
  }
  if (next === lastTuneSaved) return;
  lastTuneTimer = setTimeout(() => {
    lastTuneTimer = null;
    const t: LastTune = { hz, sliceMode, sticky: stickyMode, stickyAtHz, at: Date.now() };
    const value = JSON.stringify(t);
    void writeRadioState(KEY_LAST_TUNE, value)
      .then(() => {
        lastTuneSaved = next;
      })
      .catch(() => {});
  }, 5_000);
  lastTuneTimer.unref?.();
}

/** RTTY tuning: the tone pair's centre and shift. The sideband comes from the slice. */
const rttyTuning = { centreHz: RTTY_CENTRE_HZ, shiftHz: RTTY_SHIFT_HZ, reverse: false, baud: 45.45 };
let rttyCode: { figures: "us" | "ita2"; usos: boolean; squelch: number } = { figures: "us", usos: true, squelch: 0.7 };
/** Set by the live source: recomputes the tones from the tuning and the slice's sideband. */
let rttyApply: (() => void) | null = null;

/** CW: the sending speed, and the pitch to fall back on when the radio has not said. */
const cwTuning = { pitchHz: 600, wpm: 20, thresholdDb: 16 };
/** Set by the live source: puts the decoder on the radio's pitch. */
let cwApply: (() => void) | null = null;

/** PSK31: the carrier the decoder listens on and sends at, the speed, and the squelch. */
const pskTuning: { centreHz: number; speed: PskSpeed; squelch: number; qpsk: boolean; pskr: boolean } = { centreHz: PSK31_CENTRE_HZ, speed: 31, squelch: 0.5, qpsk: false, pskr: false };
/** Set by the live source: hands the tuning to the demodulator. */
let pskApply: (() => void) | null = null;

/** Olivia: the centre of the tone set, the size, the code (Olivia or Contestia), and the synchroniser's threshold. */
const oliviaTuning: { centreHz: number; tones: OliviaTones; bandwidth: OliviaBandwidth; code: OliviaCode; threshold: number } = {
  centreHz: 1500,
  tones: 16,
  bandwidth: 500,
  code: "olivia",
  threshold: 4,
};
let oliviaApply: (() => void) | null = null;

/** Feld Hell: the carrier the receiver paints and the transmitter keys. */
const hellTuning: { centreHz: number; variant: HellVariant } = { centreHz: HELL_CENTRE_HZ, variant: "feld" };
let hellApply: (() => void) | null = null;

/**
 * The registered modems (MFSK, DominoEX, MT63): each one's centre and size, for the
 * session. A modem not yet set starts at its table defaults.
 */
const modemTuning = new Map<ModemId, { centreHz: number; sub: string }>();
let modemApply: ((id: ModemId) => void) | null = null;

/** A modem's tuning: as last set, or its defaults. */
function modemTuningFor(id: ModemId): { centreHz: number; sub: string } {
  const spec = modem(id);
  const t = modemTuning.get(id) ?? { centreHz: spec?.defaultCentreHz ?? 1500, sub: spec?.defaultSub ?? "" };
  modemTuning.set(id, t);
  return t;
}

/**
 * RSID, fldigi's mode identifier: what to do when one is heard, and whether to send one
 * before each line. Starting values from Settings (rsid.receive, rsid.transmit).
 */
const rsidTuning: { receive: "switch" | "notify" | "off"; transmit: boolean } = { receive: "switch", transmit: false };
/** The last RSID heard, for the page; and the last one sent, so our own is never obeyed. */
let rsidLast: (RsidHeard & { at: number; switched: boolean }) | null = null;
let rsidSent: { code: number; at: number } | null = null;

/** JTTY: where the transmitter puts its lowest tone. */
const jttyTuning = { txHz: JTTY_DEFAULT_HZ };
function jttyApply(): void {
  status.jtty = { txHz: jttyTuning.txHz };
}
/**
 * The last minute or so of painted Hell columns, sent to a page that connects so it opens
 * on the page so far rather than a blank one. 17.5 columns a second, 28 bytes each.
 */
const HELL_BACKLOG_COLUMNS = Math.round(HELL_COLUMN_RATE * 90);
/** `tx` has a byte a column: 1 where the column is one we sent, painted in its own colour. */
let hellBacklog: { rows: number; data: Buffer; tx: Buffer } | null = null;

/**
 * Columns for the page, received or sent. While we transmit, received columns are dropped
 * and the page gets ours instead, so the tape reads as the conversation: a FlexRadio's DAX
 * is silent while keyed, and the Icom's receiver is not fed, so nothing is lost.
 */
function onHellColumns(e: { rows: number; data: Uint8Array; at: number }, tx = false): void {
  if (!tx && hellEcho) return;
  const add = Buffer.from(e.data);
  const flags = Buffer.alloc(Math.floor(add.length / e.rows), tx ? 1 : 0);
  const same = hellBacklog && hellBacklog.rows === e.rows;
  const all = Buffer.concat([same ? hellBacklog!.data : Buffer.alloc(0), add]);
  const allTx = Buffer.concat([same ? hellBacklog!.tx : Buffer.alloc(0), flags]);
  const keep = HELL_BACKLOG_COLUMNS * e.rows;
  hellBacklog = {
    rows: e.rows,
    data: all.length > keep ? all.subarray(all.length - keep) : all,
    tx: allTx.length > HELL_BACKLOG_COLUMNS ? allTx.subarray(allTx.length - HELL_BACKLOG_COLUMNS) : allTx,
  };
  broadcast({ kind: "hell-cols", rows: e.rows, data: add.toString("base64"), at: e.at, ...(tx ? { tx: true } : {}) });
}

/** Painting a line we are sending, or null. */
let hellEcho: NodeJS.Timeout | null = null;

/**
 * Paint what we send, as we send it: the line's own columns, at the mode's speed, into the
 * same page as what is received. Two rows an element, full ink or paper, the same 28 rows a
 * column the receiver paints.
 */
function startHellEcho(text: string, variant: HellVariant, delayMs = 0): void {
  stopHellEcho();
  const painted = hellPaintedColumns(text);
  const rows = HELL_RX_ROWS;
  const total = painted.length / rows;
  const rate = HELL_VARIANTS.find((v) => v.id === variant)?.columnRate ?? HELL_COLUMN_RATE;
  // After the RSID, when one goes first: the line starts when its own audio does.
  const t0 = Date.now() + delayMs;
  let sent = 0;
  const tick = () => {
    const due = Math.max(0, Math.min(total, Math.floor(((Date.now() - t0) / 1000) * rate)));
    if (due > sent) {
      onHellColumns({ rows, data: painted.slice(sent * rows, due * rows), at: Date.now() }, true);
      sent = due;
    }
    if (sent >= total) stopHellEcho();
  };
  hellEcho = setInterval(tick, 200);
}

function stopHellEcho(): void {
  if (hellEcho) clearInterval(hellEcho);
  hellEcho = null;
}

/** The last few thousand characters of stream text, replayed to a page that connects. */
const STREAM_TEXT_MAX = 8_000;
let streamText = "";

/** What the stream modes need from a radio source: their options. The FlexRadio and the Icom both have them. */
interface StreamTuningTarget {
  setRttyOptions(opts: Extract<StreamOptions, { mode: "RTTY" }>): void;
  setCwOptions(opts: Extract<StreamOptions, { mode: "CW" }>): void;
  setPskOptions(opts: Extract<StreamOptions, { mode: "PSK31" }>): void;
  setOliviaOptions(opts: Extract<StreamOptions, { mode: "OLIVIA" }>): void;
  setHellOptions(opts: Extract<StreamOptions, { mode: "HELL" }>): void;
  setModemOptions(opts: Extract<StreamOptions, { sub: string }>): void;
}

/**
 * Point the stream modes' apply hooks at a source. Was written inline in the FlexRadio's
 * start-up, so on the Icom every hook stayed null: the carrier was never reported, the
 * demodulators kept their defaults, and Send refused for want of a tuning.
 */
function wireStreamTuning(source: StreamTuningTarget, cwPitchFromRadio: () => number | null): void {
  rttyApply = () => {
    const sideband: "USB" | "LSB" = /LSB|DIGL/i.test(status.mode ?? "") ? "LSB" : "USB";
    const normal = rttyTones(rttyTuning.centreHz, rttyTuning.shiftHz, sideband);
    // Reverse swaps the two: for a station whose mark is the lower tone.
    const tones = rttyTuning.reverse ? { markHz: normal.spaceHz, spaceHz: normal.markHz } : normal;
    source.setRttyOptions({ mode: "RTTY", ...tones, ...rttyCode, baud: rttyTuning.baud });
    status.rtty = {
      centreHz: rttyTuning.centreHz,
      shiftHz: rttyTuning.shiftHz,
      sideband,
      ...tones,
      reverse: rttyTuning.reverse,
      baud: rttyTuning.baud,
    };
  };
  // The CW decoder listens where the radio's sidetone is. The pitch arrives in the
  // transmit status when the radio reports it; the setting stands in until then.
  cwApply = () => {
    const fromRadio = cwPitchFromRadio();
    const pitchHz = fromRadio ?? cwTuning.pitchHz;
    source.setCwOptions({ mode: "CW", pitchHz, wpm: cwTuning.wpm, thresholdDb: cwTuning.thresholdDb });
    status.cw = { pitchHz, wpm: cwTuning.wpm, pitchFromRadio: fromRadio !== null };
  };
  pskApply = () => {
    source.setPskOptions({ mode: "PSK31", centreHz: pskTuning.centreHz, speed: pskTuning.speed, qpsk: pskTuning.qpsk, pskr: pskTuning.pskr, squelch: pskTuning.squelch });
    status.psk = { centreHz: pskTuning.centreHz, speed: pskTuning.speed, qpsk: pskTuning.qpsk, pskr: pskTuning.pskr };
  };
  oliviaApply = () => {
    source.setOliviaOptions({
      mode: "OLIVIA",
      centreHz: oliviaTuning.centreHz,
      tones: oliviaTuning.tones,
      bandwidth: oliviaTuning.bandwidth,
      code: oliviaTuning.code,
      syncThreshold: oliviaTuning.threshold,
    });
    status.olivia = {
      centreHz: oliviaTuning.centreHz,
      tones: oliviaTuning.tones,
      bandwidth: oliviaTuning.bandwidth,
      code: oliviaTuning.code,
    };
  };
  hellApply = () => {
    source.setHellOptions({ mode: "HELL", centreHz: hellTuning.centreHz, variant: hellTuning.variant });
    status.hell = { centreHz: hellTuning.centreHz, variant: hellTuning.variant };
  };
  modemApply = (id: ModemId) => {
    const spec = modem(id);
    if (!spec) return;
    const t = modemTuningFor(id);
    const sub = modemSub(spec, t.sub);
    source.setModemOptions({ mode: id, centreHz: t.centreHz, sub: sub.id });
    status.modem = { mode: id, centreHz: t.centreHz, sub: sub.id, label: sub.label, bandwidthHz: sub.bandwidthHz };
  };
}

/** Call the apply hook for the stream mode now in force, if it is one. */
function applyStreamTuning(mode: string | null): void {
  if (mode === "RTTY") rttyApply?.();
  if (mode === "CW") cwApply?.();
  if (mode === "PSK31") pskApply?.();
  if (mode === "OLIVIA") oliviaApply?.();
  if (mode === "HELL") hellApply?.();
  if (mode === "JTTY") jttyApply();
  if (isModemId(mode)) modemApply?.(mode);
}

/**
 * The stream modes' events, from either radio: text as it completes, the heartbeat (the
 * liveness beat while streaming, since no window arrives), SSTV, Hell's columns and JTTY's
 * station tags.
 */
function wireStreamEvents(source: Pick<NodeJS.EventEmitter, "on">, beat: () => void): void {
  source.on("text", (t: { mode: string; text: string; at: number }) => {
    streamText = (streamText + t.text).slice(-STREAM_TEXT_MAX);
    broadcast({ kind: "text", mode: t.mode, text: t.text, at: t.at });
  });
  source.on("stream", (h: Record<string, unknown>) => {
    beat();
    broadcast({ kind: "stream", ...h });
  });
  source.on("sstv", (e: SstvEvent) => onSstvEvent(e));
  source.on("hell", (e: { rows: number; data: Uint8Array; at: number }) => onHellColumns(e));
  // Each JTTY message as a station tag for the waterfall; its text came as `text`.
  source.on("jtty", (m: { hz: number; snr: number; text: string; complete: boolean; at: number }) =>
    broadcast({ kind: "jtty-msg", hz: m.hz, snr: m.snr, text: m.text, complete: m.complete, at: m.at }),
  );
  source.on("rsid", (h: RsidHeard & { at: number }) => void onRsidHeard(h));
}

/** Put the settings and the last RSID on the status the page reads. */
function publishRsid(): void {
  status.rsid = {
    receive: rsidTuning.receive,
    transmit: rsidTuning.transmit,
    last: rsidLast
      ? { name: rsidLast.name, hz: rsidLast.hz, at: rsidLast.at, supported: !!rsidLast.mode, switched: rsidLast.switched }
      : null,
  };
}

/**
 * An RSID heard. Shown on the page whatever the setting; with "switch", and a mode we have,
 * the decoder goes to that mode at that frequency, as fldigi does with RxID on.
 */
async function onRsidHeard(h: RsidHeard & { at: number }): Promise<void> {
  if (rsidTuning.receive === "off" || h.eot) return;
  // Never our own: the Icom hears its own transmission, and a FlexRadio's DAX may too.
  if (status.transmitting) return;
  if (rsidSent && rsidSent.code === h.code && h.at - rsidSent.at < 60_000) return;
  rsidLast = { ...h, switched: false };
  console.log(`[rsid] heard ${h.name} at ${h.hz} Hz${h.mode ? "" : " (a mode DigiShack does not have)"}`);
  if (rsidTuning.receive === "switch" && h.mode) rsidLast.switched = await applyRsid(h);
  publishRsid();
  broadcast({ kind: "rsid", name: h.name, hz: h.hz, at: h.at, supported: !!h.mode, switched: rsidLast.switched });
  broadcast({ kind: "status", status });
}

/** Switch to what an RSID announced: its mode, its size or speed, and its frequency. */
async function applyRsid(h: RsidHeard): Promise<boolean> {
  const m = h.mode;
  if (!m) return false;
  const hz = Math.round(h.hz);
  if (m.mode !== "CW" && (hz < 300 || hz > 2800)) return false;
  switch (m.mode) {
    case "PSK31":
      pskTuning.speed = m.speed;
      pskTuning.qpsk = m.qpsk ?? false;
      pskTuning.pskr = m.pskr ?? false;
      pskTuning.centreHz = hz;
      break;
    case "RTTY":
      rttyTuning.baud = m.baud;
      rttyTuning.shiftHz = m.shiftHz;
      rttyTuning.centreHz = hz;
      break;
    case "OLIVIA":
      oliviaTuning.code = m.code;
      oliviaTuning.tones = m.tones;
      oliviaTuning.bandwidth = m.bandwidth;
      oliviaTuning.centreHz = hz;
      break;
    case "HELL":
      hellTuning.variant = m.variant;
      hellTuning.centreHz = hz;
      break;
    case "CW":
      break;
    default:
      // A registered modem: its size and centre.
      if (isModemId(m.mode)) modemTuning.set(m.mode, { centreHz: hz, sub: m.sub });
      break;
  }
  const dial = status.dialFrequency;
  if (dial === null) return false;
  if (m.mode === "CW") {
    // CW sends at the dial: put the signal on the pitch, as a click on it does.
    const r = await tuneTo(Math.round(dial + hz - cwTuning.pitchHz), "CW");
    return r.ok;
  }
  if (status.subMode === m.mode) {
    applyStreamTuning(m.mode);
    return true;
  }
  // Another mode: chosen by name where the dial is, as the mode picker chooses one.
  const r = await tuneTo(dial, m.mode);
  return r.ok;
}

/** JS8 frames joined into messages, per frequency, as a receiver must. */
const js8Assembler = new Js8MessageAssembler();

/**
 * A JS8 window's decodes: heartbeats and CQs to PSKReporter (they carry a callsign and
 * usually a grid, which is exactly a spot), every frame joined into messages, and each
 * finished message to the page as a line of stream text.
 */
function onJs8Decodes(
  decodes: { message: string; snr: number; freqOffset: number; js8?: Js8DecodeExtra }[],
  windowStart: Date,
): void {
  const now = windowStart.getTime();
  for (const d of decodes) {
    const x = d.js8;
    if (!x) continue;
    const station = js8StationOf(x);
    if (pskUploader && status.dialFrequency && x.kind === "heartbeat" && station) {
      if (!(status.deCall && station.toUpperCase() === status.deCall.toUpperCase())) {
        pskUploader.add({
          callsign: station,
          grid: x.grid ?? null,
          freqHz: status.dialFrequency + d.freqOffset,
          snr: d.snr,
          mode: "JS8",
          at: windowStart,
        });
      }
    }
    const parsed = {
      kind: x.kind as Js8ParsedFrame["kind"],
      display: d.message,
      from: x.from,
      to: x.to,
      grid: x.grid,
      text: x.text,
      first: x.first,
      last: x.last,
    };
    const done = js8Assembler.push(parsed, d.freqOffset, now);
    if (done) emitJs8Message(done.hz, done.text, windowStart);
  }
  for (const stale of js8Assembler.expire(now, 90_000)) emitJs8Message(stale.hz, stale.text + " …", windowStart);

  // Automatic replies, from what this window heard.
  if (js8Replier.level !== "off" && status.deCall) {
    const heard = decodes
      .filter((d) => d.js8)
      .map((d) => ({ ...d.js8!, snr: d.snr }));
    const lines = js8Replier.repliesFor(heard);
    for (const line of lines) {
      if (!js8ReplyQueue.includes(line)) js8ReplyQueue.push(line);
      console.log(`[js8] will reply: ${line}`);
    }
    // A short, random delay: every station that heard the same heartbeat answers in the
    // next window, and two answering on the same boundary at the same offset collide.
    if (lines.length > 0) scheduleJs8Pump(500 + Math.floor(Math.random() * 6_000));
  }
}

function emitJs8Message(hz: number, text: string, at: Date): void {
  const hh = String(at.getUTCHours()).padStart(2, "0");
  const mm = String(at.getUTCMinutes()).padStart(2, "0");
  const line = `${hh}:${mm} ${Math.round(hz)} Hz  ${text}\n`;
  streamText = (streamText + line).slice(-STREAM_TEXT_MAX);
  broadcast({ kind: "text", mode: "JS8", text: line, at: at.getTime() });
}

/**
 * The station a decode row names. For a JS8 frame it is the sender the message layer
 * read; the FT8 parser, given "N0QAA: KQ4QAA HEARTBEAT SNR -18", names KQ4QAA, the station
 * being answered, which 1.197.0 did on the air. Everything else is the FT8 parser's call.
 */
function rowCallsign(d: { message: string; js8?: Js8DecodeExtra }): string | null {
  return d.js8 ? js8StationOf(d.js8) : callsignFromMessage(d.message);
}

/**
 * Put the radio on a band's calling frequency for a mode, as the mode chips do and as the
 * automation gate does before a scheduled start. Chosen by name: the mode holds while the
 * dial moves where nothing has a calling frequency, and a FlexRadio slice follows CW in
 * and out as a modulation.
 */
async function tuneToCalling(
  band: string,
  mode: DigitalMode,
): Promise<{ ok: true; hz: number } | { ok: false; code: number; error: string; hz?: number }> {
  const hz = callingFrequencyHz(band, mode, ituRegionFromGrid(status.deGrid));
  if (hz === null) return { ok: false, code: 404, error: `No ${mode} calling frequency is listed for ${band}` };
  return tuneTo(hz, mode);
}

/**
 * The radio to `hz`, decoding `mode`: the mode chosen by name, the slice in the
 * modulation the mode needs. The mode picker's tune, and an RSID's switch.
 */
async function tuneTo(
  hz: number,
  mode: DigitalMode,
): Promise<{ ok: true; hz: number } | { ok: false; code: number; error: string; hz?: number }> {
  // Chosen by name: holds while the dial moves where nothing has a calling frequency.
  stickyMode = mode;
  stickyAtHz = hz;

  if (status.source === "icom") {
    if (!icomSource) return { ok: false, code: 503, error: "The Icom is not connected", hz };
    try {
      await icomSource.setFrequencyHz(hz);
      // The dial may not have moved (a mode chosen where it is): re-read it now either way.
      icomRefresh?.();
      // A digital calling frequency implies the mode. The transmitter sets this
      // before every transmission anyway; doing it here means the RECEIVER is
      // right too, which is what decodes depend on.
      await icomSource.setDataMode().catch(() => {});
      return { ok: true, hz };
    } catch (err) {
      return { ok: false, code: 502, error: err instanceof Error ? err.message : "The radio would not tune", hz };
    }
  }

  if (status.source === "flex") {
    const client = flexGuiClient ?? flexRig;
    if (!client) return { ok: false, code: 503, error: "The FlexRadio is not connected", hz };
    const sameDial = status.dialFrequency === hz;
    const reply = await client.command(`slice tune ${flexSliceIndex ?? 0} ${(hz / 1_000_000).toFixed(6)}`);
    if (reply.status !== 0) {
      return { ok: false, code: 502, error: `The radio rejected the retune (0x${reply.status.toString(16)})`, hz };
    }
    // CW is a modulation as well as a mode: the radio's filters, pitch and keyer
    // apply only with the slice in CW. Leaving CW for a data mode restores DIGU.
    // Every chip leaves the slice in its mode, not only CW: a slice left in USB or LSB -
    // by a restart, the radio, or the CAT panel - decoded JS8 upside down on 7.078.
    const wantCw = mode === "CW";
    const cur = (status.mode ?? "").toUpperCase();
    // SSTV below 10 MHz is lower sideband, as its operators run it; everything else digital
    // is upper.
    const wantLsb = mode === "SSTV" && hz < 10_000_000;
    // A mode chosen where the dial already is moves nothing, and the radio may send no slice
    // status for it: re-read the slice now so the mode takes effect, as the Icom does. Only
    // then: after a real retune the slice still reads the old frequency for a moment, and
    // deciding the mode there would drop the choice for whatever lives on the old one.
    if (sameDial) flexRefresh?.();
    if (wantCw && !cur.startsWith("CW")) await client.command(`slice set ${flexSliceIndex ?? 0} mode=CW`);
    else if (wantLsb && cur !== "DIGL") await client.command(`slice set ${flexSliceIndex ?? 0} mode=DIGL`);
    else if (!wantCw && !wantLsb && !/^DIG[UL]$/.test(cur)) await client.command(`slice set ${flexSliceIndex ?? 0} mode=DIGU`);
    // Out of DIGL for every data mode, not only SSTV above 10 MHz: after an SSTV session on
    // 80 m the JTTY chip left the slice in DIGL, and every tone ran backwards.
    else if (!wantCw && !wantLsb && cur === "DIGL") await client.command(`slice set ${flexSliceIndex ?? 0} mode=DIGU`);
    return { ok: true, hz };
  }

  return { ok: false, code: 503, error: "Rig control needs a native radio — the external decoder path has none", hz };
}

/**
 * Before the schedule or a restart resume starts an automatic mode on a mode with nothing
 * to answer: FT8 on the same band. Nobody is at the screen on those paths, and a station
 * left on JS8 the evening before should still hunt at six.
 */
async function leaveNoSequencerMode(from: string): Promise<boolean> {
  const band = status.dialFrequency ? freqToBand(status.dialFrequency) : null;
  if (!band) {
    console.log(`[radio] cannot leave ${from} for FT8: the dial is not on a known band`);
    return false;
  }
  const r = await tuneToCalling(band, "FT8");
  if (r.ok) console.log(`[radio] left ${from} for ${band} FT8 (${(r.hz / 1e6).toFixed(3)} MHz) so the automatic mode has something to answer`);
  else console.log(`[radio] could not tune ${band} to FT8: ${r.error}`);
  return r.ok;
}

/** What the automation gate needs from the bridge. See lib/radio/automation-gate.ts. */
const automationGate = {
  subMode: () => status.subMode,
  leave: leaveNoSequencerMode,
  log: (line: string) => console.log(`[radio] ${line}`),
};

/** Where JS8 goes out, Hz audio: the page sends it with every message, and this is the last one used. */
let js8OffsetHz = 1500;

/** JS8's speeds, by the names JS8Call uses. Ultra (4 s) is left out: nobody runs it. */
const JS8_SPEEDS: Record<string, "A" | "B" | "C" | "E"> = { normal: "A", fast: "B", turbo: "C", slow: "E" };
/** Set by the live source: re-arms the decode windows after the length changed. */
let js8Rearm: (() => void) | null = null;

function applyJs8Speed(speed: "normal" | "fast" | "turbo" | "slow"): void {
  if (status.js8Speed === speed && js8SubmodeNow() === JS8_SPEEDS[speed]) return;
  if (js8Sender.current.sending) {
    js8Sender.cancel();
    console.log("[js8] message cancelled: the speed changed");
  }
  setJs8Submode(JS8_SPEEDS[speed]!);
  status.js8Speed = speed;
  if (status.subMode === "JS8") js8Rearm?.();
  console.log(`[js8] speed ${speed}: ${PERIOD_MS.JS8 / 1000} s windows`);
  broadcast({ kind: "status", status });
}

/**
 * SSTV pictures: rows to the page as they arrive, and each finished picture saved as a
 * PNG under data/sstv for the gallery (pages/api/sstv). The picture in progress is kept
 * so a page that opens half way through gets what has arrived so far.
 */
const SSTV_DIR = path.join(process.cwd(), "data", "sstv");
let sstvLive: { mode: string; width: number; height: number; rgb: Uint8ClampedArray; rows: number; at: number } | null = null;
/** The S-meter over the picture coming in, for the S of its RSV report. */
let sstvSmeter = { sum: 0, n: 0 };

/** An S-meter reading while a picture is coming in. Receive only: our own carrier is not their signal. */
function sampleSstvSmeter(dbm: number): void {
  if (!sstvLive || status.transmitting || !Number.isFinite(dbm)) return;
  sstvSmeter.sum += dbm;
  sstvSmeter.n++;
}

function onSstvEvent(e: SstvEvent): void {
  if (e.kind === "abort") {
    // Given up mid-picture: nothing is coming in any more, so SSTV can send again and a page
    // that connects is not replayed the half picture.
    if (sstvLive) console.log(`[sstv] ${sstvLive.mode} given up at row ${sstvLive.rows}`);
    sstvLive = null;
    broadcast({ kind: "sstv-abort", at: e.at });
    return;
  }
  if (e.kind === "vis") {
    // Every header, so one that cannot be drawn still says what it was.
    if (!e.decoded) {
      console.log(
        e.name.startsWith("unknown")
          ? `[sstv] heard a header for no known mode (VIS ${e.code}) - probably a known one read through noise`
          : `[sstv] heard a ${e.name} header (VIS ${e.code}) - not a mode decoded here`,
      );
    }
    broadcast({ kind: "sstv-vis", code: e.code, name: e.name, decoded: e.decoded, at: e.at });
    return;
  }
  if (e.kind === "start") {
    sstvLive = { mode: e.mode, width: e.width, height: e.height, rgb: new Uint8ClampedArray(e.width * e.height * 3), rows: 0, at: e.at };
    sstvSmeter = { sum: 0, n: 0 };
    console.log(`[sstv] receiving ${e.mode} (${e.width}x${e.height})`);
    broadcast({ kind: "sstv-start", mode: e.mode, width: e.width, height: e.height, at: e.at });
    return;
  }
  if (e.kind === "rows") {
    if (sstvLive) {
      sstvLive.rgb.set(e.rgb, e.from * e.width * 3);
      sstvLive.rows = e.to;
    }
    broadcast({ kind: "sstv-rows", from: e.from, to: e.to, width: e.width, rgb: Buffer.from(e.rgb).toString("base64") });
    return;
  }
  const stamp = new Date(e.at).toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-");
  const file = `${stamp}-${e.mode.replace(/\s+/g, "")}.png`;
  const fax = e.mode.startsWith("WEFAX");
  sstvLive = null;
  // The report we would give them, from the picture's sync pulses and the S-meter over it,
  // kept beside the picture with where it was heard (pages/api/sstv reads it back, and
  // /api/sstv/log logs from it). The OCR's reading of the caption follows when it is done.
  const sMeterDbm = sstvSmeter.n > 0 ? Math.round(sstvSmeter.sum / sstvSmeter.n) : null;
  const rsv = sstvRsv(e.signal, sMeterDbm);
  const meta: Record<string, unknown> = {
    mode: e.mode,
    at: new Date(e.at).toISOString(),
    freqHz: status.dialFrequency,
    band: status.dialFrequency ? freqToBand(status.dialFrequency) : null,
    signal: e.signal,
    sMeterDbm,
    rsv,
  };
  const metaPath = path.join(SSTV_DIR, file.replace(/\.png$/, ".json"));
  void fs.promises
    .mkdir(SSTV_DIR, { recursive: true })
    .then(() => fs.promises.writeFile(path.join(SSTV_DIR, file), encodePng(e.width, e.height, e.rgb)))
    // The station on the air when the picture came in. Logging it later from the page goes
    // to THIS station, not whichever is active by the time somebody clicks Log.
    // Best effort: a database hiccup must not cost the picture or its notes. Unrecorded, the
    // log falls back to the active station, as it did for every picture before this.
    .then(() => activeStation().catch(() => null))
    .then((st) => {
      if (st) {
        meta.stationId = st.id;
        meta.stationCallsign = st.callsign;
      }
      return fs.promises.writeFile(metaPath, JSON.stringify(meta));
    })
    .then(() => {
      // A weather fax has no caption to read and no RSV: it is saved and shown, nothing more.
      if (fax) {
        console.log(`[wefax] saved ${e.mode} picture as ${file} (${e.width}x${e.height})`);
        broadcast({ kind: "sstv-image", file, mode: e.mode, at: e.at, rsv: "" });
        return null;
      }
      console.log(`[sstv] saved ${e.mode} picture as ${file}, RSV ${rsv.report}`);
      broadcast({ kind: "sstv-image", file, mode: e.mode, at: e.at, rsv: rsv.report });
      return readSstvPicture(e.width, e.height, e.rgb, status.deCall, encodePng);
    })
    .then(async (read) => {
      if (!read) return;
      meta.read = read;
      await fs.promises.writeFile(metaPath, JSON.stringify(meta));
      console.log(`[sstv] read on ${file}: ${read.theirCall ?? "no callsign"}${read.reportRcvd ? `, report ${read.reportRcvd}` : ""}`);
      broadcast({ kind: "sstv-read", file, read });
    })
    .catch((err) => console.error(`[sstv] ${file}: ${err instanceof Error ? err.message : err}`));
}

/**
 * JS8 automatic replies: heartbeat acknowledgements and answers to SNR?, GRID? and INFO?
 * sent to us, behind js8.autoreply (off by default: it transmits on its own). Each reply
 * is a line queued here and handed to the sender when it is idle, one per window.
 */
const js8Replier = new Js8AutoReplier({ level: "off", mycall: "", mygrid: "", info: "" });
const js8ReplyQueue: string[] = [];
let js8PumpTimer: NodeJS.Timeout | null = null;

async function pumpJs8Replies(): Promise<void> {
  if (js8ReplyQueue.length === 0 || js8Sender.current.sending) return;
  if (status.subMode !== "JS8" || status.transmitting || !status.deCall) return;
  if (!(await transmitArmed())) {
    js8ReplyQueue.length = 0;
    return;
  }
  const line = js8ReplyQueue.shift()!;
  let frames: Js8OutFrame[];
  try {
    frames = js8BuildFrames(status.deCall, status.deGrid ?? "", line);
  } catch {
    return;
  }
  if (frames.length === 0) return;
  const r = js8Sender.start(line, frames);
  if (!r.ok) {
    console.warn(`[js8] auto-reply not started: ${r.reason}`);
    return;
  }
  const at = `${new Date(r.firstWindow).toISOString().slice(11, 19)}Z`;
  appendJs8Text(`[TX auto] ${line} - ${r.frames} frame${r.frames === 1 ? "" : "s"} at ${js8OffsetHz} Hz from ${at}\n`);
  console.log(`[js8] auto-reply "${line}": ${r.frames} frame(s) from ${at}`);
}

function scheduleJs8Pump(delayMs: number): void {
  if (js8PumpTimer) clearTimeout(js8PumpTimer);
  js8PumpTimer = setTimeout(() => {
    js8PumpTimer = null;
    void pumpJs8Replies();
  }, delayMs);
  js8PumpTimer.unref?.();
}

/**
 * SSTV sending. The modes offered are the common ones on the air; the longest, Scottie DX,
 * is four and a half minutes, which is the cap. A picture is a long, steady carrier - a
 * Martin 1 is nearly two minutes at full duty, where an FT8 transmission is 12.6 s - so it
 * goes out at sstv.powerPct (50 unless set), never higher than the power already set, and
 * the power is put back afterwards. The PA must be cool to start.
 */
const SSTV_SEND_MODES = ["Martin 1", "Martin 2", "Scottie 1", "Scottie 2", "Scottie DX", "Robot 36", "Robot 72", "PD 90", "PD 120", "PD 180"];
const SSTV_MAX_TX_MS = 5 * 60_000;
const SSTV_PA_MAX_C = 60;
let sstvSending: { mode: string; startedAt: number; durationMs: number } | null = null;

/** The radio's RF power, in percent, on whichever radio is active. True when it took. */
async function setRfPowerPct(pct: number): Promise<boolean> {
  try {
    if (status.source === "icom") {
      if (!icomSource) return false;
      await icomSource.setRfPowerPercent(pct);
    } else {
      const c = flexGuiClient ?? flexRig;
      if (!c) return false;
      const r = await c.command(`transmit set rfpower=${pct}`);
      if (r.status !== 0) return false;
    }
    status.rfPower = pct;
    broadcast({ kind: "status", status });
    return true;
  } catch {
    return false;
  }
}

/** A line into the JS8 message box: what went out, and how it ended. */
function appendJs8Text(line: string): void {
  streamText = (streamText + line).slice(-STREAM_TEXT_MAX);
  broadcast({ kind: "text", mode: "JS8", text: line, at: Date.now(), tx: true });
}

/**
 * JS8 sending: one frame per window through the framed transmitter, the frame riding on
 * the request (lib/flex/tx.ts builds the waveform from it). Each frame is logged as
 * JS8Call would print it; the message box gets a [TX] line when a message starts (in the
 * handler) and when it ends (here).
 */
const js8Sender = new Js8Sender({
  send: async (frame, index, windowStart) => {
    const tx = activeTx;
    if (!tx) return { sent: false, reason: "The transmitter is not available" };
    const display = js8ParseFrame(frame.frame, frame.txType).display;
    const r = await tx.transmit({ message: display, mode: "JS8", offsetHz: js8OffsetHz, startAt: windowStart, js8: frame });
    if (r.sent) console.log(`[js8] sent frame ${index + 1}: ${display} at ${js8OffsetHz} Hz`);
    else console.warn(`[js8] frame ${index + 1} not sent: ${r.reason ?? "no reason given"}`);
    return { sent: r.sent, reason: r.reason ?? undefined };
  },
  onProgress: (s) => {
    status.js8 = { ...s, offsetHz: js8OffsetHz };
    if (!s.sending) {
      appendJs8Text(s.stopped ? `[TX stopped: ${s.stopped}]\n` : `[TX done: ${s.frames} frame${s.frames === 1 ? "" : "s"}]\n`);
      // The next queued reply, a moment later so the transmitter has unkeyed.
      if (js8ReplyQueue.length > 0) scheduleJs8Pump(1_500);
    }
    broadcast({ kind: "status", status });
  },
});

/**
 * WSPR spots to wsprnet, when the operator has opted in. A beacon is not a CQ: these never
 * reach PSKReporter's path, and nothing about them reaches the sequencer.
 */
async function reportWsprSpots(
  decodes: { message: string; snr: number; dt: number; freqOffset: number }[],
  windowStart: Date,
): Promise<void> {
  try {
    if (!(await getBooleanSetting("wsprnet.enabled", false))) return;
    if (!status.dialFrequency || !status.deCall || !status.deGrid) return;
    const spots: WsprSpotReport[] = [];
    for (const d of decodes) {
      const spot = wsprSpotOf(d.message);
      if (!spot) continue;
      spots.push({
        rcall: status.deCall,
        rgrid: status.deGrid,
        dialHz: status.dialFrequency,
        at: windowStart,
        tcall: spot.tcall,
        tgrid: spot.tgrid,
        dbm: spot.dbm,
        snrDb: d.snr,
        dtS: d.dt,
        driftHz: 0,
        txHz: status.dialFrequency + d.freqOffset,
      });
    }
    if (spots.length === 0) return;
    const n = await postWsprSpots(spots, (line) => console.log(`[radio] ${line}`));
    console.log(`[radio] [wsprnet] reported ${n} of ${spots.length} spot(s)`);
  } catch (err) {
    console.warn(`[radio] [wsprnet] skipped: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/**
 * Native FlexRadio source: DAX audio decoded in-process, no external decoder.
 *
 * Feeds the same persistence and broadcast path as the external decoder, so
 * everything downstream — DigitalDecode rows, the WebSocket feed, band/mode
 * handling — is identical whichever source is selected.
 */
/**
 * What happens to a window of decodes, whichever radio produced them.
 *
 * PSKReporter, the websocket broadcast, the recent-decodes ring and the database write.
 * None of it is vendor-specific — it operates on messages — so both the FlexRadio and
 * the Icom hand their decodes here rather than each growing a copy.
 *
 * `depthSetting` only names the setting to blame in the slow-decode warning, which
 * differs per radio.
 */
function onDecodedWindow(
  { windowStart, decodes, decodeMs }: {
    windowStart: Date;
    decodes: { message: string; snr: number; dt: number; freqOffset: number; mode: string; js8?: Js8DecodeExtra }[];
    decodeMs: number;
  },
  depthSetting: string,
): void {
    status.lastHeartbeat = Date.now();
    if (status.subMode === "WSPR") void reportWsprSpots(decodes, windowStart);
    if (status.subMode === "JS8") onJs8Decodes(decodes, windowStart);

    // Queue for PSKReporter. Uploading is what makes us visible as a receiver on
    // the coverage maps, and it costs one small datagram every five minutes.
    if (pskUploader && status.dialFrequency) {
      for (const d of decodes) {
        // JS8 rows are spotted above from what the message layer read. The FT8 parser,
        // given "N0QAA: KQ4QAA HEARTBEAT SNR -18", would spot KQ4QAA - the station being
        // answered - at N0QAA's frequency, and 1.197.0 did exactly that on the air.
        if (d.js8 || d.mode === "JS8") continue;
        const p = parseMessage(d.message);
        const call = p.kind === "cq" ? p.from : p.kind === "directed" ? p.from : null;
        if (!call) continue;
        // Never report ourselves.
        //
        // A backstop, not the fix: the Icom streams receive audio through a transmission,
        // so the decoder heard our own signal and this loop dutifully uploaded it — the
        // coverage map showed K9XYZ spotting K9XYZ. The real fix is muting the decoder
        // while transmitting; this is here because a spot claiming to have heard yourself
        // is wrong on any path, from any cause, and PSKReporter is public.
        if (status.deCall && call.toUpperCase() === status.deCall.toUpperCase()) continue;
        pskUploader.add({
          callsign: call,
          grid: p.kind === "cq" ? p.grid : null,
          freqHz: status.dialFrequency + d.freqOffset,
          snr: d.snr,
          mode: d.mode,
          at: windowStart,
        });
      }
      if (pskUploader.dueToSend()) {
        const up = pskUploader;
        void up
          .flush()
          .then((n) => n > 0 && console.log(`[radio] reported ${n} spot(s) to PSKReporter`))
          .catch((err) =>
            console.error("[radio] PSKReporter upload failed:", err instanceof Error ? err.message : err),
          );
      }
    }

    if (decodeMs > 2_000) {
      // MEASURED, and it is not what this warning used to say.
      //
      // It advised lowering the decoder depth, which does nothing. Benchmarked on the
      // live installation (Xeon E5-2630 v3), 15 s windows, freqHigh 3000:
      //
      //   depth 1: 1312-2021 ms      depth 2: 1435-1795 ms      depth 3: 3910-6692 ms
      //
      // Depth 1 costs the SAME as depth 2 — occasionally more — so the advice sent an
      // operator to a setting that could not help. Narrowing the passband does not help
      // either: at freqHigh 1500 the same window took 2334 ms and found 5 of 12 signals
      // against 12 of 12 at 3000. And the cost barely moves with band activity — one
      // signal and twenty cost about the same.
      //
      // What it IS: a fixed floor of roughly 1.5-2.3 s in the decoder itself. The only
      // levers that would move it are a faster machine or a faster decoder. Depth 3 is
      // the one setting that genuinely matters here, and only because it makes things
      // three times worse.
      //
      // The consequence worth knowing is not an overrun — the cycle gap is ~2.4 s and
      // this fits, just. It is that answering a station in the very next window needs
      // the decode finished within the 1.86 s of slack an FT8 window has after its
      // 12.64 s transmission, and at this speed it often is not. See firstTxWindow in
      // services/radio/qso-controller.ts.
      console.warn(
        `[bridge] decode took ${decodeMs}ms. The gap between cycles is about 2.4s, so this ` +
          `still fits — but a reply may miss the next window and go out a cycle later. ` +
          `Lowering ${depthSetting} does NOT help (depth 1 measures the same as depth 2); ` +
          `only a faster machine does.`,
      );
    }

    // To disk first, and everything: a decode with no resolvable band never reaches
    // the database (the column is required and a guessed band is worse than none), but
    // it was still heard, and the CSV is the raw record rather than the queryable one.
    if (decodeCsv) {
      const band = status.dialFrequency ? freqToBand(status.dialFrequency) : null;
      void decodeCsv.append(
        decodes.map((d) => ({
          at: windowStart,
          band,
          mode: d.mode,
          snr: d.snr,
          dt: d.dt,
          offsetHz: d.freqOffset,
          dialHz: status.dialFrequency,
          message: d.message,
          callsign: rowCallsign(d),
          radio: status.radio?.model ?? null,
        })),
      );
    }

    for (const d of decodes) {
      const band = status.dialFrequency ? freqToBand(status.dialFrequency) : null;

      const event = {
        kind: "decode" as const,
        timestamp: windowStart.toISOString(),
        snr: d.snr,
        deltaTime: d.dt,
        freqOffset: d.freqOffset,
        mode: d.mode,
        band,
        message: d.message,
        callsign: rowCallsign(d),
        lowConfidence: false,
      };

      recentDecodes.push(event);
      if (recentDecodes.length > RECENT_LIMIT) recentDecodes.shift();
      broadcast(event);

      if (band) {
        queueDecode({
          timestamp: windowStart,
          freqOffset: d.freqOffset,
          snr: d.snr,
          message: d.message.slice(0, 128),
          mode: d.mode.slice(0, 12),
          band,
        });
      }
    }
  }

async function startFlexSource(): Promise<() => Promise<void>> {
  // A blank address means "find it"; an address means "use it". There was a separate
  // `flex.autoDiscover` switch as well, but a configured address always won over whatever
  // discovery found, so all it decided was whether to spend up to 8 s listening for a
  // broadcast whose answer was then ignored.
  let host = (await getSetting("flex.host")) ?? "";
  if (!host) {
    // Pinned by serial, or exactly one radio answering - never whichever answered first.
    // See lib/radio/identity.ts.
    const found = await discoverRadios({ timeoutMs: 8_000 });
    const pick = pickDiscoveredFlex(found, await getSetting("flex.serial"));
    if (!pick.ok) throw new Error(pick.error);
    host = pick.radio.ip || pick.radio.address;
    console.log(
      `[bridge] discovered ${pick.radio.model} (${pick.radio.callsign ?? "?"}, serial ${pick.radio.serial ?? "?"}) at ${host}`,
    );
  }

  if (!host) {
    throw new Error(
      "No FlexRadio found and flex.host is not set. Cannot start the native source.",
    );
  }

  const daxChannel = await getNumberSetting("flex.daxChannel", 1);
  const depth = await getNumberSetting("flex.decodeDepth", 2);
  // Which antenna socket, on a radio with more than one. Blank leaves the radio alone.
  // Read here rather than inside the source so the transmitter gets the same answer from
  // the same read — two reads of one setting is how they end up on different antennas.
  const antenna = {
    tx: await getSetting("flex.antenna"),
    rx: await getSetting("flex.rxAntenna"),
  };
  // `digital.mode`, not `flex.mode`: which digital mode to decode is a property of
  // the operating, not of the radio, and the Icom needs the same answer.
  const configuredMode = ((await getSetting("digital.mode")) ?? "auto").toLowerCase();

  // The operating schedule and PA duty tracking. Both read once at start, like every
  // other bridge setting, and both are built before the source so the transmit handler
  // and the window handler can reach them.
  const schedule = await readScheduleConfig();
  const paDuty = schedule.paDuty;

  // Liveness. Built before the source so the window handler can beat it.
  const watchdogEnabled = await getBooleanSetting("bridge.watchdog.enabled", true);
  const watchdogPeriods = await getNumberSetting("bridge.watchdog.periods", 8);
  let watchdog: LivenessWatchdog | null = null;
  let audioWatchdog: LivenessWatchdog | null = null;

  /**
   * State the RF power warning against a known percentage, replacing any earlier one.
   *
   * One function so the two callers cannot disagree: the live `transmit` status handler,
   * which is authoritative and continuous, and the attach-time preflight, which is
   * neither. Filtering by prefix rather than tracking the previous string keeps it correct
   * if the wording ever changes, and stops the list accumulating a warning per adjustment
   * of the power knob.
   */
  const applyPowerWarning = (pct: number): void => {
    status.txWarnings = [
      ...status.txWarnings.filter((w) => !w.startsWith("RF power is")),
      ...(pct > RF_POWER_WARN_PCT
        ? [`RF power is ${pct}% — consider lowering it for a first test`]
        : []),
    ];
  };

  // Where the station was, for a slice the bridge has to create. See KEY_LAST_TUNE.
  const lastTune = await readLastTune();
  if (lastTune?.sticky) {
    stickyMode = lastTune.sticky;
    stickyAtHz = lastTune.stickyAtHz ?? null;
  }
  if (lastTune) {
    lastTuneSaved = JSON.stringify({ hz: lastTune.hz, sliceMode: lastTune.sliceMode, sticky: lastTune.sticky, stickyAtHz: lastTune.stickyAtHz ?? null });
    console.log(
      `[bridge] last on ${(lastTune.hz / 1e6).toFixed(4)} MHz ${lastTune.sliceMode ?? ""}${lastTune.sticky ? ` (${lastTune.sticky})` : ""} - a new slice goes back there`,
    );
  }
  const source: FlexDaxSource = new FlexDaxSource({
    host,
    daxChannel,
    // Refined from the dial frequency below once the slice is known.
    mode:
      configuredMode === "ft4"
        ? "FT4"
        : configuredMode === "ft2"
          ? "FT2"
          : configuredMode === "wspr"
            ? "WSPR"
            : configuredMode === "rtty"
              ? "RTTY"
              : configuredMode === "cw"
                ? "CW"
                : configuredMode === "js8"
                  ? "JS8"
                  : configuredMode === "psk31"
                    ? "PSK31"
                    : configuredMode === "olivia"
                      ? "OLIVIA"
                      : configuredMode === "sstv"
                        ? "SSTV"
                        : configuredMode === "hell"
                          ? "HELL"
                          : configuredMode === "jtty"
                            ? "JTTY"
                            : "FT8",
    depth,
    // Shared with the Icom: the passband is a property of the operating convention,
    // not of the radio.
    passbandHz: await getNumberSetting("digital.passbandHz", 3_000),
    // Where a bare radio comes up: the source creates its own slice here when
    // nothing else (SmartSDR, AetherSDR) has one open.
    freqHz: lastTune?.hz ?? (await getNumberSetting("flex.defaultFreqHz", 7_074_000)),
    sliceMode: lastTune?.sliceMode && /^(CW|DIGU|DIGL|USB|LSB)$/i.test(lastTune.sliceMode) ? lastTune.sliceMode.toUpperCase() : undefined,
    // The antenna port, applied only to a slice DigiShack owns. See the option.
    antenna,
    // RF spectrum, a second source alongside the audio waterfall rather than a
    // replacement for it. Off unless asked for: it costs about as much bandwidth
    // from the radio as the audio stream does.
    panadapter: {
      enabled: await getBooleanSetting("flex.panadapter", true),
      // 200 kHz, not 100: at 100 the display held little more than the FT8 window
      // it was already tuned to, which is the "needs to be zoomed out more" report.
      // Adjustable live from the panadapter's own Span buttons, which persist here.
      spanHz: (await getNumberSetting("flex.panadapterSpanKHz", 200)) * 1_000,
      bins: await getNumberSetting("flex.panadapterBins", 2_048),
      fps: await getNumberSetting("flex.panadapterFps", 10),
      // Frame averaging, which is about TIME and not frequency — see PAN_AVERAGE_DEFAULT
      // for why turning it off was not the same decision as taking the strongest bin
      // per pixel, and cost the colour ramp most of its range.
      average: await getNumberSetting("flex.panadapterAverage", 20),
    },
    // The dial, from the connection that actually hears about changes.
    //
    // The source cannot use its own slice cache: the radio does not echo `slice tune`
    // to the connection that issued it, and every tune DigiShack makes goes out over
    // exactly that connection. `status.dialFrequency` is maintained from the separate
    // tracking client below, which is not the originator and so does get the updates.
    dialHz: () => status.dialFrequency,
    // DECODE THE PARTNER'S SLICE FIRST, when there is a partner.
    //
    // A reply is scheduled from a decode and a decode cannot begin until the window has
    // ended, so the full 200-3000 Hz search — 1558 ms measured on this installation —
    // eats nearly all the room between the window cut at 13,840 ms and the instant FT8's
    // reply is due at 15,500 ms. A 200 Hz slice around a partner we already know the
    // offset of measures 420-476 ms and leaves 1,240 ms in hand.
    //
    // NOT A BUG FIX and not to be described as one: 1.139.1 published the correction
    // that late transmissions are not losing contacts (536 ms median for completed
    // exchanges against 554 ms for abandoned ones, over 26,000 transmissions). This is
    // spare margin being taken back.
    //
    // Read through `activeQso` — the same handle the control API uses — rather than
    // captured, because the controller does not exist until the transmitter attaches,
    // which is after this source is built. Null before then, and null whenever no
    // contact is in progress, which is when the pipeline behaves exactly as it did.
    priorityOffsetHz: () => activeQso()?.partnerOffsetHz ?? null,
    // AND THE FIRST CALL OF A CONTACT, which the partner offset above says plainly it
    // cannot help — there is no partner yet. Measured on this installation: replies went
    // from a median 542 ms late to -1 ms when 1.153.0 landed, and first calls did not
    // move at all, still 1.3-1.4 s late. The auto operator has ranked the CQs it heard on
    // this parity a full cycle ago, so at the instant this window is cut it already knows
    // where the station it is most likely to call will be. See
    // `AutoOperator.candidateOffsetsHz`; there is no new source of truth here either.
    candidateOffsetsHz: (windowStartMs) => activeAuto()?.candidateOffsetsHz(windowStartMs) ?? [],
    // OR-ED, NOT SWAPPED. Both paths can take the transmitter off the back of a priority
    // slice, and the pipeline must defer its full-band pass for either — otherwise it
    // holds the event loop straight over the key instant it just bought. The auto
    // operator's own flag exists because its path has to await the database before the
    // controller's flag can be set; see `AutoOperator.callPending`.
    transmitPending: () =>
      (activeQso()?.transmitPending ?? false) || (activeAuto()?.callPending ?? false),
  });

  // S-meter, straight through to the UI. Not stored: like the waterfall it has
  // no value once it is off the screen.
  source.on("smeter", (m) => {
    broadcast({ kind: "smeter", dbm: m.dbm, fwdDbm: m.fwdDbm, at: m.at });
    sampleSstvSmeter(m.dbm);
    // The radio's own forward-power meter, which is the only honest answer to
    // "what power was this contact made with". `fwdDbm` is null on receive, so
    // nothing but real transmissions reaches the tracker.
    activeTxPower?.sample(m.fwdDbm);
    // Counted only between the radio's own key and unkey; the watch applies the same floor
    // the tracker uses, because a transmitter that is OFF reads 0 dBm rather than nothing.
    noPower.sample(m.fwdDbm);
    txTrace.fwd(m.at, m.fwdDbm);
    // Receive only: a level taken while transmitting measures our own signal.
    if (!status.transmitting) noiseFloor.sample(m.dbm);
  });

  // Radio health -> UI, and into the guards: SWR and PA temperature are the two
  // readings that should stop unattended transmission on their own.
  source.on("telemetry", (t) => {
    lastTelemetry = t;
    txTrace.health(t);
    if (activeGuards) {
      activeGuards.onTelemetry({
        swr: t.swr,
        paTempC: t.paTempC,
        transmitting: status.transmitting,
      });
      watchGuardFaults(activeGuards);
    }
    broadcast({ kind: "telemetry", telemetry: t });
  });

  source.on("connected", (i) => {
    status.connected = true;
    status.lastHeartbeat = Date.now();
    console.log(
      `[bridge] FlexRadio audio: stream ${i.streamId} on udp/${i.udpPort}, DAX channel ${i.daxChannel}`,
    );
    broadcast({ kind: "status", status });
  });

  source.on("error", (err) => console.error("[bridge] flex source:", err.message));

  // Waterfall rows. Broadcast only — never stored: this is 2 kB/s of display data
  // with no value once it has scrolled off the screen, and persisting it would
  // grow the database by ~170 MB a day for nothing.
  flexSource = source;

  // Receiver audio to any browser listening. Both radios emit the same event; only the
  // sample rate differs, and a listener is told which at connect.
  source.on("audio", ({ samples }) => {
    // The band itself, which is the whole reason a stream of this is worth watching.
    liveStream?.writeAudio(samples);
    // The audio watchdog's only heartbeat, and the reason it is trustworthy: this fires
    // when the RADIO sends samples, so no timer of ours can keep it alive through a dead
    // receiver. See where it is armed.
    audioWatchdog?.beat();
    sendAudio(samples);
  });

  source.on("spectrum", (row) => {
    lastSpectrum = spectrumMessage(row, source.mode, source.periodMs);
    broadcast(lastSpectrum);
    // One waterfall row per spectrum row, exactly as the browser draws it. The FRAME is
    // emitted on its own timer below: the encoder wants a steady rate whether or not the
    // radio produced a row, and a variable frame rate is how a stream ends up out of sync
    // with its own audio.
    liveCanvas?.push({ bins: row.bins, binHz: row.binHz, maxHz: row.maxHz });
  });

  // RF spectrum. A different message from `spectrum`, not a variant of it — one
  // carries offsets inside a 3 kHz passband and the other carries absolute
  // frequencies, and a display that cannot tell them apart will draw one as the
  // other. Broadcast only, never stored: like the waterfall it has no value once it
  // has scrolled off the screen.
  source.on("panadapter", (row) => {
    lastPanadapter = panadapterMessage(row, "FlexRadio");
    broadcast(lastPanadapter);
  });

  // AGC, noise blanker and noise reduction as the radio reports them. Same event the
  // Icom emits, so /rig needs to know nothing about which radio it is watching.
  source.on("receiverControls", (rx) => {
    status.receiver = rx;
    broadcast({ kind: "status", status });
  });

  /**
   * Recent spans during which the RADIO reported itself transmitting, [start, end] ms.
   *
   * Bounded to the last 40 because only the current window is ever asked about, and an
   * unbounded array on a station that transmits every 30 seconds is a slow leak.
   */
  const txSpans: [number, number][] = [];
  let txSpanStart: number | null = null;

  // The RTTY tone pair follows the slice's sideband: mark is the higher radio frequency,
  // so the higher audio tone on USB and the lower on LSB. Recomputed on every slice update
  // while on RTTY and on every /rtty request; the pipeline keeps its state across a retune.
  await loadStreamTuning();
  {
    const speed = ((await getSetting("js8.speed")) ?? "normal").toLowerCase();
    applyJs8Speed(speed === "fast" || speed === "turbo" || speed === "slow" ? speed : "normal");
  }
  js8Rearm = () => {
    source.rearmWindows();
    if (watchdog) watchdog.retime(windowTimeoutMs(source.periodMs, watchdogPeriods));
  };
  {
    const levelRaw = ((await getSetting("js8.autoreply")) ?? "off").toLowerCase();
    const level: Js8AutoReplyLevel = levelRaw === "hb" || levelRaw === "all" ? levelRaw : "off";
    js8Replier.configure({
      level,
      mycall: status.deCall ?? "",
      mygrid: status.deGrid ?? "",
      info: (await getSetting("js8.info")) ?? "",
      cooldownMs: Math.max(1, await getNumberSetting("js8.ackCooldownMin", 15)) * 60_000,
    });
    if (level !== "off") console.log(`[js8] automatic replies: ${level === "hb" ? "heartbeat acknowledgements" : "acknowledgements and SNR?, GRID?, INFO?"}`);
  }
  wireStreamTuning(source, () => rig.state.cwPitchHz);

  source.on("window", (w) => {
    // The liveness heartbeat. A window arrives once per T/R period whether or not
    // anything decoded, so it stops only when the machinery stops — which is the
    // distinction PM2 cannot make. See lib/radio/watchdog.ts for what happened on
    // 2 August 2026 that made this necessary.
    watchdog?.beat();

    // A SHORT WINDOW IS ALWAYS WORTH SAYING. It means the window did not hold enough
    // audio for a whole transmission — UDP packet loss on the DAX stream, or the buffer
    // still filling at startup — and it is the reason a decode cycle goes missing while
    // the station is not transmitting at all. It could not be logged before: it reports
    // `rms: 0` and the only log here was guarded on `rms > 0`, so the sole skip an
    // operator needs to know about was the one that produced no evidence anywhere.
    // Did the radio transmit at any point inside this window? Overlap, not containment:
    // an FT8 transmission starts 500 ms after the boundary and ends well before the next,
    // and a window is spoiled by any part of it.
    const wStart = w.windowStart.getTime();
    const wEnd = wStart + source.periodMs;
    const ours =
      (txSpanStart !== null && txSpanStart < wEnd) ||
      txSpans.some(([a, b]) => b > wStart && a < wEnd);

    // A window we transmitted through is ordinary and says nothing.
    if (w.skipped && ours) {
      // deliberately silent
    } else if (w.skipped && w.reason === "short") {
      const want = w.minSamples ?? 0;
      const pct = want > 0 ? Math.round((w.samples / want) * 100) : 0;
      console.warn(
        `[bridge] window ${w.windowStart.toISOString().slice(11, 19)} DROPPED — only ` +
          `${w.samples} samples of the ${want} a transmission needs (${pct}%). Nothing was ` +
          `decoded for this cycle. Audio arrived short: DAX packet loss, or the buffer ` +
          `still filling after a start or a band change.`,
      );
    } else if (w.skipped) {
      // The ordinary one: DAX RX audio is silent while the radio transmits. Logged at
      // `log` rather than `warn` because on a Flex it happens every transmit cycle.
      //
      // NO `rms > 0` GUARD ANY MORE. That guard was written to keep this quiet, and it
      // also hid every zero-RMS window - which is what a window of pure silence looks
      // like when we are NOT transmitting, and is then a real fault with no evidence
      // anywhere. The transmit case is filtered above by REASON now, which is the honest
      // way to be quiet about it.
      console.log(
        `[bridge] window ${w.windowStart.toISOString().slice(11, 19)} skipped as silent ` +
          `(rms ${w.rms.toExponential(1)}, ${w.samples} samples)`,
      );
    }
  });

  // Stream modes: text as it completes, and a heartbeat once a second of audio carrying
  // the tone levels for the page's tuning display. The heartbeat is the liveness beat
  // here, since no window will ever arrive while streaming.
  wireStreamEvents(source, () => watchdog?.beat());
  source.on("decodes", (d) => onDecodedWindow(d, "flex.decodeDepth"));

  // The partner's slice, about a second ahead of the rest of the band.
  //
  // ONLY the QSO controller. Nothing is persisted, broadcast or spotted from here: every
  // message in this event also arrives in that window's `decodes`, and doing anything
  // else with it would be the duplicate row, duplicate websocket event and duplicate
  // PSKReporter spot that the whole design is arranged to avoid.
  //
  // Not routed through `source.on` inside the controller because `DigitalSource` in
  // lib/radio/types.ts names only the two events the operating layer needs, and it is
  // deliberately narrow — widening it to carry an optimisation would undo the reason it
  // was narrowed. The controller ignores windows it has already acted on and decodes
  // that are not its partner's.
  source.on("priorityDecodes", (d) => {
    // BOTH, AND IN THIS ORDER. A live contact is the QSO controller's; only when it has
    // no contact — which is exactly when `partnerOffsetHz` is null and the slice was
    // aimed at a candidate — can the auto operator have anything to do with it. Each
    // ignores what is not theirs, so the order is about intent rather than correctness.
    activeQso()?.onPriorityDecodes(d);
    activeAuto()?.onPriorityDecodes(d);
  });

  // Native transmit: the sequencer drives this through the QSO controller.
  // Shares the source's GUI-client connection and slice — a second GUI client
  // from this process would claim the radio's other slice for nothing.
  const allowTransmit = await isTransmitArmed("flex");
  let qsoController: QsoController | null = null;
  let autoOperator: AutoOperator | null = null;

  const attachTransmitter = async (): Promise<void> => {
    const shared = source.shared;
    if (!shared) {
      console.warn("[radio] transmit unavailable: source has no connection to share");
      return;
    }

    // Identity comes from the logbook's own station record — the radio knows
    // its callsign but not the grid, and the log is the authority anyway.
    const station = await activeStation();
    if (!station) {
      console.warn("[radio] transmit unavailable: no station exists — create one first");
      return;
    }
    status.deCall = station.callsign;
    status.deGrid = station.grid;

    flexGuiClient = shared.client;
    flexSliceIndex = shared.sliceIndex;
    // How long the radio took over every key and unkey, and any command it stopped answering:
    // the connection that keys is the one that went unanswered on 2026-10-25.
    if (!tracedClients.has(shared.client)) {
      tracedClients.add(shared.client);
      shared.client.on("reply", (r) => {
        if (!r.command.startsWith("xmit") && r.status !== -1 && !r.late) return;
        const what = r.late
          ? `late reply to "${r.command}" after ${r.ms}ms (0x${r.status.toString(16)})`
          : r.status === -1
            ? `"${r.command}" unanswered after ${r.ms}ms`
            : `"${r.command}" -> 0x${r.status.toString(16)} in ${r.ms}ms`;
        txTrace.note(Date.now(), what);
        if (r.late) console.warn(`[radio] the radio answered "${r.command}" ${r.ms}ms after it was sent (0x${r.status.toString(16)})`);
      });
    }

    const tx = new FlexDaxTransmitter({
      host,
      daxChannel,
      controlMainSlice: await getBooleanSetting("flex.controlMainSlice", true),
      allowTransmit,
      // Read per transmission, so Settings takes effect immediately.
      isTransmitAllowed: transmitGate("flex"),
      // Ignored in shared mode, which is this path — the slice and its antenna belong to
      // the DAX source above. Passed anyway so the two can never be configured apart if
      // a future caller stops sharing.
      antenna,
      shared,
      // The same estimate the decode windows use, from the DAX source's probe —
      // two estimates of one path is how keying and windows end up disagreeing.
      linkOneWayMs: () => flexSource?.link.oneWayMs() ?? 0,
    });
    await tx.start();
    activeTx = tx;
    console.log(
      `[radio] transmitter attached (slice ${shared.sliceIndex}, allowTransmit=${allowTransmit})`,
    );

    // Ask the RADIO what it thinks, once, at attach.
    //
    // preflight() has existed since the transmit work and had exactly one caller
    // tree-wide: a script. So its checks — transmit inhibited, TX not allowed, DAX
    // not selected as the source, another client holding the transmitter, a
    // non-DIGU slice mode, power over 30% — never ran on the live path, and the
    // operator never saw them. Reported rather than enforced: refusing to attach
    // over a warning would leave someone unable to operate for a reason they
    // cannot see, and `blockers` are re-checked by the radio at keying time anyway.
    try {
      const pre = await tx.preflight();
      status.txBlockers = pre.blockers;
      // Antenna refusals ride along with the preflight warnings, because they are the
      // same kind of thing and /rig already shows this list. A configured port the radio
      // does not have is refused rather than replaced with ANT1 (see resolveAntenna), and
      // a refusal nobody can see is the original fault in a quieter voice.
      status.txWarnings = [...pre.warnings, ...(flexSource?.antennaWarnings ?? [])];
      // preflight's power reading is NOT trusted over the live one.
      //
      // It collects status for 1.5 s after re-issuing `sub tx all`, and on a connection
      // that is already subscribed the radio does not re-dump — so it sees whatever
      // partial updates happen to arrive in that window. Measured against a FLEX-6400
      // reporting rfpower=90: a fresh client collecting the same way reads 90, and the
      // bridge's long-lived one produced a warning saying 100. Whatever it saw, the
      // `transmit` status handler above tracks the real value continuously, so the last
      // word belongs to that.
      if (status.rfPower !== null) applyPowerWarning(status.rfPower);
      for (const b of pre.blockers) console.warn(`[radio] TX BLOCKER: ${b}`);
      for (const w of pre.warnings) console.warn(`[radio] tx warning: ${w}`);
      if (pre.blockers.length === 0 && pre.warnings.length === 0) {
        console.log(
          `[radio] preflight clean (${pre.txSliceMode ?? "?"}, ${pre.rfPower ?? "?"}% power)`,
        );
      }
      broadcast({ kind: "status", status });
    } catch (err) {
      console.warn(
        `[radio] preflight could not run: ${err instanceof Error ? err.message : err}`,
      );
    }

    // The operating layer: guards, the QSO controller, the auto operator.
    //
    // All of this used to be built here, inline, and that is the only reason the Icom
    // could not operate by itself. See services/radio/operating.ts — the FlexRadio
    // supplies two functions and nothing else.
    const operating = await buildOperating({
      kind: "flex",
      source,
      tx,
      station,
      dialHz: () => status.dialFrequency,
      radio: () => status.radio?.model ?? null,
      // Read fresh from the GUI connection's own view of the radio. The FlexRadio reports
      // `transmit … lo=100 hi=3100`; the Icom reports nothing and gets null, which leaves
      // the conservative default in force.
      txFilterHiHz: () => flexGuiClient?.state.txFilterHiHz ?? flexRig?.state.txFilterHiHz ?? null,
      // The receive noise floor, so the operator can tell a quiet band from a
      // band buried in local noise. Reset on every retune below.
      noiseDbm: () => noiseFloor.dbm(),
      retune: async (band, mode) => {
        const shared = source.shared;
        if (!shared) return false;
        // A hop while the decoder is on a mode with nothing to answer goes to the next
        // band's FT8 frequency, never its JS8 one: 1.197.0's resumed hunt hopped 40 m
        // JS8 to 14.078 and stopped itself on landing there.
        const hz = callingFrequencyHz(band, hopModeFor(mode), ituRegionFromGrid(status.deGrid));
        if (hz === null) return false;
        const mhz = (hz / 1_000_000).toFixed(6);
        const reply = await shared.client.command(`slice tune ${shared.sliceIndex} ${mhz}`);
        if (reply.status !== 0) return false;
        // ATU follows the band when the operator has asked it to. `atu start`
        // runs the radio's own low-power tune cycle.
        if (await getBooleanSetting("flex.atuOnBandChange", false)) {
          noPower.carrier(Date.now());
          await shared.client.command("atu start").catch(() => {});
        }
        // A noise floor belongs to the band it was measured on.
        noiseFloor.reset();
        return true;
      },
      tuneHz: async (hz) => {
        const sh = source.shared;
        if (!sh) return false;
        // Which band we were on BEFORE the dial moves.
        //
        // POTA chase retunes through here rather than through `retune`, and it
        // crosses bands — that is the whole reason `chaseHome` exists. So this path
        // could land the radio on a band the ATU had never tuned for, key a
        // transmitter into it, and trip the SWR guard on an antenna that would have
        // loaded perfectly after a two-second tune cycle.
        const wasBand = status.dialFrequency ? freqToBand(status.dialFrequency) : null;
        const mhz = (hz / 1_000_000).toFixed(6);
        const reply = await sh.client.command(`slice tune ${sh.sliceIndex} ${mhz}`);
        if (reply.status !== 0) return false;

        // Only when the BAND actually changed. An ATU cycle between two park
        // frequencies on the same band keys the transmitter for nothing.
        const nowBand = freqToBand(hz);
        if (
          nowBand !== wasBand &&
          (await getBooleanSetting("flex.atuOnBandChange", false))
        ) {
          console.log(`[radio] band ${wasBand ?? "?"} -> ${nowBand ?? "?"} — running the ATU`);
          noPower.carrier(Date.now());
          await shared.client.command("atu start").catch(() => {});
        }
        if (nowBand !== wasBand) noiseFloor.reset();
        return true;
      },
      broadcast,
      log: (line) => console.log(`[radio] ${line}`),
      flushDecodes,
    });
    activeGuards = operating.guards;
    activeTxPower = operating.txPower;
    qsoController = operating.qsoController;
    autoOperator = operating.autoOperator;
    if (operating.pskUploader) pskUploader = operating.pskUploader;
  };

  // Track the dial frequency so decodes can be attributed to a band. The DAX
  // stream carries audio only — it has no idea what the radio is tuned to.
  const rig = new FlexClient(host);
  await rig.connect();
  await rig.subscribe("slice all");
  await rig.subscribe("tx all");
  // Read-only, for the transmit trace: the ATU and an amplifier both sit in the transmit path
  // and both can hold or stop it.
  await rig.subscribe("atu all");
  await rig.subscribe("amplifier all");

  // EVERYTHING THE RADIO SAYS ABOUT TRANSMITTING, into the trace. The interlock's `reason=` and
  // `source=`, the ATU, the amplifier: on 2026-10-25 none of it was kept, and once the radio
  // was idle again none of it could be asked for. See lib/radio/tx-trace.ts.
  // RECEIVE is what the radio reports to a connection that is not the transmitting client.
  const NORMAL_INTERLOCK = new Set(["READY", "RECEIVE", "PTT_REQUESTED", "TRANSMITTING", "UNKEY_REQUESTED"]);
  rig.on("status", (st) => {
    const obj = st.object.split(/\s+/)[0] ?? st.object;
    if (obj !== "interlock" && obj !== "atu" && obj !== "amplifier") return;
    const f = st.fields;
    // The interlock's static configuration (delays, ACC/RCA enables) comes on its own lines
    // and only when changed; the state line is the one that matters.
    if (obj === "interlock" && f.state === undefined && f.tx_allowed === undefined) return;
    const text = Object.entries(f)
      .filter(([, v]) => v !== "")
      .map(([k, v]) => `${k}=${v}`)
      .join(" ");
    txTrace.note(Date.now(), `${st.object} ${text}`);
    // Anything but the states of an ordinary transmission, or any stated reason, is
    // worth a line of its own the moment it happens.
    if (obj === "interlock" && ((f.state && !NORMAL_INTERLOCK.has(f.state)) || f.reason)) {
      console.warn(`[radio] interlock ${text}`);
    }
  });
  // The radio's own announcements (`M` lines): faults and warnings it volunteers. Never logged
  // before, and rare enough that every one is.
  rig.on("message", (m) => {
    console.warn(`[radio] the radio says (${m.code}): ${m.text}`);
    txTrace.note(Date.now(), `message ${m.code} ${m.text}`);
  });
  // Is the radio answering ANYTHING while keyed? A ping a second on this connection, not the
  // one that keys: if these stall too, it is the radio or the path to it, not one command.
  let tracePing: NodeJS.Timeout | null = null;
  let pingInFlight = false;
  const stopTracePing = () => {
    if (tracePing) clearInterval(tracePing);
    tracePing = null;
  };

  const applySlice = () => {
    const slice = rig.activeSlice();
    if (!slice?.freqHz) return;

    status.dialFrequency = slice.freqHz;
    status.band = freqToBand(slice.freqHz);
    status.mode = slice.mode;
    saveLastTune(slice.freqHz, slice.mode ?? null);
    // On this radio `mode` IS the modulation, so the two agree — but reported in the shared
    // vocabulary, because SmartSDR says DIGU where this project says USB-D and the CAT panel
    // offers one list. Unmapped, the picker fell through to its placeholder and read "DIGU",
    // which is exactly what a broken control looks like.
    status.radioMode = fromFlexMode(slice.mode);

    // RE-CHECKED ON EVERY SLICE UPDATE. The preflight version is computed once at attach
    // and is wrong for ever after the mode changes: setting the slice to DIGU left the
    // stale "TX slice mode is USB" standing, which is worse than no warning at all
    // because it says the thing you just fixed is still broken.
    const digitalSlice = (slice.mode ?? "").toUpperCase().startsWith("DIG");
    status.txWarnings = [
      ...status.txWarnings.filter((w) => !w.startsWith("TX slice mode is")),
      ...(digitalSlice
        ? []
        : [`TX slice mode is ${slice.mode}, not DIGU/DIGL - no audio will reach the transmitter`]),
    ];
    // The slice blockers, for the same reason. Only once a transmitter is attached, since
    // until then there is no slice of ours to measure against; the indices are the radio's,
    // so this connection's view of the slices answers for the shared one. A transmit slice
    // moved onto another band still blocks here, and one moved back clears.
    if (flexSliceIndex !== null) {
      status.txBlockers = replaceTxSliceBlockers(
        status.txBlockers,
        txSliceBlockers({ slices: [...rig.state.slices.values()], operatingSliceIndex: flexSliceIndex }),
      );
    }
    // NOT `status.deCall = rig.state.callsign`. That is the callsign typed into the Flex's own
    // settings, and it overwrote the station identity set when the transmitter attached - so
    // JS8, SSTV, the JS8 auto-replier and the cluster self-filter all ran under whatever the
    // radio was configured with, whichever station the log was operating as. The identity is
    // the station record's, set in attachTransmitter, and nothing else writes it in Flex mode.
    // What the radio calls itself, from `info` — "FLEX-6400". Set here rather than at
    // connect because readInfo() is what fills it in.
    status.radio = { vendor: "flex", model: rig.state.model ?? "FlexRadio", host };

    // A DIGU slice does not say whether it is carrying FT8 or FT4, and the two
    // have different window lengths — decode one as the other and you get
    // nothing. The dial frequency is the reliable discriminator, so unless the
    // mode is pinned in Settings it is inferred from where the radio is tuned.
    if (configuredMode === "auto") {
      // A slice in CW mode is CW whatever the dial says: the operator switched the radio.
      const guess = decideMode(slice.freqHz, /^CW/i.test(slice.mode ?? ""));
      if (source.setMode(guess.mode)) {
        console.log(
          `[bridge] ${(slice.freqHz / 1e6).toFixed(3)} MHz -> decoding ${guess.mode}` +
            (guess.certain
              ? ` (${guess.matched?.band} calling frequency)`
              : stickyMode
                ? ` (no calling frequency nearby — staying on ${guess.mode}, as chosen)`
                : " (no known calling frequency nearby — defaulting to FT8)"),
        );
        if (isStreamMode(guess.mode) || guess.mode === "JS8") streamText = "";
        // A message half sent on a dial that moved would leave the far end a partial.
        if (guess.mode !== "JS8" && js8Sender.current.sending) {
          js8Sender.cancel();
          console.log("[js8] message cancelled: the decoder left JS8");
        }
        // The window length changed, so the deadline for "no window arrived" must too.
        // Armed on FT8 and left alone, it fired 136 s into the first WSPR window and the
        // restart resumed FT8 - which looked exactly like WSPR not working.
        if (watchdog) {
          const timeoutMs = windowTimeoutMs(source.periodMs, watchdogPeriods);
          watchdog.retime(timeoutMs);
          console.log(
            `[bridge] liveness watchdog retimed for ${guess.mode}: restart if no decode window for ${Math.round(timeoutMs / 1000)}s`,
          );
        }
      }
      status.subMode = guess.mode;
    } else {
      status.subMode = source.mode;
    }
    // Landing on a WSPR frequency with an automatic mode running would mean an FT8
    // sequencer listening to beacons and CQing over them. The retune was the operator's;
    // stopping auto is the only safe reading of it.
    applyStreamTuning(status.subMode);
    if (status.subMode && NO_SEQUENCER_MODES.has(status.subMode)) {
      const a = activeAuto();
      if (a && a.state.mode !== "off") {
        a.setMode("off");
        // Saved, as the operator turning it off is: the landing was the operator's choice
        // of mode. Unsaved, the next bridge restart resumed the stored hunt, and the
        // automation gate dutifully pulled the radio off the RTTY signal being watched and
        // back to FT8 - three times in one afternoon on 14.085. The schedule still starts
        // the station at its next boundary; only the resume of a run the operator left is
        // gone.
        void persistAutoMode("off");
        console.log(`[bridge] ${status.subMode} has nothing for a sequencer to answer - automatic mode stopped`);
      }
    }
    // A dial moved off every calling frequency for the sequencer's mode while it runs: stop
    // it, contact and all, before its next transmission. The start is already refused there
    // (the /auto check, after FT8 on 7.200), but nothing re-asked once running: on
    // 2026-10-15 a receive-only VARA watch retuned the slice to 3.585, the Winlink channel,
    // mid-QSO, and the hunt sent "D2QA K9XYZ EN61" there into a 9.9:1 SWR before the SWR
    // guard stopped the next one. Saved as off, as the stop above is.
    {
      const a = activeAuto();
      const q = activeQso();
      const running = (a !== null && a.state.mode !== "off") || (q?.state.active ?? false);
      const why = sequencerOffFrequency(status.subMode, slice.freqHz ?? null, running);
      if (why) {
        a?.setMode("off");
        void persistAutoMode("off");
        void q?.halt();
        console.log(`[bridge] ${why} - automatic mode and the contact in progress stopped before anything more is sent there`);
      }
    }

    broadcast({ kind: "status", status });
  };
  rig.on("slice", applySlice);
  flexRefresh = applySlice;
  rig.on("transmit", (tx) => {
    status.transmitting = tx;
    // WHEN THE RADIO WAS ACTUALLY ON THE AIR, kept so a skipped window can be told from
    // one we caused. The pipeline cannot answer this: a Flex never calls `muteUntil` (DAX
    // audio just stops), and the guard-tail drop makes any `dropUntil` test true for
    // every window. The radio's own transmit transitions are the only ground truth, and
    // they cover a front-panel key or an ATU tune as well as our own transmissions.
    if (tx) {
      txSpanStart = Date.now();
      noPower.keyed(txSpanStart);
      txTrace.keyed(txSpanStart);
      stopTracePing();
      tracePing = setInterval(() => {
        if (pingInFlight) return;
        pingInFlight = true;
        const sent = Date.now();
        void rig.command("ping", 5_000).then((r) => {
          pingInFlight = false;
          txTrace.ping(r.status === 0 ? Date.now() - sent : null);
        });
      }, 1_000);
    } else if (txSpanStart !== null) {
      stopTracePing();
      const trace = txTrace.unkeyed(Date.now());
      txSpans.push([txSpanStart, Date.now()]);
      if (txSpans.length > 40) txSpans.shift();
      txSpanStart = null;

      // KEYED, AND NOTHING CAME OUT. Judged by NoPowerWatch: a blip too short to meter says
      // nothing either way, a span the meter never reported on gets a quieter note rather
      // than the alarm, and a span that made power clears both, where the alarm otherwise
      // stayed up until the bridge restarted.
      const verdict = noPower.unkeyed(Date.now());
      const held = verdict ? `${(verdict.heldMs / 1000).toFixed(1)}s` : "";
      const sliceMode = (status.mode ?? "").toUpperCase();
      const modeWrong = sliceMode !== "" && !sliceMode.startsWith("DIG");
      if (verdict?.kind === "no-power") {
        console.error(
          `[radio] TRANSMITTED WITH NO POWER OUT - keyed ${held} and the radio ` +
            `reported no forward power. ` +
            (verdict.carrier
              ? `This was a Tune carrier or ATU cycle, which carries no DAX audio, so check the ` +
                `tune power, the ATU and the transmit antenna.`
              : modeWrong
                ? `The TX slice is in ${sliceMode}, not DIGU/DIGL: in a voice mode the radio takes audio ` +
                  `from the microphone and ignores the DAX stream DigiShack is feeding it. Set the slice ` +
                  `to DIGU on the Rig page or in SmartSDR.`
                : `The slice mode looks right (${sliceMode || "unknown"}), so check the DAX TX channel, ` +
                  `the transmit antenna, and whether another client holds the transmitter.`),
        );
      } else if (verdict?.kind === "unmetered") {
        console.warn(
          `[radio] keyed ${held} and the forward-power meter never reported - power out cannot be ` +
            `judged for this transmission (no FWDPWR meter, or the meter stream stopped)`,
        );
      }
      // Where the operator is, not only in a log nobody opens.
      const warnings = applyNoPowerVerdict(
        status.txWarnings,
        verdict,
        verdict?.kind === "unmetered"
          ? `Keyed ${held} and the forward-power meter never reported - ${UNMETERED_TAG}`
          : `Keyed ${held} with ${NO_POWER_TAG}` +
              (verdict?.carrier
                ? " - on a Tune/ATU carrier"
                : modeWrong
                  ? ` - the TX slice is ${sliceMode}, not DIGU/DIGL`
                  : ""),
      );
      if (trace) {
        if (verdict?.kind === "no-power" || verdict?.kind === "unmetered") console.error(`[tx-trace] ${trace}`);
        else console.log(`[tx-trace] ${trace}`);
      }
      if (warnings !== status.txWarnings) {
        if (verdict?.kind === "powered") {
          console.log(`[radio] forward power is back (keyed ${held}) - the power-out warning is cleared`);
        }
        status.txWarnings = warnings;
      }
      // And a run of them is recovered from, not only reported: see onNoPowerVerdict.
      void onNoPowerVerdict(verdict);
    }
    // Duty tracking follows the RADIO, not our intent. An ATU tune, a manual key from
    // the front panel or SmartSDR all heat the same finals, and a cooldown that only
    // counted DigiShack's own transmissions would under-report exactly when the
    // operator was busiest.
    if (tx) paDuty.keyed();
    else paDuty.unkeyed();
    broadcast({ kind: "status", status });
  });
  rig.on("status", (st) => {
    // The radio's CW pitch changed: the decoder follows it.
    if (st.object === "transmit" && (st.fields.pitch !== undefined || st.fields.cw_pitch !== undefined) && status.subMode === "CW") cwApply?.();
    // The transmit object carries rfpower; surface it so the UI slider can show
    // the radio's actual setting rather than an optimistic guess.
    if (st.object.split(/\s+/)[0] !== "transmit") return;
    let changed = false;
    if (st.fields.rfpower !== undefined) {
      const p = Number(st.fields.rfpower);
      if (Number.isFinite(p) && p !== status.rfPower) {
        status.rfPower = p;
        applyPowerWarning(p);
        changed = true;
      }
    }
    // The transmit passband, read off the same object. See status.txFilterHiHz.
    const hi = rig.state.txFilterHiHz;
    if (hi !== status.txFilterHiHz) {
      status.txFilterHiHz = hi;
      status.maxTxOffsetHz = resolveMaxTxOffset(hi);
      changed = true;
    }
    if (changed) broadcast({ kind: "status", status });
  });

  flexRig = rig;

  await rig.readInfo();
  await new Promise((r) => setTimeout(r, 1_500));
  applySlice();

  await source.start();

  // Arm liveness once the source is up. The watchdog stays unarmed until the first
  // window arrives, so discovery and the client handshake are not counted against it.
  //
  // Exiting is the cure, not a reconnect: a hung event loop or a socket that stopped
  // delivering cannot be repaired from inside the process that is hung. PM2 restarts
  // us, bounded by min_uptime and max_restarts so a radio that is genuinely off does
  // not become an invisible flap.
  if (watchdogEnabled) {
    watchdog = new LivenessWatchdog({
      timeoutMs: windowTimeoutMs(source.periodMs, watchdogPeriods),
      label: "flex decode pipeline",
      onDead: ({ sinceMs, label }) => {
        console.error(
          `[bridge] WATCHDOG: no ${label} activity for ${Math.round(sinceMs / 1000)}s — ` +
            `the process is running but not working. Exiting so PM2 restarts it.`,
        );
        // Unkey, email, exit: see exitForRestart.
        exitForRestart("watchdog", `Bridge restarted itself (${label} stalled)`, [
          `No ${label} activity for ${Math.round(sinceMs / 1000)}s — the process was running but not working, so it exited for PM2 to restart.`,
          "One of these is routine after a network blip. Several in a row means something is genuinely wrong — read the bridge log.",
        ]);
      },
    });
    watchdog.start();
    console.log(
      `[bridge] liveness watchdog armed: restart if no decode window for ` +
        `${Math.round(windowTimeoutMs(source.periodMs, watchdogPeriods) / 1000)}s`,
    );

    // A SECOND watchdog, on the audio itself.
    //
    // The one above beats on the `window` event, and its own comment says why that was
    // chosen: a window arrives once per T/R period whether or not anything decoded, so it
    // stops only when the machinery stops. That is true and it is not enough, because the
    // windows are driven by a TIMER. On 10 August 2026 the radio stopped sending DAX audio
    // and panadapter frames entirely — the TCP control link stayed up and answered status
    // queries — and the pipeline went on producing empty windows on schedule. The watchdog
    // beat happily through four minutes of a dead receiver, decoding nothing, until it was
    // restarted by hand. A heartbeat taken from our own clock cannot notice that the radio
    // went quiet.
    //
    // So this one beats on ACTUAL AUDIO PACKETS arriving from the radio. Nothing we do can
    // fake it: if the samples stop, this stops.
    //
    // The timeout is generous on purpose. DAX RX audio legitimately goes quiet while the
    // radio transmits, and an FT8 over is about thirteen seconds; a band change or a slice
    // retune pauses it briefly too. 90 s is far longer than any of those and far shorter
    // than the four minutes this was worth catching.
    audioWatchdog = new LivenessWatchdog({
      timeoutMs: AUDIO_STALL_MS,
      label: "receiver audio",
      onDead: ({ sinceMs, label }) => {
        console.error(
          `[bridge] WATCHDOG: no ${label} from the radio for ${Math.round(sinceMs / 1000)}s — ` +
            `the control link may still be up, but nothing is being received. Exiting so PM2 restarts it.`,
        );
        exitForRestart("watchdog-audio", "Bridge restarted itself (receiver audio stopped)", [
          `No audio arrived from the radio for ${Math.round(sinceMs / 1000)}s.`,
          "The control connection can stay up while the radio stops sending DAX audio and panadapter frames — decoding quietly stops and the waterfall freezes, with nothing in the log to say so.",
          "The bridge exited so PM2 could restart it, which re-creates the DAX stream.",
        ]);
      },
    });
    audioWatchdog.start();
    console.log(
      `[bridge] audio watchdog armed: restart if no receiver audio for ${AUDIO_STALL_MS / 1000}s`,
    );
  } else {
    console.log("[bridge] liveness watchdog is OFF (bridge.watchdog.enabled=false)");
  }

  // Attach transmit only once the source is live — it shares the source's
  // GUI-client connection, socket and slice, none of which exist before start().
  try {
    await attachTransmitter();
  } catch (err) {
    console.error(
      "[radio] transmitter failed to attach:",
      err instanceof Error ? err.message : err,
    );
  }
  activeQso = () => qsoController;
  activeAuto = () => autoOperator;

  // The operating schedule. Read once at start, like every other bridge setting.
  //
  // Through the automation gate: a scheduled start on JS8, WSPR, RTTY or CW first puts the
  // radio on FT8 on the same band. The operator at the screen gets a refusal instead
  // (POST /auto below); the schedule has nobody to refuse to.
  const stopSchedule = runSchedule({
    ...schedule,
    auto: () => (autoOperator ? gateAutomation(autoOperator, automationGate) : null),
  });

  status.commandChannel = true;
  broadcast({ kind: "status", status });

  // Supervision.
  //
  // A dropped TCP command channel does not stop DAX audio, so the failure is
  // invisible: decodes carry on while every command silently fails with the
  // client's own -1 status. Rebuilding the whole source is the right response
  // rather than patching state — the streams, the GUI-client registration, the
  // slice binding and the TX routing all have to be re-established together, and
  // start() already knows how to do that in the right order.
  let restarting = false;
  /**
   * Set by teardown(), and the difference between an outage and a decision.
   *
   * `rig.disconnect()` and `source.stop()` both emit `disconnected`, so releasing the
   * radio ON PURPOSE fired this supervisor and it dutifully brought the radio back:
   *   - FT-0 engaged, tore the source down, and the reconnect undid the panic stop.
   *     The one control that should always work was reconnecting the radio it had just
   *     stopped.
   *   - Switching to the Icom released the FlexRadio, which then rebuilt itself, so both
   *     radios ran at once and the schedule turned hunt back on for the one that was
   *     supposed to be off the air. Observed live, transmitting.
   */
  let releasing = false;
  const onLost = (which: string) => (err: Error | null) => {
    if (releasing) return;
    status.commandChannel = false;
    status.connected = false;
    status.connectionError = `${which} connection lost${err ? `: ${err.message}` : ""}`;
    status.connectAttempt = 0;
    broadcast({ kind: "status", status });
    console.error(
      `[radio] ${which} connection lost${err ? `: ${err.message}` : ""} — rebuilding`,
    );
    if (restarting) return;
    restarting = true;

    void (async () => {
      holdAutoMode();
      // This sets `releasing` on THIS source's closure, which is right: it is being
      // discarded. The rebuilt one gets its own flag, cleared.
      await teardown().catch(() => {});

      const lostAt = Date.now();
      // How often to nag while the radio stays unreachable, and when the next one is due.
      // Read once, outside the loop: a reconnect loop that hits the database every 41
      // seconds for four days would be its own small fault.
      const reminderMs =
        (await getNumberSetting("alerts.radioDownReminderHours", 12)) * 3_600_000;
      let nextReminderAt = 0;
      for (let attempt = 1; ; attempt++) {
        const wait = Math.min(30_000, 2_000 * attempt);
        await new Promise((r) => setTimeout(r, wait));
        try {
          console.log(`[radio] reconnect attempt ${attempt}…`);
          flexTeardown = await startFlexSource();
          console.log("[radio] reconnected");
          status.connectionError = null;
          status.connectAttempt = 0;
          void clearAlert("radio-down", "FlexRadio is back", [
            `Reconnected after ${attempt} attempt(s), down ${Math.round((Date.now() - lostAt) / 60_000)} minute(s).`,
          ]);
          await resumeHeldAutoMode();
          return;
        } catch (e) {
          console.error(
            `[radio] reconnect attempt ${attempt} failed:`,
            e instanceof Error ? e.message : e,
          );
          status.connectionError = e instanceof Error ? e.message : String(e);
          status.connectAttempt = attempt;
          broadcast({ kind: "status", status });
          // Ten attempts is ~4 minutes of backoff — past any restart blip, well
          // before "attempt 300 overnight", which is the incident this line is for.
          //
          // AND THEN KEEP REMINDING. This fired once, at attempt 10, and never again:
          // after a power cut on 11 August the radio did not come back on the network and
          // the bridge retried 8,223 times over 94 hours in complete silence. One email
          // four minutes in, then nothing for four days, while the line below promised to
          // "email again when it is back" — true, and worthless when it never comes back.
          //
          // A radio that is off needs somebody to walk over and switch it on, and the
          // only thing that produces that is a message that keeps arriving.
          if (attempt === 10 || (nextReminderAt !== 0 && Date.now() >= nextReminderAt)) {
            const downMin = Math.round((Date.now() - lostAt) / 60_000);
            nextReminderAt = Date.now() + reminderMs;
            void raiseAlert(
              "radio-down",
              downMin >= 60
                ? `Turn on the radio — unreachable for ${Math.round(downMin / 60)}h`
                : "FlexRadio unreachable",
              [
                `The FlexRadio has been unreachable for ${downMin} minutes (${attempt} reconnect attempts).`,
                `Last error: ${e instanceof Error ? e.message : e}`,
                "Nothing is being decoded and nothing is being logged until it is back.",
                "Check that the radio is powered on — after a mains outage it comes back in standby, not on — and that it is on the network.",
                `This reminder repeats every ${Math.round(reminderMs / 3_600_000)}h until the radio answers.`,
              ],
              // Past the six-hour alert cooldown on purpose: the whole point is repetition.
              { always: true },
            );
          }
        }
      }
    })();
  };

  const guiClient = source.shared?.client;
  guiClient?.once("disconnected", onLost("radio audio/command"));
  rig.once("disconnected", onLost("rig status"));

  const teardown = async (): Promise<void> => {
    // Anything that follows is a release we asked for, not a radio that went away.
    releasing = true;
    // Or the rebuilt source ends up with a second schedule fighting it for the mode.
    stopSchedule();
    // Stop the watchdog FIRST, and this is not tidiness.
    //
    // It was never stopped here, so during a reconnect the old one kept counting
    // against a source that no longer existed and exited the process after two
    // minutes — meaning the rebuild only ever survived if it beat that clock, and a
    // radio that was genuinely away hit PM2's max_restarts and stayed down. The
    // watchdog exists to catch "running but not working"; a rebuild we started
    // ourselves is neither, and the supervisor below is what covers it.
    watchdog?.stop();
    watchdog = null;
    // The audio watchdog goes too, and it matters more than the other: stopping the
    // source stops the audio by definition, so leaving it armed would guarantee a
    // spurious restart every time the bridge tears itself down on purpose.
    audioWatchdog?.stop();
    audioWatchdog = null;
    await source.stop().catch(() => {});
    rig.disconnect();
    flexGuiClient = null;
    flexRig = null;
    flexSliceIndex = null;
    flexSource = null;
  };

  flexTeardown = teardown;
  return teardown;
}

/**
 * Stand the Icom up and hook it to this module's shared state.
 *
 * The dependencies are passed explicitly rather than letting `icom-source.ts` import
 * from here, because that would be a cycle: this file already imports it. Passing them
 * also makes the list of things the bridge actually shares with a radio driver visible
 * in one place, which the FlexRadio path has never had.
 */
/**
 * The keyboard modes' starting tuning, from Settings. Both radios: it was loaded only in the
 * FlexRadio's start-up, so on the Icom every carrier, size and Hell mode set in Settings
 * was ignored and the decoders ran on their defaults.
 */
async function loadStreamTuning(): Promise<void> {
  rttyTuning.centreHz = await getNumberSetting("rtty.centreHz", RTTY_CENTRE_HZ);
  rttyTuning.shiftHz = await getNumberSetting("rtty.shiftHz", RTTY_SHIFT_HZ);
  rttyCode = {
    figures: ((await getSetting("rtty.figures")) ?? "us").toLowerCase() === "ita2" ? "ita2" : "us",
    usos: await getBooleanSetting("rtty.usos", true),
    squelch: await getNumberSetting("rtty.squelch", 0.7),
  };
  cwTuning.pitchHz = await getNumberSetting("cw.pitchHz", 600);
  cwTuning.wpm = await getNumberSetting("cw.wpm", 20);
  cwTuning.thresholdDb = await getNumberSetting("cw.thresholdDb", 16);
  pskTuning.centreHz = await getNumberSetting("psk31.centreHz", PSK31_CENTRE_HZ);
  {
    const speed = await getNumberSetting("psk31.speed", 31);
    pskTuning.speed = isPskSpeed(speed) ? speed : 31;
  }
  pskTuning.squelch = await getNumberSetting("psk31.squelch", 0.5);
  oliviaTuning.centreHz = await getNumberSetting("olivia.centreHz", 1500);
  {
    const tones = await getNumberSetting("olivia.tones", 16);
    const bandwidth = await getNumberSetting("olivia.bandwidth", 500);
    const size = OLIVIA_MODES.find((m) => m.tones === tones && m.bandwidth === bandwidth) ?? { tones: 16, bandwidth: 500 };
    oliviaTuning.tones = size.tones;
    oliviaTuning.bandwidth = size.bandwidth;
  }
  oliviaTuning.threshold = await getNumberSetting("olivia.threshold", 4);
  hellTuning.centreHz = await getNumberSetting("hell.centreHz", HELL_CENTRE_HZ);
  {
    const v = await getSetting("hell.variant");
    hellTuning.variant = isHellVariant(v) ? v : "feld";
  }
  jttyTuning.txHz = await getNumberSetting("jtty.txHz", JTTY_DEFAULT_HZ);
  oliviaTuning.code = ((await getSetting("olivia.code")) ?? "olivia").toLowerCase() === "contestia" ? "contestia" : "olivia";
  {
    const r = ((await getSetting("rsid.receive")) ?? "switch").toLowerCase();
    rsidTuning.receive = r === "notify" || r === "off" ? r : "switch";
  }
  rsidTuning.transmit = await getBooleanSetting("rsid.transmit", false);
  publishRsid();
}

async function startIcomBridge(): Promise<() => Promise<void>> {
  const watchdogEnabled = await getBooleanSetting("bridge.watchdog.enabled", true);
  const watchdogPeriods = await getNumberSetting("bridge.watchdog.periods", 8);
  let watchdog: LivenessWatchdog | null = null;

  console.log(`[bridge] Icom at ${await icomTarget()}`);

  // Rebuild the session when it drops, rather than waiting for the watchdog to exit
  // the process and hoping PM2 brings it back.
  //
  // The Icom lives at the end of a VPN here, which is exactly where a session drops for
  // twenty seconds and comes back. Exiting was the only response this path had, and PM2
  // gives up after max_restarts — so a handful of blips took the station off the air
  // until somebody noticed and typed `pm2 start`.
  let restarting = false;
  /** See the FlexRadio's: a release we asked for must not look like an outage. */
  let releasing = false;
  const onLost = (reason: string): void => {
    if (releasing || restarting) return;
    restarting = true;
    console.error(`[radio] Icom session lost (${reason}) — rebuilding`);
    status.connectionError = reason;
    status.connectAttempt = 0;
    broadcast({ kind: "status", status });

    void (async () => {
      holdAutoMode();
      await teardown().catch(() => {});

      const lostAt = Date.now();
      // Same nagging as the FlexRadio loop, and read the same way. See there for why one
      // alert at attempt 10 was not enough.
      const reminderMs =
        (await getNumberSetting("alerts.radioDownReminderHours", 12)) * 3_600_000;
      let nextReminderAt = 0;
      for (let attempt = 1; ; attempt++) {
        const wait = Math.min(30_000, 2_000 * attempt);
        await new Promise((r) => setTimeout(r, wait));
        try {
          console.log(`[radio] Icom reconnect attempt ${attempt}…`);
          flexTeardown = await startIcomBridge();
          console.log("[radio] Icom reconnected");
          status.connectionError = null;
          status.connectAttempt = 0;
          void clearAlert("radio-down", "Icom is back", [
            `Reconnected after ${attempt} attempt(s), down ${Math.round((Date.now() - lostAt) / 60_000)} minute(s).`,
          ]);
          await resumeHeldAutoMode();
          return;
        } catch (e) {
          console.error(
            `[radio] Icom reconnect attempt ${attempt} failed:`,
            e instanceof Error ? e.message : e,
          );
          status.connectionError = e instanceof Error ? e.message : String(e);
          status.connectAttempt = attempt;
          broadcast({ kind: "status", status });
          // Same threshold and key as the Flex loop: one radio runs at a time, and
          // "the radio is down" is one condition wherever it happens.
          if (attempt === 10 || (nextReminderAt !== 0 && Date.now() >= nextReminderAt)) {
            const downMin = Math.round((Date.now() - lostAt) / 60_000);
            nextReminderAt = Date.now() + reminderMs;
            void raiseAlert(
              "radio-down",
              downMin >= 60
                ? `Turn on the radio — unreachable for ${Math.round(downMin / 60)}h`
                : "Icom unreachable",
              [
                `The Icom has been unreachable for ${downMin} minutes (${attempt} reconnect attempts).`,
                `Last error: ${e instanceof Error ? e.message : e}`,
                "Nothing is being decoded and nothing is being logged until it is back.",
                "Check that the radio is powered on and on the network.",
                `This reminder repeats every ${Math.round(reminderMs / 3_600_000)}h until the radio answers.`,
              ],
              { always: true },
            );
          }
        }
      }
    })();
  };

  const bridge = await startIcomSource({
    onLost,
    onModeChanged: (mode) => icomModeChanged(mode),
    decideMode: (hz, cw) => decideMode(hz, cw),
    setRefresh: (fn) => {
      icomRefresh = fn;
    },
    onDecodedWindow,
    broadcast,
    status,
    freqToBand,
    // So a contact's decodes can be found in the database the moment it is logged; the
    // insert is batched on a one-second timer and the last message of the exchange is
    // normally still in the buffer.
    flushDecodes,
    onAudio: (samples) => sendAudio(samples),
    onSpectrum: (row) => {
      lastSpectrum = row as typeof lastSpectrum;
      broadcast(lastSpectrum);
    },
    onTelemetry: (t) => {
      lastTelemetry = t as typeof lastTelemetry;
      broadcast({ kind: "telemetry", telemetry: lastTelemetry });
    },
    noiseDbm: () => noiseFloor.dbm(),
    onSmeter: (m) => {
      broadcast({ kind: "smeter", dbm: m.dbm, fwdDbm: m.fwdDbm, at: m.at });
      sampleSstvSmeter(m.dbm);
      // Same path as the FlexRadio: whatever forward power this radio reports.
      activeTxPower?.sample(m.fwdDbm);
      noPower.sample(m.fwdDbm);
      if (!status.transmitting) noiseFloor.sample(m.dbm);
    },
    armWatchdog: (periodMs, label) => {
      if (!watchdogEnabled) {
        console.log("[bridge] liveness watchdog is OFF (bridge.watchdog.enabled=false)");
        return;
      }
      const timeoutMs = windowTimeoutMs(periodMs, watchdogPeriods);
      watchdog = new LivenessWatchdog({
        timeoutMs,
        label,
        onDead: ({ sinceMs, label: l }) => {
          console.error(
            `[bridge] WATCHDOG: no ${l} activity for ${Math.round(sinceMs / 1000)}s — ` +
              `the process is running but not working. Exiting so PM2 restarts it.`,
          );
          setTimeout(() => process.exit(1), 250);
        },
      });
      watchdog.start();
      console.log(
        `[bridge] liveness watchdog armed: restart if no decode window for ${Math.round(timeoutMs / 1000)}s`,
      );
    },
    beatWatchdog: () => watchdog?.beat(),
  });

  // The operating schedule, which this path did not have at all until now: no timed
  // modes, no sleep hours, no PA duty rest. The duty tracker follows the transmitter,
  // which is the only thing on this path that knows when the radio is keyed — the
  // FlexRadio learns it from the radio's own transmit status instead.
  const schedule = await readScheduleConfig();
  const paPoll = setInterval(() => {
    if (bridge.transmitter?.transmitting) schedule.paDuty.keyed();
    else schedule.paDuty.unkeyed();
  }, 1_000);
  paPoll.unref?.();
  const stopSchedule = runSchedule({
    ...schedule,
    auto: () => bridge.operating?.autoOperator ?? null,
  });

  // Hand the operating layer to the control API, exactly as the FlexRadio path does.
  //
  // This is the whole of what used to be missing. Auto Hunt, Auto CQ, Hunt POTA, Chase
  // POTA and the Call button all reach the radio through these four handles, and on the
  // Icom every one of them was still the `() => null` this module starts with.
  const op = bridge.operating;
  icomSource = bridge.source;
  activeQso = () => op?.qsoController ?? null;
  activeAuto = () => op?.autoOperator ?? null;
  activeGuards = op?.guards ?? null;
  activeTxPower = op?.txPower ?? null;
  activeTx = bridge.transmitter;
  if (op?.pskUploader) pskUploader = op.pskUploader;

  // The stream modes, which the Icom never had: RTTY, CW, PSK31, Olivia, SSTV, Hell and
  // JTTY. The Icom reports no CW pitch, so the setting stands. The Icom hears itself
  // transmit, so the stream decoder is not fed while it is keyed.
  await loadStreamTuning();
  wireStreamTuning(bridge.source, () => null);
  wireStreamEvents(bridge.source, () => watchdog?.beat());
  bridge.source.muteStreamWhile(() => bridge.transmitter?.transmitting ?? false);
  icomModeChanged = (mode) => {
    status.subMode = mode;
    applyStreamTuning(mode);
  };
  icomModeChanged(bridge.source.mode);
  if (!op) {
    console.warn(
      "[radio] Icom automatic modes are unavailable — see the transmit warning above",
    );
  }

  broadcast({ kind: "status", status });

  const teardown = async (): Promise<void> => {
    releasing = true;
    stopSchedule();
    clearInterval(paPoll);
    // Same reasoning as the FlexRadio's: a rebuild we started ourselves must not be
    // shot by the liveness watchdog half way through.
    watchdog?.stop();
    watchdog = null;
    activeQso = () => null;
    activeAuto = () => null;
    activeGuards = null;
    activeTxPower = null;
    activeTx = null;
    icomSource = null;
    await bridge.stop();
  };

  flexTeardown = teardown;

  // A session that opened but carries nothing gets rebuilt — AFTER teardown exists.
  //
  // Doing this from inside startIcomSource reached a `teardown` that had not been
  // created yet and killed the process on the first restart that failed to carry, which
  // is precisely the restart this whole change is about. The fact comes back from the
  // source; the decision is made here, where the means to act on it is in scope.
  //
  // Bounded at two: if the CI-V address is genuinely wrong, or the radio is genuinely
  // silent, no number of rebuilds helps and a loop would throw away whichever half does
  // work — and on the failing restarts audio carried perfectly while CI-V did not.
  if (!bridge.carrying.ok) {
    if (streamRecoveryAttempts < MAX_STREAM_RECOVERIES) {
      streamRecoveryAttempts++;
      console.error(
        `[radio] rebuilding the Icom session (attempt ${streamRecoveryAttempts} of ` +
          `${MAX_STREAM_RECOVERIES}) — the radio is probably still holding an older one`,
      );
      onLost("streams opened but carried nothing");
    } else {
      console.error(
        `[radio] Icom still not carrying after ${MAX_STREAM_RECOVERIES} rebuilds. ` +
          `Carrying on with whatever works — check the CI-V address, or power-cycle the ` +
          `radio to release a stuck session.`,
      );
    }
  } else {
    streamRecoveryAttempts = 0;
  }

  return teardown;
}

/**
 * How many times to rebuild an Icom session that opens but does not carry.
 *
 * Module scope because the bridge is rebuilt on each attempt, so a counter inside it
 * would reset every time and loop for ever.
 */
const MAX_STREAM_RECOVERIES = 2;
let streamRecoveryAttempts = 0;

/**
 * The UDP socket, when the external decoder is the source.
 *
 * Module-level so the source can be switched at runtime: it used to be a local in
 * main(), which was fine when the choice was made once at startup and never revisited.
 */
let udpSocket: dgram.Socket | null = null;

/**
 * Bring up whichever source is selected.
 *
 * FT-0's release path used to call `startFlexSource()` unconditionally, so releasing a
 * full stop on the Icom went looking for a FlexRadio on the network and failed. FT-0 is
 * the one control that should always work, on whichever radio.
 */
async function startActiveSource(): Promise<() => Promise<void>> {
  if (status.source === "icom") return startIcomBridge();
  if (status.source === "flex") return startFlexSource();

  udpSocket = await startUdp();
  return async () => {
    udpSocket?.close();
    udpSocket = null;
  };
}

/**
 * Start the operating schedule for whichever radio is running.
 *
 * The logic lives in lib/radio/schedule-runner.ts so it can be tested without a radio,
 * a socket or a database — the two rules that matter (act only on a change, never
 * overwrite the operator mid-block) are exactly what quietly regresses.
 *
 * The PA duty tracker is passed in rather than created here because it follows the
 * RADIO's transmit state, which only the source knows how to observe: an ATU tune or a
 * manual key from the front panel heats the same finals as a CQ.
 */
function runSchedule(opts: {
  cfg: ScheduleConfig;
  errors: string[];
  paDuty: PaDutyTracker;
  /** The schedule's persisted last answer, so a restart is not a fresh change. */
  lastApplied: AutoMode | null;
  /** The operator behind the automation gate: see lib/radio/automation-gate.ts. */
  auto: () => SchedulableAuto | null;
}): () => void {
  // A disabled schedule must also CLEAR the display — the setting can be turned off
  // between source rebuilds, and a stale "Scheduled hunt until 22:00" from the
  // previous run would be worse than nothing.
  status.schedule = null;

  const runner = startScheduleRunner({
    cfg: opts.cfg,
    errors: opts.errors,
    paDuty: opts.paDuty,
    auto: opts.auto,
    initialLastScheduled: opts.lastApplied,
    onChanged: (mode) => {
      void persistAutoMode(mode);
      void persistScheduleApplied(mode);
      broadcast({ kind: "status", status });
    },
    onDecision: (d) => {
      // THE STREAM FOLLOWS THE STATION, when the operator asks it to.
      //
      // Hooked to the schedule's DECISION rather than to a timer of its own, so one clock
      // decides when the station operates and the broadcast simply agrees with it. A second
      // schedule would be a second answer to the same question, and the two would drift the
      // first time either was edited.
      //
      // CALLED BEFORE THE CHANGE CHECK BELOW, and that placement is the whole fix.
      //
      // It sat after it, and the operator asked exactly the right question: "i enabled the
      // schedule after the start of the schedule will it still go live?" It did not, and the
      // reason was two faults stacked:
      //
      //   * The check below returns when the decision has not CHANGED — every tick after
      //     the first. So the hook could only ever fire on a boundary crossing.
      //   * The schedule runner starts inside the source-attach path, which runs EARLIER in
      //     `main()` than the line that arms this hook. So the one call that could have
      //     started the stream went to the no-op stub, and every tick after it returned
      //     early. Enabling the setting mid-block did nothing until 06:00 the next morning
      //     — and not even then, because the first tick after a restart is also the only one
      //     that gets through.
      //
      // De-duplication belongs in ONE place, and it is already in the hook:
      // `streamFollowingSchedule` makes it idempotent, so calling it every thirty seconds
      // is correct and costs a settings-cache read.
      //
      // Fire-and-forget: starting an encoder must never delay or fail the schedule tick
      // that also decides whether the radio transmits.
      void followScheduleWithStream(d.mode);

      const cur = status.schedule;
      // Reasons tick over on their own ("PA cooling down for another 4 min"), so
      // compare content, not identity — and only say something when it changed.
      if (cur && cur.mode === d.mode && cur.reason === d.reason) return;
      status.schedule = { mode: d.mode, reason: d.reason, suppressed: d.suppressed };
      broadcast({ kind: "status", status });
    },
    log: (line) => console.log(`[radio] ${line}`),
    logError: (line) => console.error(`[radio] ${line}`),
  });
  return runner.stop;
}

/** Read the schedule's settings. Shared, because both radios want the same answer. */
async function readScheduleConfig(): Promise<{
  cfg: ScheduleConfig;
  errors: string[];
  paDuty: PaDutyTracker;
  lastApplied: AutoMode | null;
}> {
  const parsed = parseSchedule((await getSetting("schedule.hours")) ?? "");
  const cfg: ScheduleConfig = {
    enabled: await getBooleanSetting("schedule.enabled", false),
    blocks: parsed.blocks,
    sleep: parseRange((await getSetting("schedule.sleep")) ?? ""),
    paAfterMinutes: await getNumberSetting("schedule.paAfterMinutes", 0),
    paRestMinutes: await getNumberSetting("schedule.paRestMinutes", 10),
  };
  const storedLast = (await getSetting(KEY_SCHED_LAST)) ?? "";
  return {
    cfg,
    errors: parsed.errors,
    paDuty: new PaDutyTracker(cfg.paAfterMinutes, cfg.paRestMinutes),
    lastApplied: isAutoMode(storedLast) ? storedLast : null,
  };
}

/**
 * Ask a time server how wrong this machine's clock is, and compensate.
 *
 * FT8 tolerates roughly a second of error before decoding degrades and other stations
 * stop decoding you — and that failure reads exactly like a dead band, which is why it is
 * worth measuring rather than assuming. DigiShack cannot set the system clock (elevation
 * on Windows, root on Linux, and in a container the clock belongs to the host), so it
 * measures the difference and applies it internally instead.
 *
 * Returns what happened so the control API can report it to whoever pressed the button.
 */
async function syncClock(): Promise<{ ok: boolean; detail: string }> {
  const server = ((await getSetting("time.ntpServer")) ?? "").trim();
  if (!server) {
    clearCorrection();
    return { ok: false, detail: "No time server configured (time.ntpServer is blank)" };
  }

  const correct = await getBooleanSetting("time.correct", true);
  const r = await querySntp({ server });
  if (!r.ok) {
    // Not fatal and not even unusual: a station without internet still operates, it just
    // has to trust its own clock.
    console.warn(`[time] could not reach ${server}: ${r.error}`);
    return { ok: false, detail: `Could not reach ${server}: ${r.error}` };
  }

  const outcome = applyMeasurement({
    offsetMs: r.sample.offsetMs,
    delayMs: r.sample.delayMs,
    source: r.sample.server,
    correct,
  });
  console.log(
    `[time] ${server} (stratum ${r.sample.stratum}, ${Math.round(r.sample.delayMs)}ms round trip): ` +
      outcome.reason,
  );
  broadcast({ kind: "clock", clock: clockState() });
  return { ok: true, detail: outcome.reason };
}

/** Measure at startup, then on a timer. */
function startClockSync(intervalMinutes: number): void {
  void syncClock();
  if (intervalMinutes <= 0) return;
  const timer = setInterval(() => void syncClock(), Math.max(1, intervalMinutes) * 60_000);
  timer.unref?.();
}

/**
 * Keep trying to bring the selected source up, in the background.
 *
 * Used when the radio is not there at startup. Backs off to thirty seconds and does not
 * give up, because "the radio is off" and "the VPN is down" both end the same way — the
 * radio comes back — and a bridge that had exited would need someone to notice and
 * restart it. Stops as soon as the operator picks a different source, since switching
 * starts one itself.
 */
let sourceRetry: NodeJS.Timeout | null = null;

function retrySourceInBackground(): void {
  if (sourceRetry) return;
  let attempt = 0;
  const startedAt = Date.now();
  let nextReminderAt = 0;

  const tick = async (): Promise<void> => {
    attempt++;
    if (flexTeardown) {
      // Something else brought a source up — the picker, or FT-0's release.
      sourceRetry = null;
      return;
    }
    try {
      flexTeardown = await startActiveSource();
      console.log(`[bridge] the ${status.source} source came up on attempt ${attempt}`);
      status.connectionError = null;
      status.connectAttempt = 0;
      // Say so, but only if the absence was announced. clearAlert already checks that.
      void clearAlert("radio-down", "Radio is back", [
        `The ${status.source} source came up on attempt ${attempt}, after ${Math.round((Date.now() - startedAt) / 60_000)} minute(s) unavailable.`,
      ]);
      broadcast({ kind: "status", status });
      sourceRetry = null;
      return;
    } catch (err) {
      // One line per attempt, not a stack: an unreachable radio is an ordinary state,
      // and a stack trace every thirty seconds buries everything else in the log.
      console.error(
        `[bridge] ${status.source} still unavailable (attempt ${attempt}): ${
          err instanceof Error ? err.message : err
        }`,
      );

      // The reason the browser could not see. Broadcast every attempt so the Debug panel
      // tracks the live retry count, not just the first failure.
      status.connectionError = err instanceof Error ? err.message : String(err);
      status.connectAttempt = attempt;
      broadcast({ kind: "status", status });

      // AND EMAIL ABOUT IT, on the same schedule as the reconnect loop.
      //
      // This is a SECOND path to the same condition and it had no alerting at all, which
      // is how a fixed reconnect loop can still leave an operator uninformed. `onLost`
      // handles a live radio that goes away; this handles a radio that was already gone
      // when the bridge started — which is precisely what a mains outage produces when it
      // takes the server down too, and therefore the likelier of the two after a power
      // cut. Found because restarting the bridge to deploy the reconnect-loop fix put it
      // straight down this path instead.
      const downMin = Math.round((Date.now() - startedAt) / 60_000);
      if (attempt === 3 || (nextReminderAt !== 0 && Date.now() >= nextReminderAt)) {
        const reminderMs =
          (await getNumberSetting("alerts.radioDownReminderHours", 12)) * 3_600_000;
        nextReminderAt = Date.now() + reminderMs;
        void raiseAlert(
          "radio-down",
          downMin >= 60
            ? `Turn on the radio — unreachable for ${Math.round(downMin / 60)}h`
            : `Radio not found at startup (${status.source})`,
          [
            `The ${status.source} radio has not answered since the bridge started, ${downMin} minute(s) ago (${attempt} attempts).`,
            `Last error: ${err instanceof Error ? err.message : err}`,
            "Nothing is being decoded and nothing is being logged until it is back.",
            "Check that the radio is powered on — after a mains outage it comes back in standby, not on — and that it is on the network.",
            `This reminder repeats every ${Math.round(reminderMs / 3_600_000)}h until the radio answers.`,
          ],
          { always: true },
        );
      }

      sourceRetry = setTimeout(() => void tick(), Math.min(30_000, 5_000 * attempt));
      sourceRetry.unref?.();
    }
  };

  sourceRetry = setTimeout(() => void tick(), 5_000);
  sourceRetry.unref?.();
}

/**
 * Switch radios without restarting the process.
 *
 * The alternative is "change the setting, then restart the bridge", which is two steps
 * and a terminal for something an operator does to try the other radio. The order here
 * is the FT-0 order, for the same reason: stop the automatic modes and unkey BEFORE
 * anything is torn down, because a transmitting radio is the urgent part.
 *
 * The setting is written as well as applied. A switch that lasted until the next restart
 * and then silently reverted would be worse than no switch at all.
 */
async function switchSource(
  kind: "flex" | "icom" | "wsjtx",
  opts: { restart?: boolean } = {},
): Promise<{ ok: boolean; error?: string }> {
  if (kind === status.source && !opts.restart) return { ok: true };

  console.log(`[bridge] ${opts.restart ? "restarting" : "switching"} source: ${status.source} -> ${kind}`);
  activeAuto()?.setMode("off");
  autoResumeMode = null;
  await persistAutoMode("off");
  try {
    await activeTx?.unkey();
  } catch {
    /* the teardown below drops the radio anyway */
  }

  await (flexTeardown ?? (async () => {}))().catch(() => {});
  flexTeardown = null;
  udpSocket?.close();
  udpSocket = null;

  // A retry loop for the OLD source must not resurrect it under the new one.
  if (sourceRetry) clearTimeout(sourceRetry);
  sourceRetry = null;

  status.source = kind;
  status.radio = null;
  status.connected = false;
  status.commandChannel = false;
  status.transmitting = false;
  status.dialFrequency = null;
  status.band = null;
  // The external decoder path has no per-radio gate of its own; it keeps reading the
  // FlexRadio's, which is what it has always done.
  activeRadio = kind === "icom" ? "icom" : "flex";
  // A paused auto mode belongs to the radio it was paused on.
  disarmRestoreAuto = "off";
  // The old source is torn down and the new one not yet started: the one moment no audio is
  // flowing, so every listener hears the new rate before the new radio's first sample.
  announceAudioFormat();

  const user = opts.restart ? null : await prisma.user.findFirst({ select: { id: true } });
  if (user) {
    await writeSettings([{ key: "digital.source", value: kind }], user.id);
    invalidateSettingsCache();
  }

  broadcast({ kind: "status", status });

  try {
    flexTeardown = await startActiveSource();
    console.log(`[bridge] source is now ${kind}`);
    broadcast({ kind: "status", status });
    return { ok: true };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    console.error(`[bridge] could not start ${kind}: ${error}`);
    broadcast({ kind: "status", status });
    // Keep trying. Picking a radio that is currently off is a perfectly reasonable thing
    // to do — it says which radio you WANT — and it should come up when the radio does.
    retrySourceInBackground();
    return { ok: false, error };
  }
}

/**
 * Operate as another station: K9XYZ -> K9EX.
 *
 * The station is the callsign on the air, the grid in every CQ, the station every contact is
 * logged to, and - through lib/station/scope.ts - the accounts those contacts upload to. So a
 * switch is treated like a change of radio, not a setting:
 *
 *   - REFUSED while transmitting. A contact half-sent under one call and finished under
 *     another is a contact nobody can log honestly.
 *   - Automation stops and stays stopped (switchSource does that), so nothing calls CQ under
 *     the new callsign until a person turns it back on deliberately.
 *   - ActiveStation is written before the restart, read uncached by attachTransmitter and the
 *     Icom source, so the rebuilt operating layer can only come up as the new station.
 *   - The source is torn down and restarted, dropping the old identity everywhere at once:
 *     the QSO controller, the auto-operator, PSKReporter, JS8 and SSTV all rebuild from it.
 */
async function switchStation(stationId: string, actorId: string | null): Promise<{ ok: boolean; error?: string; callsign?: string }> {
  const target = await prisma.station.findUnique({ where: { id: stationId } });
  if (!target) return { ok: false, error: "No such station" };
  if (status.transmitting) return { ok: false, error: "Transmitting - wait for the transmission to end, then switch." };
  const current = await activeStation();
  if (current?.id === target.id) return { ok: true, callsign: target.callsign };

  await prisma.activeStation.upsert({
    where: { id: 1 },
    update: { stationId: target.id, setById: actorId },
    create: { id: 1, stationId: target.id, setById: actorId },
  });
  console.log(`[bridge] operating as ${target.callsign} (${target.grid}) - was ${current?.callsign ?? "none"}`);
  status.deCall = target.callsign;
  status.deGrid = target.grid;
  // The JS8 auto-replier keeps its own copy of the identity, and on the Icom nothing
  // reconfigures it during the restart. Anything it had queued was addressed as the old call.
  js8Replier.configure({ mycall: target.callsign, mygrid: target.grid });
  js8ReplyQueue.length = 0;
  const r = await switchSource(status.source as "flex" | "icom" | "wsjtx", { restart: true });
  return { ...r, callsign: target.callsign };
}

async function main(): Promise<void> {
  const configuredSource = ((await getSetting("digital.source")) ?? "wsjtx").toLowerCase();
  // "omega" still means the external decoder.
  //
  // It named one particular fork of WSJT-X and was never a thing DigiShack did. The
  // migration rewrites the stored value, but an install configured from .env, or one
  // restored from an older database, must not silently fall through to a source it was
  // never told to use — and the fall-through here is the external decoder anyway, so
  // the only visible difference would be the log line lying about which it picked.
  const digitalSource = configuredSource === "omega" ? "wsjtx" : configuredSource;
  console.log(
    `[bridge] digital.source = ${digitalSource}` +
      (configuredSource === digitalSource ? "" : ` (stored as "${configuredSource}")`),
  );

  // The raw decode log, if the operator asked for one. Opened before any source, so
  // a bad path is reported at startup rather than once per window forever — and not
  // fatal, because losing a log file is not a reason to take the radio off the air.
  const csvDir = (await getSetting("digital.decodeCsvDir"))?.trim();
  if (csvDir) {
    const log = new DecodeCsvLog(csvDir, (m) =>
      console.error(`[bridge] decode CSV write failed: ${m}`),
    );
    try {
      await log.open();
      decodeCsv = log;
      console.log(`[bridge] logging every decode to ${csvDir}/decodes-YYYY-MM-DD.csv`);
    } catch (err) {
      console.error(
        `[bridge] cannot write decodes to ${csvDir}: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  // Kept for readability; the live handle is flexTeardown, which the supervisor
  // updates whenever it rebuilds the source.
  let stopFlex: (() => Promise<void>) | null = null;

  status.source = digitalSource === "flex" ? "flex" : digitalSource === "icom" ? "icom" : "wsjtx";
  activeRadio = status.source === "icom" ? "icom" : "flex";

  // A radio that is switched off must not stop the bridge from starting.
  //
  // This used to be a bare `await`, so a radio that did not answer threw out of main(),
  // the process exited, PM2 restarted it, and it threw again — 147 restarts against a
  // FlexRadio whose VPN was down, until PM2 gave up. Meanwhile the web page said "no
  // bridge answering", which is a far worse diagnosis than "the radio is not connected":
  // it points at the wrong machine entirely.
  //
  // There is no reason for it. The control API, the status feed, FT-0 and the radio
  // picker are all useful with no radio attached — the picker especially, since the
  // answer may well be "use the other one". So the failure is reported, retried in the
  // background, and everything else comes up regardless.
  try {
    stopFlex = await startActiveSource();
  } catch (err) {
    console.error(
      `[bridge] the ${status.source} source did not start: ${
        err instanceof Error ? err.message : err
      }`,
    );
    console.error(
      "[bridge] carrying on without a radio — the control API, the status feed and the " +
        "radio picker all work, and the source will be retried in the background.",
    );
    status.connected = false;
    status.commandChannel = false;
    status.connectionError = err instanceof Error ? err.message : String(err);
    status.connectAttempt = 0;
    retrySourceInBackground();
  }

  const bridgePort = await getNumberSetting("bridge.port", 3101);
  let token = await getSetting("bridge.token");

  // Self-provision the control-API secret. It only authenticates the web app
  // (same install, same database) to this process, so there is nothing for an
  // operator to decide — a missing token just means first run. Requires an admin
  // user to attribute the settings write to; without one, control stays off.
  if (!token) {
    const admin = await prisma.user.findFirst({ where: { role: "ADMIN" } });
    if (admin) {
      const minted = randomBytes(24).toString("hex");
      const result = await writeSettings(
        [{ key: "bridge.token", value: minted }],
        admin.id,
      );
      if (result.updated.includes("bridge.token")) {
        token = minted;
        console.log("[radio] control API key self-provisioned");
      } else {
        console.warn(
          `[radio] could not self-provision the control key: ${JSON.stringify(result.rejected)}`,
        );
      }
    } else {
      console.warn(
        "[radio] control API disabled: no admin user exists yet to own the access key. It self-provisions on the next start after /setup.",
      );
    }
  }

  // -------------------------------------------------------------------------
  // YouTube Live
  // -------------------------------------------------------------------------

  /** Frames a second. Ten is plenty for a waterfall — it is a scrolling picture, not a camera. */
  const STREAM_FPS = 10;
  // THE GEOMETRY IS IMPORTED, not declared here. It used to be a block of `const`s in this
  // function body, which meant no check could see it while `drawtext` painted labels from
  // the other half of it in lib/stream/youtube.ts. Every mismatch was found by the operator
  // looking at his own stream. It now lives in lib/stream/layout.ts, asserted by
  // `npm run check:stream-layout`.
  const STREAM_W = FRAME_W;
  const STREAM_H = FRAME_H;
  const STREAM_TOP_MARGIN = TOP_MARGIN;
  const STREAM_LEFT_MARGIN = LEFT_MARGIN;

  /**
   * The right column: band conditions beside a small map of the last day.
   *
   * "the whole top right is empty" — and it was. The text sat in a column down the left of
   * a 1280-pixel frame and the other 60% was black, against a previous stream that carried
   * WSJT-X, GridTracker's map and a solar panel at once.
   */


  /**
   * Everything on the right, refreshed slowly.
   *
   * Solar indices move on a scale of hours, band activity on minutes, and the day's
   * contacts change a few times an hour. Redrawing them at ten frames a second would mean
   * a PSKReporter query and a database scan per frame; once a minute is generous for all
   * three. Held here so the frame timer only ever copies pixels.
   */
  let sideBands: BandChip[] = [];
  let sideSolar: { sfi: number | null; ssn: number | null; kp: number | null } | null = null;
  let sideContacts: MapPoint[] = [];
  let sideHeardBy: MapPoint[] = [];
  let sideHome: MapPoint | null = null;
  let sideAt = 0;
  /** Recently worked, for the panel under the chips. */
  let sideRecent: { call: string; band: string }[] = [];
  /** How many stations heard US, and in how many entities. */
  let sideHeardSummary: { stations: number; entities: number } | null = null;

  /**
   * Callsigns viewers have asked us to work.
   *
   * NEVER CALLED AUTOMATICALLY. A callsign typed by a stranger on the internet must not key
   * a transmitter — this is a list for the operator, which is exactly what was asked for:
   * "people can comment what band they are on or their callsign and i will go hunt them".
   */
  let chatRequests: ChatRequest[] = [];
  let chatId: string | null = null;
  let chatPageToken: string | null = null;
  let chatNextPollAt = 0;
  /** Whether chat reading is on, refreshed with the panels so the ticker can honour it. */
  let chatReadEnabled = false;

  async function pollChat(): Promise<void> {
    if (Date.now() < chatNextPollAt) return;
    // Set BEFORE the work, so a slow or failing call cannot be re-entered on the next tick
    // and spend quota twice.
    chatNextPollAt = Date.now() + 30_000;
    try {
      chatReadEnabled = await getBooleanSetting("youtube.readChat", false);
      if (!chatReadEnabled) return;
      if (!(await youtubeConnected())) return;
      const key = (await getSetting("youtube.streamKey"))?.trim();
      if (!key) return;

      if (!chatId) {
        chatId = await liveChatIdForStream(key);
        if (!chatId) return;
      }
      const page = await fetchChatPage(chatId, chatPageToken);
      chatPageToken = page.nextPageToken;

      const found: ChatRequest[] = [];
      for (const m of page.messages) {
        const r = parseChatRequest(m.text, m.author, m.at);
        if (r) found.push(r);
      }
      if (found.length > 0) {
        chatRequests = mergeRequests(chatRequests, found);
        for (const r of found) {
          console.log(`[chat] ${r.from} asked for ${r.callsign}${r.band ? " on " + r.band : ""}`);
        }
      } else {
        chatRequests = mergeRequests(chatRequests, []);
      }

      const seconds = await getNumberSetting("youtube.chatPollSeconds", 30);
      chatNextPollAt = Date.now() + nextPollDelay(page.pollingIntervalMillis, seconds);
    } catch (e) {
      // A chat failure must never touch the broadcast. Backed off hard rather than retried:
      // the likeliest cause is an exhausted quota, and retrying spends what is left of it.
      chatId = null;
      chatNextPollAt = Date.now() + 5 * 60_000;
      console.log(`[chat] paused 5 min: ${(e as Error).message}`);

      // AN EXPIRED TOKEN IS NOT A CHAT PROBLEM, and treating it as one cost ten days of
      // broadcasting. Every YouTube call shares this credential: when it dies, the daily
      // broadcast is never created, never renamed, never put on air. ffmpeg carries on
      // pushing 4500 kbps into an ingest with nothing attached, `stream.running` stays
      // true, the rig page says "live", and the only symptom is that nobody can watch.
      //
      // MEASURED, not imagined. The refresh token was stored 2026-09-03 11:21 and a
      // consent screen left in Testing expires one after SEVEN DAYS, so it died around the
      // 10th. This exact sentence — which names its own fix — was then written to the log
      // every five minutes for ten days and reached nobody, because the catch that
      // produced it treated it as a chat hiccup and backed off. The operator found it by
      // noticing his channel had been dark for eleven days.
      //
      // So the auth case is separated from the transient one and raised. It is the whole
      // integration failing, not one poller.
      const why = (e as Error).message;
      if (/invalid_grant|refresh token|reconnect/i.test(why)) {
        void raiseAlert(
          "youtube-auth",
          "YouTube has stopped accepting our credentials",
          [
            why,
            "",
            "Until this is fixed nothing on the channel updates: no broadcast is created for",
            "the day, the title is never set, and nothing is put on air. The encoder keeps",
            "running and the rig page keeps saying the stream is live, because it is still",
            "pushing video — into an ingest with no broadcast attached, which nobody can see.",
            "",
            "Two steps, and the first is the one that stops it happening again:",
            "  1. Google Cloud Console, APIs & Services, OAuth consent screen: PUBLISH APP.",
            "     While it is in Testing, Google expires every refresh token after 7 days.",
            "  2. DigiShack, Settings, YouTube: Connect, to store a fresh token.",
          ],
        );
      }
    }
  }

  async function refreshSidePanels(): Promise<void> {
    if (Date.now() - sideAt < 60_000) return;
    sideAt = Date.now();
    try {
      const solar = await fetchSolar();
      sideSolar = solar ? { sfi: solar.sfi, ssn: solar.ssn, kp: solar.kp } : null;

      const lon = sideHome?.lon ?? -87;
      const hour = new Date().getUTCHours();
      // The bands the station actually works, graded by the same estimator the Decodes
      // page uses — so the stream and the page cannot disagree about whether 20 m is open.
      // PSKREPORTER, which fills the two columns that shipped empty in 1.173.0: the entity
      // count per band, and the stations that heard US. Its own cache and a shared on-disk
      // record keep the bridge and the web tier from asking twice per interval from one
      // address — see lib/propagation.
      let psk: Awaited<ReturnType<typeof fetchPskActivity>> = null;
      try {
        psk = await fetchPskActivity({
          mode: (status.subMode ?? status.mode ?? "FT8").toUpperCase(),
          contact: "digishack",
          ourCallsign: status.deCall ?? null,
        });
      } catch {
        /* the entity columns stay at their previous values rather than dropping to zero */
      }
      const byBand = new Map((psk ?? []).map((p) => [p.band.toUpperCase(), p]));

      const wanted = ["80M", "40M", "30M", "20M", "17M", "15M", "12M", "10M"];
      const since = new Date(Date.now() - 24 * 3600 * 1000);
      const rows = await prisma.qso.groupBy({
        by: ["band"],
        where: { startTime: { gte: since } },
        _count: { _all: true },
      });
      const counts = new Map(rows.map((r) => [r.band.toUpperCase(), r._count._all]));
      sideBands = wanted.map((band) => {
        const a = byBand.get(band);
        return {
          band,
          // STATIONS ON THE AIR, not contacts we made. The chips answer "is this band
          // alive", and our own QSO count answers a different question the header already
          // carries. Falls back to our count only when PSKReporter has nothing.
          count: a?.transmitting ?? counts.get(band) ?? 0,
          entities: a?.entities ?? 0,
          usability: estimateUsability(band, solar, hour, lon),
        };
      });

      // CONTACTS OF THE LAST 24 HOURS, placed by their grid. A contact without one is
      // simply not plotted rather than dropped at 0,0 — the Gulf of Guinea is where every
      // missing coordinate goes, and a cluster there is a lie the map tells confidently.
      const qsos = await prisma.qso.findMany({
        where: { startTime: { gte: since }, gridSquare: { not: null } },
        select: { gridSquare: true },
        take: 2_000,
      });
      const pts: MapPoint[] = [];
      for (const q of qsos) {
        const ll = q.gridSquare ? gridToLatLon(q.gridSquare) : null;
        if (ll) pts.push(ll);
      }
      sideContacts = pts;

      // THE GAP UNDER THE CHIPS: what we have just worked, and who is hearing us. Both
      // answer a question a viewer actually has while watching a station operate, and both
      // come from data already fetched a few lines above.
      const lastFew = await prisma.qso.findMany({
        where: { startTime: { gte: new Date(Date.now() - 6 * 3600 * 1000) } },
        orderBy: { startTime: "desc" },
        select: { callsign: true, band: true },
        take: 6,
      });
      sideRecent = lastFew.map((q) => ({ call: q.callsign, band: q.band }));

      const heard = (psk ?? []).reduce(
        (acc, b) => ({ stations: acc.stations + (b.heardUsBy ?? 0), entities: acc.entities }),
        { stations: 0, entities: 0 },
      );
      sideHeardSummary = heard.stations > 0 ? heard : null;

      if (!sideHome && status.deGrid) {
        const ll = gridToLatLon(status.deGrid);
        if (ll) sideHome = ll;
      }
    } catch {
      /* the panels keep their previous values; a failed refresh is not worth a stream */
    }
  }

  /**
   * QSOs today, for the overlay.
   *
   * Cached and refreshed on a slow timer rather than counted per frame: at ten frames a
   * second a database round trip per frame would be 600 queries a minute to render one
   * number that changes a few times an hour.
   */
  let streamQsosToday = 0;
  let streamQsoCountAt = 0;

  async function refreshStreamQsoCount(): Promise<void> {
    if (Date.now() - streamQsoCountAt < 30_000) return;
    streamQsoCountAt = Date.now();
    try {
      const start = new Date();
      start.setUTCHours(0, 0, 0, 0);
      streamQsosToday = await prisma.qso.count({ where: { startTime: { gte: start } } });
    } catch {
      /* the overlay keeps the previous number; a failed count is not worth dropping a stream over */
    }
  }

  async function startStream(): Promise<{ ok: boolean; detail: string }> {
    if (liveStream?.status.running) {
      return { ok: true, detail: "Already streaming." };
    }
    const key = (await getSetting("youtube.streamKey"))?.trim();
    if (!key) {
      return {
        ok: false,
        detail:
          "No YouTube stream key is set. Settings → YouTube Live, then copy the key from YouTube Studio → Go Live.",
      };
    }
    // THE DEFAULT LIVES IN ONE PLACE, and it did not a moment ago. This read hardcoded
    // `?? 2500) || 2500`, which is the figure YouTube recommends for 720p — so raising the
    // default in `lib/stream/youtube.ts` to the 1080p figure changed NOTHING, because the
    // bridge always passed an explicit 2500 and an explicit argument wins over a default.
    // The result would have been 1080p carried at a 720p bitrate: MORE pixels sharing the
    // SAME bits, which is worse per pixel than the 720p it replaced, on a change whose
    // entire purpose was legibility. `undefined` now means "no setting", and the one
    // default that exists is the encoder's own.
    const configured = Number(await getSetting("youtube.videoBitrateKbps"));
    const bitrate = Number.isFinite(configured) && configured > 0 ? configured : undefined;

    const stream = new YouTubeStream({
      streamKey: key,
      width: STREAM_W,
      height: STREAM_H,
      fps: STREAM_FPS,
      videoBitrateKbps: bitrate,
      audioRate: DAX_SAMPLE_RATE,
      // Logged through the bridge's own console, with the key rewritten out first.
      onLog: (line) => console.log(line),
    });
    const canvas = new WaterfallCanvas({ width: STREAM_W, height: STREAM_H }, {
      topMargin: STREAM_TOP_MARGIN,
      leftMargin: STREAM_LEFT_MARGIN,
    });

    try {
      await stream.start();
    } catch (err) {
      return { ok: false, detail: (err as Error).message };
    }

    liveStream = stream;
    liveCanvas = canvas;
    lastStreamError = null;

    // ONE FRAME PER TICK whether or not the radio produced a spectrum row. The encoder
    // wants a steady rate; feeding it only when the receiver has something to say is how a
    // stream drifts out of sync with its own audio and then stalls when the band goes quiet.
    liveTimer = setInterval(() => {
      if (!liveStream || !liveCanvas) return;
      // ffmpeg gone — a rejected stream key is the common way, and YouTube rejects one
      // within a second of connecting. Tear the timers down rather than spending the rest
      // of the day drawing frames into a closed pipe.
      if (!liveStream.status.running) {
        void stopStream();
        return;
      }
      liveStream.writeFrame(liveCanvas.rgb);
      void refreshStreamQsoCount();
    }, Math.round(1000 / STREAM_FPS));

    // The text is rebuilt once a second, not per frame: `drawtext` re-reads the file every
    // frame anyway, and rewriting it ten times a second would be ten times the disk churn
    // for a list that changes once a cycle.
    const overlayTimer = setInterval(() => {
      if (!liveStream) return;
      // ENOUGH TO FILL THE COLUMN, and TIED TO THE COLUMN so it cannot fall behind it.
      // This was 12 while the list shared a 280-pixel margin with the waterfall, and 12
      // left two thirds of a full-height column blank on the live stream. Taking the
      // budget itself rather than a number beside it means a taller frame cannot silently
      // starve the feed the way a hardcoded 36 would.
      const recent = recentDecodes.slice(-MAX_DECODES).reverse() as {
        timestamp: string;
        message: string;
        snr: number;
      }[];
      // WHO WE ARE WORKING, from the controller that is working them. `activeQso()` is the
      // same state the Decodes page renders, so the stream and the page cannot tell a
      // viewer and the operator different stories about one contact.
      const q = activeQso()?.state ?? null;
      const a = activeAuto()?.state ?? null;
      // THE RIGHT COLUMN. Drawn into the canvas's top margin, which the waterfall never
      // scrolls through — so this survives every frame until it is redrawn, and the frame
      // timer stays a pure buffer copy.
      void refreshSidePanels();
      // On the overlay tick, but paced entirely by its own clock — quota, not seconds, is
      // what limits this.
      void pollChat();
      if (liveCanvas) {
        const surface = { rgb: liveCanvas.rgb, width: STREAM_W, height: STREAM_H };
        // Two rows of chips, with the labels aligned to them by a shared character width —
        // the rectangles and the text are drawn by different systems and this is the only
        // thing that keeps them together across a row.
        const bandText = drawBandStrip(surface, sideBands, {
          x: BAND_X,
          // The SAME y the drawtext filter is given, and the line the first chip row lands
          // on: line 0 is the solar readout, line 1 is blank, line 2 is the first row.
          textY: BAND_Y,
          firstLine: 2,
          fontSize: FONT_SIZE,
          lineH: LINE_H,
          perRow: BAND_PER_ROW,
          charsPerChip: BAND_CHARS,
        });
        drawMap(surface, MAP_AREA, {
          contacts: sideContacts,
          heardBy: sideHeardBy,
          home: sideHome,
        });
        const sol = sideSolar;
        const solarLine = sol
          ? `SFI ${sol.sfi ?? "--"}   SSN ${sol.ssn ?? "--"}   Kp ${sol.kp ?? "--"}`
          : "SFI --   SSN --   Kp --";
        // Line 0 solar, line 1 blank, then the chip rows — matching `firstLine: 2` above.
        // Then the gap under them, which was black: what we have just worked, who is
        // hearing us, and anything a viewer has asked for in chat.
        const extra: string[] = [];
        if (sideRecent.length > 0) {
          extra.push(
            "WORKED  " + sideRecent.map((r) => `${r.call} ${r.band}`).slice(0, 3).join("   "),
          );
        }
        if (sideHeardSummary) {
          extra.push(`HEARD BY ${sideHeardSummary.stations} stations`);
        }
        if (chatRequests.length > 0) {
          extra.push(
            "REQUESTS  " +
              chatRequests
                .slice(0, 3)
                .map((r) => `${r.callsign}${r.band ? " " + r.band : ""}`)
                .join("   "),
          );
        }
        // THE INVITATION, along the bottom, now and then.
        //
        // A viewer who does not already know they can ask to be worked never will, because
        // nothing else on the frame says so. A permanent banner would sit across the thing
        // people came to watch, so it appears, stays long enough to be read, and goes.
        //
        // Only offered when chat is actually being read — inviting people to type a
        // callsign into a chat nobody is watching is worse than saying nothing.
        const ticker = chatReadEnabled
          ? tickerLine(
              [
                "Type your CALLSIGN and BAND in chat  —  e.g.  W1AW 20m  —  and I will call you",
                "Want a contact?  Put your callsign in the chat, with the band you are on",
                `${status.deCall ?? "This station"} is calling automatically — comment your callsign to be worked`,
              ],
              Date.now(),
            )
          : null;
        // THE TICKER'S BACKING IS THE FILTER'S, NOT OURS. Painting it into the canvas was
        // wrong in both positions it was tried: full-width it covered the decode column
        // permanently, because `push` never repaints x < leftMargin; moved clear of the
        // column it landed wholly inside the region `push` DOES scroll, and became a 57 px
        // opaque bar crawling up the waterfall for 157 s against a 120 s ticker period.
        // `drawtext` paints its own box over the finished video every frame, so it can do
        // neither. Nothing this function draws may sit below TOP_MARGIN.
        // NOT WHILE PAUSED. This timer runs every second, so without the guard it would
        // wipe the STANDING BY note one second after `/stream-pause` wrote it — and the
        // viewer would be left with a frozen, dimmed picture and no explanation, which is
        // indistinguishable from a broken stream.
        const held = liveStream.status.paused;
        liveStream.setTickerOverlay(
          held ? `STANDING BY — ${held}\n` : ticker ? ticker + "\n" : "",
        );

        // TRUNCATED TO THE COLUMN, which it was not. `SIDE_CHARS` was computed and asserted
        // and then read by nothing, so the right-hand column had a budget with no
        // enforcement — while the left column has clamped every line since the day
        // "waiting for RR73" printed over the band chips. `drawtext` does not wrap and has
        // no width to wrap at, so a long WORKED line ran straight over the map.
        //
        // The band block is exempt: `drawBandStrip` pads each label to exactly its own
        // character budget, so clipping it here would cut a chip's label off inside a
        // rectangle that is drawn to the full width.
        const fitSide = (l: string): string =>
          l.length <= SIDE_CHARS ? l : l.slice(0, SIDE_CHARS - 1) + "…";
        liveStream.setSideOverlay(
          [
            fitSide(solarLine),
            "",
            bandText,
            ...(extra.length ? [""] : []),
            ...extra.map(fitSide),
            "",
          ].join("\n"),
        );
      }

      liveStream.setOverlay(
        overlayText({
          callsign: status.deCall ?? "",
          grid: status.deGrid ?? "",
          band: status.band,
          mode: status.subMode ?? status.mode,
          dialHz: status.dialFrequency,
          qsosToday: streamQsosToday,
          decodes: recent.map((d) => ({
            at: (d.timestamp ?? "").slice(11, 19),
            message: d.message,
            snr: d.snr,
          })),
          maxDecodes: MAX_DECODES,
          columnChars: DECODE_CHARS,
          working: {
            theirCall: q?.active ? (q.theirCall ?? null) : null,
            phase: q?.active ? (q.state ?? null) : null,
            transcript: (q?.transcript ?? []).map((t) => ({
              dir: t.dir,
              message: t.message,
              snr: t.snr ?? null,
            })),
            // The fallback when no contact is running. `lastAction` already reads
            // "hunting K5QAA (-5 dB)" or "nobody callable this window", which is exactly
            // what a viewer wants to know during the gaps.
            hunting: a?.lastAction ?? null,
          },
        }),
      );
    }, 1_000);
    streamOverlayTimer = overlayTimer;

    {
      // FROM THE ENCODER, not from a local variable: this used to print the caller's own
      // `bitrate`, which is now undefined when no setting is stored.
      const e = stream.encoding;
      console.log(
        `[stream] live at ${e.width}x${e.height} ${e.fps}fps ${e.videoBitrateKbps}kbps` +
          `${bitrate === undefined ? " (default)" : " (from settings)"}`,
      );
    }

    // NAME THE DAY'S BROADCAST, if an account is connected. Deliberately after the encoder
    // is up and NOT awaited into the caller's response: a title is cosmetic and a Data API
    // call that is slow, rate-limited or unauthorised must never delay or fail going live.
    void (async () => {
      try {
        if (!(await youtubeConnected())) return;
        const template = (await getSetting("youtube.titleTemplate")) ?? "";
        if (!template.trim()) return;
        const facts = {
          callsign: status.deCall ?? "",
          grid: status.deGrid ?? "",
          band: status.band,
          mode: status.subMode ?? status.mode,
          qsos: streamQsosToday,
          date: new Date(),
        };
        const r = await setBroadcastDetails(
          key,
          renderTitle(template, facts),
          renderTemplate((await getSetting("youtube.description")) ?? "", facts),
        );
        console.log(`[stream] ${r.detail}`);

        // PUSHING IS NOT BROADCASTING, and the gap between them is invisible from here.
        //
        // `r.ok` is false when no live or ready broadcast is bound to our stream key. That
        // is not a cosmetic failure to rename something: it means YouTube is receiving
        // 4500 kbps and has nowhere to show it. Every broadcast on a reusable key goes
        // `complete` when the day ends, and YouTube does NOT mint a replacement — measured
        // on 2026-09-08, when four complete broadcasts were bound to this key and the
        // encoder had been feeding an ingest nobody could watch since the previous evening.
        //
        // The encoder keeps running, `stream.running` stays true and the rig page keeps
        // saying "live", so there is no symptom on this side at all. Somebody has to be
        // told.
        if (!r.ok) {
          void raiseAlert(
            "youtube-no-broadcast",
            "The stream is running but nobody can watch it",
            [
              r.detail,
              "",
              "The encoder is connected and pushing video, so the rig page shows the stream",
              "as live — but no broadcast on the channel is bound to this stream key and",
              "waiting, so there is nothing for a viewer to open.",
              "",
              "A broadcast goes 'complete' when it ends and can never be reused, and YouTube",
              "does not always create the next one. Start one in YouTube Studio (Go Live),",
              "or check Settings, YouTube if the account has become disconnected.",
            ],
          );
        }
      } catch (e) {
        // Named, not swallowed: a title that silently stops updating is the fault this
        // whole integration exists to avoid.
        console.log(`[stream] could not set the broadcast title: ${(e as Error).message}`);
        // AND ALERTED, for the same reason as the auth case below the chat poller: this
        // catch is the only place that learns the daily broadcast was never set up, and
        // for ten days it wrote that fact to a log nobody reads.
        void raiseAlert(
          "youtube-broadcast-failed",
          "The day's broadcast could not be set up",
          [
            (e as Error).message,
            "",
            "The encoder is running regardless, so the stream looks live on the rig page.",
            "If this is an expired credential, Settings, YouTube, Connect will fix it — and",
            "publishing the OAuth consent screen in Google Cloud Console stops Google",
            "expiring the token every 7 days.",
          ],
        );
      }
    })();
    return { ok: true, detail: "Streaming to YouTube. It takes YouTube about 20 seconds to show it." };
  }

  /**
   * Start or stop the broadcast with the operating schedule.
   *
   * OFF BY DEFAULT. An operator who has never asked for this must not find their channel
   * going live because a schedule block opened.
   *
   * Only acts on a CHANGE it cares about: the schedule ticks every 30 seconds and decides a
   * mode every time, so calling start on each tick would be a stream restart every half
   * minute. `startStream` is already idempotent while running, but the title update it
   * fires is a Data API call and those are quota.
   */
  let streamFollowingSchedule = false;
  followScheduleWithStream = async (mode: string) => {
    try {
      if (!(await getBooleanSetting("youtube.followSchedule", false))) return;
      const shouldRun = mode !== "off";
      if (shouldRun === streamFollowingSchedule) return;
      streamFollowingSchedule = shouldRun;
      if (shouldRun) {
        const r = await startStream();
        console.log(`[stream] schedule opened (${mode}) — ${r.detail}`);
      } else {
        await stopStream();
        console.log("[stream] schedule closed — stopped");
      }
    } catch (e) {
      console.log(`[stream] schedule hook failed: ${(e as Error).message}`);
    }
  };

  async function stopStream(): Promise<void> {
    const why = liveStream?.status.lastError ?? null;
    if (why) console.log(`[stream] stopped: ${why}`);
    lastStreamError = why;
    if (liveTimer) clearInterval(liveTimer);
    if (streamOverlayTimer) clearInterval(streamOverlayTimer);
    liveTimer = null;
    streamOverlayTimer = null;
    liveCanvas = null;
    const s = liveStream;
    liveStream = null;
    await s?.stop();
  }

  // A stream must not outlive the bridge: ffmpeg holds an RTMP connection open and YouTube
  // will happily keep showing a frozen frame to anyone watching.
  process.on("exit", () => {
    void liveStream?.stop();
  });

  // Only meaningful with an external decoder: the native paths have nothing to talk
  // to, and rig control there goes through the radio's own API instead.
  const sendToDecoder = (buf: Buffer): boolean => {
    if (!udpSocket || !status.peer) return false;
    udpSocket.send(buf, status.peer.port, status.peer.address);
    return true;
  };

  // DX cluster. lib/cluster owns the telnet link, the parsing and the spot list and follows
  // the cluster.* settings itself; this process only hands each new spot to the browsers.
  const cluster = startClusterService({ onSpot: (spot) => broadcast({ kind: "spot", spot }) });

  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", `http://localhost:${bridgePort}`);

      // Unauthenticated: read-only, and the web app polls it for the rig readout.
      if (req.method === "GET" && url.pathname === "/status") {
        refreshLinkStatus();
        sendJson(res, 200, {
          // Which radio this bridge drives. Always "main" for now; with several radios the
          // web checks it so a page meant for one radio never shows another's state.
          radioId: BRIDGE_RADIO_ID,
          status,
          recentDecodes: recentDecodes.slice(-50),
          qso: activeQso()?.state ?? null,
          auto: activeAuto()?.state ?? null,
          telemetry: lastTelemetry,
          // Counters and state only. The key is not here, is not derivable from anything
          // here, and this payload is served UNAUTHENTICATED to the web app.
          stream: liveStream?.status ?? { running: false, lastError: lastStreamError },
          clock: clockState(),
          // MEMORY, because the bridge grew from ~107 MB to 653 MB over 3.6 hours and
          // starved a deploy: the Next build was OOM-killed after it had already deleted
          // the previous output, leaving the web tier serving from memory with nothing on
          // disk to restart into.
          //
          // Reported rather than reasoned about, because the split is the whole diagnosis
          // and cannot be inferred from RSS. `heapUsed` growing means JS objects are being
          // retained — a cache, a queue, a listener holding a closure. `external` and
          // `arrayBuffers` growing means Buffers, which on this process means the VITA-49
          // UDP audio and the spectrum frames. Those are different faults with different
          // fixes, and RSS alone cannot tell them apart.
          //
          // `rss` is included for continuity with `ps`, which is what first showed this —
          // note pm2 reports the tsx WRAPPER (~36 MB), not the process doing the work.
          memory: (() => {
            const m = process.memoryUsage();
            return {
              rssMb: Math.round(m.rss / 1048576),
              heapUsedMb: Math.round(m.heapUsed / 1048576),
              heapTotalMb: Math.round(m.heapTotal / 1048576),
              externalMb: Math.round(m.external / 1048576),
              arrayBuffersMb: Math.round(m.arrayBuffers / 1048576),
              uptimeMin: Math.round(process.uptime() / 60),
            };
          })(),
        });
        return;
      }

      // Read-only, but behind the token like the control API: it carries the login callsign
      // and what the log still needs, which /status has no business serving to anyone.
      if (req.method === "GET" && url.pathname === "/cluster/spots") {
        if (!token) {
          sendJson(res, 503, { error: "Control API disabled: bridge.token is not configured" });
          return;
        }
        if (!tokensEqual((req.headers["x-bridge-token"] as string | undefined) ?? "", token)) {
          sendJson(res, 401, { error: "Bad or missing X-Bridge-Token" });
          return;
        }
        sendJson(res, 200, await cluster.snapshot());
        return;
      }

      if (req.method !== "POST") {
        sendJson(res, 404, { error: "Not found" });
        return;
      }

      // Everything below causes the radio to transmit, so it is token-guarded.
      if (!token) {
        sendJson(res, 503, {
          error: "Control API disabled: bridge.token is not configured",
        });
        return;
      }
      const provided = (req.headers["x-bridge-token"] as string | undefined) ?? "";
      // Constant time: a plain !== returns sooner the earlier the first wrong character.
      if (!tokensEqual(provided, token)) {
        sendJson(res, 401, { error: "Bad or missing X-Bridge-Token" });
        return;
      }

      // A request addressed to a different radio is refused, never acted on here. Absent
      // means this one, for every caller written before radios had ids.
      const addressed = (req.headers["x-radio-id"] as string | undefined)?.trim();
      if (addressed && addressed !== BRIDGE_RADIO_ID) {
        sendJson(res, 409, { error: `This bridge drives radio "${BRIDGE_RADIO_ID}", not "${addressed}"` });
        return;
      }

      // Native-path QSO control. These reach the QSO controller directly; they
      // exist only when digital.source is flex and a transmitter attached.
      if (url.pathname === "/power") {
        const body = await readJson(req);
        const pct = Math.max(1, Math.min(100, Math.round(Number(body.percent))));
        if (!Number.isFinite(pct)) {
          sendJson(res, 400, { error: "percent must be 1-100" });
          return;
        }

        // The Icom takes one CI-V command. This used to be a SmartSDR-only endpoint, so
        // the power slider on the digital page simply did nothing on the other radio —
        // and power is the control that most wants to work, because FT8 is full duty
        // for 12.6 of every 15 seconds.
        if (status.source === "icom") {
          const src = icomSource;
          if (!src) {
            sendJson(res, 503, { error: "The Icom is not connected" });
            return;
          }
          try {
            await src.setRfPowerPercent(pct);
            status.rfPower = pct;
            broadcast({ kind: "status", status });
            sendJson(res, 200, { ok: true, percent: pct });
          } catch (err) {
            sendJson(res, 502, {
              error: err instanceof Error ? err.message : "The radio would not set power",
            });
          }
          return;
        }

        const powerClient = flexGuiClient ?? flexRig;
        if (!powerClient) {
          sendJson(res, 503, { error: "No radio connection" });
          return;
        }
        const reply = await powerClient.command(`transmit set rfpower=${pct}`);
        status.rfPower = pct;
        broadcast({ kind: "status", status });
        sendJson(res, reply.status === 0 ? 200 : 502, {
          ok: reply.status === 0,
          percent: pct,
        });
        return;
      }

      // POST /ft0 — engage or release FT-0 mode.
      //
      // Engaging is a genuine panic stop, in the order that matters: unkey first,
      // because a transmitting radio is the only urgent part; then stop the
      // automatic modes so nothing re-keys; then persist the master transmit switch
      // off so a restart cannot resume; then drop the radio connection.
      //
      // Releasing does NOT turn transmit back on. Coming out of a full stop should
      // be a deliberate act, and silently re-arming a transmitter because someone
      // pressed the same button twice is exactly the surprise this mode exists to
      // prevent.
      /**
       * POST /restart — exit, and let PM2 bring the bridge back.
       *
       * ASKED FOR BY THE OPERATOR, after an evening in which restarting the bridge was the
       * remedy for half a dozen different things and every one of them needed a shell.
       * The radio, the decoders and the transmit path all live here, so "turn it off and
       * on again" is a real diagnostic step and it should not require SSH.
       *
       * Exiting rather than re-initialising in place, because a clean process is the whole
       * point: a bridge that rebuilt its own sources would carry over exactly the state
       * somebody is restarting to be rid of. PM2 restarts on exit — the watchdog has used
       * that path since August and it is well proven.
       *
       * UNKEYS FIRST. Exiting mid-transmission leaves the finals keyed until the radio's
       * own timeout notices, which is the one way this button could do harm.
       */
      if (url.pathname === "/restart") {
        console.log("[bridge] restart requested from the web UI — unkeying and exiting");
        await stopFlexTune("restart");
        try {
          await activeTx?.unkey();
        } catch {
          /* the exit hooks are the backstop */
        }
        sendJson(res, 200, {
          ok: true,
          detail:
            "Restarting the radio service. It takes about 20 seconds to reconnect to the radio.",
        });
        // After the response is on the wire. 250 ms matches the watchdog's own exit path.
        setTimeout(() => process.exit(0), 250);
        return;
      }

      if (url.pathname === "/stream") {
        const body = await readJson(req);
        const enable = body.enable !== false;
        if (enable) {
          const result = await startStream();
          sendJson(res, result.ok ? 200 : 400, result);
        } else {
          await stopStream();
          sendJson(res, 200, { ok: true, detail: "Stopped streaming." });
        }
        return;
      }

      /**
       * PAUSE, WHICH IS NOT STOP.
       *
       * "can we pause the stream for a second and not disconnect it so the daily stream
       * doesnt die?" — and the worry is justified. `/stream {enable:false}` drops the RTMP
       * session, YouTube ends the broadcast, and a completed broadcast cannot be reused, so
       * the next start is a NEW broadcast at a new URL with the viewers gone. That is
       * measured, not feared: 0ssC_QvaTk8 went `complete` when the bridge restarted today
       * and HQdV-N_UFIQ is the replacement.
       *
       * This holds the connection and keeps both pipes fed. The picture freezes and dims;
       * the broadcast stays live.
       */
      if (url.pathname === "/stream-pause") {
        const body = await readJson(req);
        if (!liveStream || !liveStream.status.running) {
          sendJson(res, 400, {
            ok: false,
            detail: "The stream is not running, so there is nothing to pause.",
          });
          return;
        }
        const pause = body.pause !== false;
        if (pause) {
          const reason = typeof body.reason === "string" && body.reason.trim()
            ? body.reason.trim().slice(0, 80)
            : "standing by";
          liveStream.pause(reason);
          // SAY SO ON THE FRAME. A frozen picture with no explanation reads as a broken
          // stream, which is worse than an obviously halted one — the viewer cannot tell
          // whether to wait or leave.
          liveStream.setTickerOverlay(`STANDING BY — ${reason}\n`);
          sendJson(res, 200, {
            ok: true,
            paused: reason,
            detail: "Picture frozen. The connection is held, so the broadcast stays live.",
          });
        } else {
          liveStream.resume();
          liveStream.setTickerOverlay("");
          sendJson(res, 200, { ok: true, paused: null, detail: "Live picture resumed." });
        }
        return;
      }

      if (url.pathname === "/ft0") {
        const body = await readJson(req);
        const engage = body.engage !== false;
        const user = await prisma.user.findFirst({ select: { id: true } });

        if (engage) {
          const wasAuto = activeAuto()?.state.mode ?? "off";
          // WHAT FT-0 IS ABOUT TO SWITCH OFF, so releasing it can switch it back on.
          //
          // Reported by the operator: "when you ft0 it disables transmit ... and doesnt
          // turn transmit back on when u click resume". Correct, and it was deliberate -
          // the release path logged "transmit still disabled" on purpose. That is the
          // wrong instinct for a toggle. FT-0 is the stop-everything button; releasing it
          // is the operator saying "put it back", and leaving the station silently
          // unarmed means the next Auto Hunt does nothing with no visible reason why.
          //
          // Persisted rather than held in a variable because the bridge can restart while
          // FT-0 is engaged - a deploy, a watchdog, a crash - and a memory-only note would
          // strand the station disarmed with nothing left to say what it had been.
          const wasArmed = await transmitArmed();
          ft0RestoreTx = wasArmed;
          ft0RestoreAuto = wasAuto;
          try {
            await activeTx?.unkey();
          } catch {
            /* the watchdog and the exit hooks are the backstop */
          }
          activeAuto()?.setMode("off");
          // Nothing may resume it after this — clear the held resume mode too, and the stored one.
          autoResumeMode = null;
          disarmRestoreAuto = "off";
          void persistAutoMode("off");
          await stopFlexTune("FT-0");
          if (user) {
            await writeSettings(
              [{ key: transmitGateKey(activeRadio), value: "false" }],
              user.id,
            );
            invalidateSettingsCache();
          }
          await (flexTeardown ?? stopFlex)?.().catch(() => {});
          flexTeardown = null;
          status.ft0 = true;
          status.connected = false;
          status.commandChannel = false;
          status.transmitting = false;
          status.txEnabled = false;
          broadcast({ kind: "status", status });
          console.log(
            `[ft0] engaged — auto "${wasAuto}" stopped, transmit disabled, radio released. ` +
              `0 baud, 0 Hz, 100% success rate.`,
          );
          sendJson(res, 200, {
            ok: true,
            ft0: true,
            wasAuto,
            detail:
              "FT-0 engaged. Nothing is connected and nothing is transmitting. " +
              (wasArmed
                ? "Releasing it will put transmit back the way it was."
                : "Transmit was already off and will stay off."),
          });
          return;
        }

        status.ft0 = false;
        broadcast({ kind: "status", status });
        try {
          // PUT BACK WHAT FT-0 TOOK, and only that. A station that was disarmed before
          // FT-0 stays disarmed: restoring a gate the operator never had open would be
          // FT-0 arming a transmitter, which it must never do.
          const restoreTx = ft0RestoreTx;
          const restoreAuto = ft0RestoreAuto;
          // Cleared before use, so a second release cannot re-arm from a stale note.
          ft0RestoreTx = false;
          ft0RestoreAuto = "off";
          if (user && restoreTx) {
            await writeSettings(
              [{ key: transmitGateKey(activeRadio), value: "true" }],
              user.id,
            );
            invalidateSettingsCache();
          }

          flexTeardown = await startActiveSource();

          // Auto last, and only after the source is up: setting a mode against a radio
          // that has not attached yet is how a mode gets set and immediately dropped.
          let autoBack = false;
          if (restoreTx && restoreAuto !== "off" && activeAuto()) {
            activeAuto()!.setMode(restoreAuto);
            void persistAutoMode(restoreAuto);
            autoBack = true;
          }

          console.log(
            `[ft0] released — radio reconnected, transmit ${restoreTx ? "restored" : "left off (it was off before)"}` +
              `${autoBack ? `, auto "${restoreAuto}" resumed` : ""}`,
          );
          sendJson(res, 200, {
            ok: true,
            ft0: false,
            transmitRestored: restoreTx,
            autoRestored: autoBack ? restoreAuto : null,
            detail: restoreTx
              ? `FT-0 released. The radio is back and transmit is on again${autoBack ? `, with auto "${restoreAuto}" resumed` : ""}.`
              : "FT-0 released and the radio is back. Transmit was off before FT-0 (or the bridge restarted since), so it has been left off — turn it on when you mean to.",
          });
        } catch (err) {
          sendJson(res, 502, {
            ok: false,
            ft0: false,
            error: err instanceof Error ? err.message : "Could not reconnect to the radio",
          });
        }
        return;
      }

      // POST /transmit-gate {armed, actorId?} — arm or disarm THIS radio from the header.
      //
      // The same per-radio setting as Settings → "Allow transmit", but written here so it
      // takes effect at once: a write from the web tier reached this process only when its
      // 30 s settings cache expired, then the 10 s gate poll. Disarming is a stop in the
      // FT-0 sense without dropping the radio: the contact in flight is halted, auto is
      // paused, and unkey() cancels a transmission still waiting for its window. Arming
      // from here resumes the auto mode that a header disarm paused, and nothing else.
      if (url.pathname === "/transmit-gate") {
        const body = await readJson(req);
        if (typeof body.armed !== "boolean") {
          sendJson(res, 400, { error: "armed must be true or false" });
          return;
        }
        const armed = body.armed;
        if (armed && status.ft0) {
          sendJson(res, 409, { error: "FT-0 is engaged. Resume the radio first, then arm transmit." });
          return;
        }
        const actorId = typeof body.actorId === "string" && body.actorId ? body.actorId : null;
        const user = actorId
          ? { id: actorId }
          : await prisma.user.findFirst({ select: { id: true } });
        if (!user) {
          sendJson(res, 500, { error: "No user exists to record the change against" });
          return;
        }

        let pausedAuto: AutoMode = "off";
        if (!armed) {
          pausedAuto = activeAuto()?.state.mode ?? "off";
          activeAuto()?.setMode("off");
          autoResumeMode = null;
          // Saved: the in-memory note is what resumes it from the header, not a restart.
          if (pausedAuto !== "off") void persistAutoMode("off");
          void stopFlexTune("transmit disarmed");
          const qso = activeQso();
          try {
            if (qso?.state.active) await qso.halt();
            else await activeTx?.unkey();
          } catch {
            /* the gate below still closes; the watchdog and exit hooks are the backstop */
          }
        }

        const key = transmitGateKey(activeRadio);
        await writeSettings([{ key, value: armed ? "true" : "false" }], user.id);
        invalidateSettingsCache();

        const on = await transmitArmed();
        const why = on ? null : transmitRefusal();
        status.allowTransmit = on;
        status.transmitOffReason = why;

        let resumedAuto: AutoMode | null = null;
        if (armed) {
          // Consumed only when the gate really came up armed: an arm held by voice mode keeps it.
          const restore = on ? disarmRestoreAuto : "off";
          if (on) disarmRestoreAuto = "off";
          if (restore !== "off" && activeAuto()) {
            activeAuto()!.setMode(restore);
            void persistAutoMode(restore);
            resumedAuto = restore;
          }
        } else if (pausedAuto !== "off") {
          disarmRestoreAuto = pausedAuto;
        }

        broadcast({ kind: "status", status });
        console.log(
          `[radio] transmit ${armed ? "ARMED" : "DISARMED"} from the header (${key})` +
            (armed && !on ? ` — still held: ${why}` : "") +
            (pausedAuto !== "off" ? `, auto "${pausedAuto}" paused` : "") +
            (resumedAuto ? `, auto "${resumedAuto}" resumed` : ""),
        );
        sendJson(res, 200, {
          ok: true,
          armed: on,
          radio: activeRadio,
          offReason: why,
          pausedAuto: pausedAuto === "off" ? null : pausedAuto,
          resumedAuto,
        });
        return;
      }

      // POST /time/sync — measure the clock now.
      //
      // Worth a button because the alternative on a quiet band is no answer at all: the
      // decode-median estimate needs eight decodes before it will say anything, and a
      // station that cannot hear anybody is exactly the station wondering whether its
      // clock is why.
      if (url.pathname === "/time/sync") {
        const r = await syncClock();
        sendJson(res, r.ok ? 200 : 502, { ok: r.ok, detail: r.detail, clock: clockState() });
        return;
      }

      // POST /tune — move to a band's calling frequency, on whichever radio is live.
      //
      // The band buttons used to post to /api/flex/tune, which opens its own connection
      // to a FlexRadio from the web tier and knows nothing about which radio the bridge
      // is driving. On the Icom that meant going looking for a Flex slice and failing
      // with "the radio has no active slice to tune" — about a radio that was not even
      // selected. Rig control belongs to the process that owns the radio.
      // POST /cw — the CW sending speed. The pitch is the radio's own and is not set here.
      if (url.pathname === "/cw") {
        const body = await readJson(req);
        const wpm = Number(body.wpm);
        if (!Number.isFinite(wpm) || wpm < 5 || wpm > 60) {
          sendJson(res, 400, { error: "wpm must be between 5 and 60" });
          return;
        }
        cwTuning.wpm = Math.round(wpm);
        cwApply?.();
        broadcast({ kind: "status", status });
        sendJson(res, 200, { ok: true, cw: status.cw });
        return;
      }

      // POST /text-send — send a line in the stream mode the decoder is on: RTTY as audio
      // at the current tone pair, CW through the radio's keyer at the speed set.
      //
      // Answers 202 as soon as the transmission has started rather than when it ends: a
      // line of text is five to forty seconds on the air and the web tier's proxy waits
      // five. The outcome goes to the log and to every page as a `[TX]` line in the
      // stream, or a `[TX refused: ...]` one, which is where the operator is looking.
      // POST /js8-send — a line of JS8: a heartbeat, a CQ, a directed message or text, as
      // the frames the message layer builds, one per window at the offset given. Answers
      // 202 once the first frame is scheduled; the frames go out on their own windows.
      if (url.pathname === "/js8-send") {
        const body = await readJson(req);
        const text = String(body.text ?? "").trim();
        if (!text) {
          sendJson(res, 400, { error: "text is required" });
          return;
        }
        if (status.subMode !== "JS8") {
          sendJson(res, 409, {
            error: `Tune to JS8 first: the decoder is on ${status.subMode ?? "nothing"}, and a message goes out where it is listening`,
          });
          return;
        }
        if (!(await transmitArmed())) {
          sendJson(res, 403, {
            error: `Transmit is off. Turn on "Allow transmit" in Settings → ${gateSettingsTab()} before sending.`,
          });
          return;
        }
        if (!activeTx) {
          sendJson(res, 503, { error: "The transmitter is not available on this radio" });
          return;
        }
        if (!status.deCall) {
          sendJson(res, 409, { error: "Set your callsign in Settings first: every JS8 frame names its sender" });
          return;
        }
        const offset = body.offsetHz === undefined ? js8OffsetHz : Number(body.offsetHz);
        if (!Number.isFinite(offset) || offset < 200 || offset > 2800) {
          sendJson(res, 400, { error: "offsetHz must be between 200 and 2800" });
          return;
        }
        let frames: Js8OutFrame[];
        try {
          frames = js8BuildFrames(status.deCall, status.deGrid ?? "", text);
        } catch (err) {
          sendJson(res, 400, { error: err instanceof Error ? err.message : "That line cannot be sent as JS8" });
          return;
        }
        if (frames.length === 0) {
          sendJson(res, 400, { error: "That line has nothing JS8 can carry" });
          return;
        }
        js8OffsetHz = Math.round(offset);
        const r = js8Sender.start(text, frames);
        if (!r.ok) {
          sendJson(res, 409, { error: r.reason });
          return;
        }
        const at = `${new Date(r.firstWindow).toISOString().slice(11, 19)}Z`;
        appendJs8Text(`[TX] ${text} - ${r.frames} frame${r.frames === 1 ? "" : "s"} at ${js8OffsetHz} Hz from ${at}\n`);
        console.log(`[js8] sending "${text}": ${r.frames} frame(s) from ${at} at ${js8OffsetHz} Hz`);
        sendJson(res, 202, { ok: true, frames: r.frames, firstWindow: r.firstWindow, durationMs: r.durationMs, offsetHz: js8OffsetHz });
        return;
      }

      // POST /js8-cancel — stop after the frame on the air, if one is.
      // POST /sstv-send — a picture, already at the mode's size with the callsign on it.
      // Answers 202 once the radio is keyed; `sstv-tx` messages follow it to the end.
      if (url.pathname === "/sstv-send") {
        const body = await readJson(req);
        const mode = sstvModeByName(String(body.mode ?? ""));
        if (!mode || !SSTV_SEND_MODES.includes(mode.name)) {
          sendJson(res, 400, { error: `mode must be one of ${SSTV_SEND_MODES.join(", ")}` });
          return;
        }
        const width = Number(body.width);
        const height = Number(body.height);
        const rgb = Buffer.from(String(body.rgb ?? ""), "base64");
        if (width !== mode.width || height !== mode.height || rgb.length !== width * height * 3) {
          sendJson(res, 400, { error: `${mode.name} is ${mode.width}x${mode.height}; the picture sent is not` });
          return;
        }
        if (status.subMode !== "SSTV" || !status.dialFrequency) {
          sendJson(res, 409, { error: "Tune to SSTV first: a picture goes out where the station is listening" });
          return;
        }
        if (sstvSending || status.transmitting) {
          sendJson(res, 409, { error: "Already transmitting; wait for it to finish or press Stop" });
          return;
        }
        if (sstvLive) {
          sendJson(res, 409, { error: `A ${sstvLive.mode} picture is coming in on this frequency; wait for it to finish` });
          return;
        }
        const sideband: "USB" | "LSB" = /LSB|DIGL/i.test(status.mode ?? "") ? "LSB" : "USB";
        const licence = sstvTransmitRefusal(parseLicenceClass(await getSetting("station.licenceClass")), status.dialFrequency, sideband);
        if (licence) {
          sendJson(res, 403, { error: licence });
          return;
        }
        if (!(await transmitArmed())) {
          sendJson(res, 403, { error: `Transmit is off. Turn on "Allow transmit" in Settings → ${gateSettingsTab()} before sending.` });
          return;
        }
        const pa = (lastTelemetry as { paTempC?: number | null } | null)?.paTempC ?? null;
        if (pa !== null && pa > SSTV_PA_MAX_C) {
          sendJson(res, 409, { error: `The PA is at ${pa} °C; a picture is minutes of carrier, so it waits for under ${SSTV_PA_MAX_C} °C` });
          return;
        }
        const tx = activeTx;
        if (!tx?.transmitAudio) {
          sendJson(res, 503, { error: "Sending pictures is not available on this radio" });
          return;
        }
        const img = { width, height, rgb: new Uint8ClampedArray(rgb) };
        const want = Math.max(5, Math.min(100, Math.round(await getNumberSetting("sstv.powerPct", 50))));
        const before = status.rfPower;
        const lowered = before !== null && before > want ? await setRfPowerPct(want) : false;
        const durationMs = Math.round((sstvWaveform(mode, img, { sampleRate: 8000, leadMs: 0 }).length / 8000) * 1000);
        sstvSending = { mode: mode.name, startedAt: Date.now(), durationMs };
        broadcast({ kind: "sstv-tx", sending: true, ...sstvSending, powerPct: lowered ? want : before });
        console.log(`[sstv] sending ${mode.name} (${(durationMs / 1000).toFixed(0)} s) at ${lowered ? want : (before ?? "?")}% power`);
        void tx
          .transmitAudio((rate) => sstvWaveform(mode, img, { sampleRate: rate, leadMs: 300 }), `SSTV ${mode.name}`, "SSTV", SSTV_MAX_TX_MS)
          .then(
            (r) => {
              if (r.sent) console.log(`[sstv] sent ${mode.name}`);
              else console.warn(`[sstv] not sent: ${r.reason ?? "no reason given"}`);
              broadcast({ kind: "sstv-tx", sending: false, mode: mode.name, sent: r.sent, reason: r.reason ?? null });
            },
            (err) => {
              console.error(`[sstv] send failed: ${err instanceof Error ? err.message : String(err)}`);
              broadcast({ kind: "sstv-tx", sending: false, mode: mode.name, sent: false, reason: "send failed" });
            },
          )
          .finally(() => {
            sstvSending = null;
            if (lowered && before !== null) void setRfPowerPct(before);
          });
        sendJson(res, 202, { ok: true, mode: mode.name, durationMs, powerPct: lowered ? want : before });
        return;
      }

      // POST /sstv-stop — stop a picture going out, now.
      if (url.pathname === "/sstv-stop") {
        const was = sstvSending;
        if (was) await activeTx?.unkey();
        sendJson(res, 200, { ok: true, stopped: was !== null });
        return;
      }

      // POST /js8-speed — Normal, Fast, Turbo or Slow. The window length changes, so the
      // cut is re-armed and the watchdog retimed; a message going out is stopped first,
      // since its frames were built for the old speed.
      if (url.pathname === "/js8-speed") {
        const body = await readJson(req);
        const speed = String(body.speedName ?? body.speed ?? "").toLowerCase();
        const sub = JS8_SPEEDS[speed];
        if (!sub) {
          sendJson(res, 400, { error: "speed must be normal, fast, turbo or slow" });
          return;
        }
        applyJs8Speed(speed as "normal" | "fast" | "turbo" | "slow");
        sendJson(res, 200, { ok: true, speed: status.js8Speed, periodMs: PERIOD_MS.JS8 });
        return;
      }

      if (url.pathname === "/js8-cancel") {
        sendJson(res, 200, { ok: true, cancelled: js8Sender.cancel() });
        return;
      }

      if (url.pathname === "/text-send" || url.pathname === "/rtty-send") {
        const body = await readJson(req);
        const text = String(body.text ?? "").replace(/\s+$/, "");
        if (!text.trim()) {
          sendJson(res, 400, { error: "text is required" });
          return;
        }
        const streamMode = isStreamMode(status.subMode) ? status.subMode : null;
        if (!streamMode || (streamMode === "RTTY" && !status.rtty)) {
          sendJson(res, 409, {
            error: `Tune to RTTY or CW first: the decoder is on ${status.subMode ?? "nothing"}, and text goes out where it is listening`,
          });
          return;
        }
        if (!(await transmitArmed())) {
          sendJson(res, 403, {
            error: `Transmit is off. Turn on "Allow transmit" in Settings → ${gateSettingsTab()} before sending.`,
          });
          return;
        }
        const tx = activeTx;
        if (!tx?.transmitText) {
          sendJson(res, 503, { error: "Text transmit is not available on this radio" });
          return;
        }
        if (status.transmitting) {
          sendJson(res, 409, { error: "The radio is transmitting; wait for it to finish" });
          return;
        }
        const rtty = status.rtty;
        if (modem(streamMode)?.receiveOnly) {
          sendJson(res, 409, { error: `${modem(streamMode)?.label ?? streamMode} is listen-only: nothing is transmitted in it` });
          return;
        }
        if (streamMode === "SSTV") {
          sendJson(res, 409, { error: "SSTV sends pictures, not text: use Send a picture" });
          return;
        }
        const req1 = isModemId(streamMode)
          ? { mode: streamMode, text, centreHz: modemTuningFor(streamMode).centreHz, shiftHz: 0, sideband: "USB" as const, sub: modemTuningFor(streamMode).sub, mycall: status.deCall ?? undefined }
          : streamMode === "JTTY"
            ? { mode: "JTTY" as const, text, centreHz: jttyTuning.txHz, shiftHz: 0, sideband: "USB" as const }
            : streamMode === "HELL"
            ? { mode: "HELL" as const, text, centreHz: hellTuning.centreHz, shiftHz: 0, sideband: "USB" as const, hellVariant: hellTuning.variant }
            : streamMode === "OLIVIA"
            ? {
                mode: "OLIVIA" as const,
                text,
                centreHz: oliviaTuning.centreHz,
                shiftHz: 0,
                sideband: "USB" as const,
                tones: oliviaTuning.tones,
                bandwidth: oliviaTuning.bandwidth,
                code: oliviaTuning.code,
              }
            : streamMode === "PSK31"
            ? { mode: "PSK31" as const, text, centreHz: pskTuning.centreHz, shiftHz: 0, sideband: "USB" as const, speed: pskTuning.speed, qpsk: pskTuning.qpsk, pskr: pskTuning.pskr }
            : streamMode === "CW" || !rtty
            ? { mode: "CW" as const, text, centreHz: 0, shiftHz: 0, sideband: "USB" as const, wpm: cwTuning.wpm }
            : {
                mode: "RTTY" as const,
                text,
                centreHz: rtty.centreHz,
                shiftHz: rtty.shiftHz,
                // Reverse sends the way it listens: the opposite sideband's tone order.
                sideband: rtty.reverse ? (rtty.sideband === "USB" ? ("LSB" as const) : ("USB" as const)) : rtty.sideband,
                figures: rttyCode.figures,
                usos: rttyCode.usos,
                baud: rtty.baud,
              };
        // fldigi's RSID first, where it is on and the mode has one: CW and JTTY never.
        const req2 = { ...req1, rsid: rsidTuning.transmit };
        const rsidCode = textRsidCode(req2);
        const rsidMs = rsidCode !== null ? rsidAnnouncementMs(rsidCode) : 0;
        if (rsidCode !== null) rsidSent = { code: rsidCode, at: Date.now() };
        // Hell names its mode in the log: a Feld Hell receiver paints FM Hell as columns of
        // ripple, and on 2026-11-06 a garbled line could not be traced to one or the other.
        const tag = streamMode === "HELL" ? `hell ${hellTuning.variant}` : streamMode.toLowerCase();
        if (streamMode === "HELL") startHellEcho(text, hellTuning.variant, rsidMs);
        void tx.transmitText(req2).then(
          (r) => {
            // Stopped short (refused, halted): the page stops where the radio did.
            if (!r.sent) stopHellEcho();
            const line = r.sent ? `\n[TX] ${text}\n` : `\n[TX refused: ${r.reason ?? "unknown"}]\n`;
            streamText = (streamText + line).slice(-STREAM_TEXT_MAX);
            broadcast({ kind: "text", mode: streamMode, text: line, at: Date.now(), tx: true });
            if (r.sent) console.log(`[${tag}] sent ${text.length} chars${r.packetsSent ? ` (${r.packetsSent} packets)` : ""}`);
            else console.warn(`[${tag}] not sent: ${r.reason}`);
          },
          (err) => {
            stopHellEcho();
            console.error(`[${tag}] send failed: ${err instanceof Error ? err.message : String(err)}`);
          },
        );
        const modemSpec = modem(streamMode);
        const durationMs = modemSpec
          ? modemSpec.durationMs(text, modemSub(modemSpec, modemTuningFor(modemSpec.id).sub).id)
          : streamMode === "CW"
            ? cwDurationMs(text, cwTuning.wpm)
            : streamMode === "PSK31"
              ? psk31DurationMs(text, { speed: pskTuning.speed, qpsk: pskTuning.qpsk, ...(pskTuning.pskr ? { pskr: true, pskrDepth: appPskrDepth(pskTuning.speed) } : {}) })
              : streamMode === "OLIVIA"
                ? oliviaDurationMs(text, { tones: oliviaTuning.tones, bandwidth: oliviaTuning.bandwidth, code: oliviaTuning.code })
                : streamMode === "HELL"
                  ? hellDurationMs(text, hellTuning.variant)
                  : streamMode === "JTTY"
                    ? jttyDurationMs(text)
                    : rttyDurationMs(text, { baud: rttyTuning.baud });
        sendJson(res, 202, { ok: true, mode: streamMode, chars: text.length, durationMs: Math.round(durationMs + rsidMs), rsid: rsidCode !== null });
        return;
      }

      // POST /olivia — move the Olivia centre (Hz audio), change the size, or switch between
      // Olivia and Contestia. Takes effect at once; the starting values live in Settings (olivia.*).
      if (url.pathname === "/olivia") {
        const body = await readJson(req);
        const centre = body.centreHz === undefined ? oliviaTuning.centreHz : Number(body.centreHz);
        const tones = body.tones === undefined ? oliviaTuning.tones : Number(body.tones);
        const bandwidth = body.bandwidth === undefined ? oliviaTuning.bandwidth : Number(body.bandwidth);
        const code = body.code === undefined ? oliviaTuning.code : String(body.code).toLowerCase();
        if (code !== "olivia" && code !== "contestia") {
          sendJson(res, 400, { error: "code must be olivia or contestia" });
          return;
        }
        if (!Number.isFinite(centre) || centre < 300 || centre > 2800) {
          sendJson(res, 400, { error: "centreHz must be between 300 and 2800" });
          return;
        }
        const size = OLIVIA_MODES.find((m) => m.tones === tones && m.bandwidth === bandwidth);
        if (!size) {
          sendJson(res, 400, { error: `size must be one of ${OLIVIA_MODES.map((m) => `${m.bandwidth}/${m.tones}`).join(", ")}` });
          return;
        }
        oliviaTuning.centreHz = Math.round(centre);
        oliviaTuning.tones = size.tones;
        oliviaTuning.bandwidth = size.bandwidth;
        oliviaTuning.code = code;
        oliviaApply?.();
        broadcast({ kind: "status", status });
        sendJson(res, 200, { ok: true, olivia: status.olivia });
        return;
      }

      // POST /jtty — move where JTTY transmits (the lowest tone, Hz audio). The receiver
      // decodes the whole passband whatever this is. Starting value: Settings (jtty.txHz).
      if (url.pathname === "/jtty") {
        const body = await readJson(req);
        const tx = body.txHz === undefined ? jttyTuning.txHz : Number(body.txHz);
        if (!Number.isFinite(tx) || tx < 200 || tx > 2800) {
          sendJson(res, 400, { error: "txHz must be between 200 and 2800" });
          return;
        }
        jttyTuning.txHz = Math.round(tx);
        jttyApply();
        broadcast({ kind: "status", status });
        sendJson(res, 200, { ok: true, jtty: status.jtty });
        return;
      }

      // POST /modem — a registered modem's centre (Hz audio) and size: { mode: "MFSK",
      // centreHz?, sub? }. For the session; a modem starts at its table defaults.
      if (url.pathname === "/modem") {
        const body = await readJson(req);
        const id = String(body.mode ?? "").toUpperCase();
        const spec = modem(id);
        if (!spec) {
          sendJson(res, 400, { error: `mode must be one of ${registeredModems().map((m) => m.id).join(", ") || "(none registered)"}` });
          return;
        }
        const t = modemTuningFor(spec.id);
        const centre = body.centreHz === undefined ? t.centreHz : Number(body.centreHz);
        if (!Number.isFinite(centre) || centre < 300 || centre > 2800) {
          sendJson(res, 400, { error: "centreHz must be between 300 and 2800" });
          return;
        }
        if (body.sub !== undefined && !spec.subs.some((x) => x.id === String(body.sub))) {
          sendJson(res, 400, { error: `sub must be one of ${spec.subs.map((x) => x.id).join(", ")}` });
          return;
        }
        modemTuning.set(spec.id, { centreHz: Math.round(centre), sub: body.sub === undefined ? t.sub : String(body.sub) });
        if (status.subMode === spec.id) modemApply?.(spec.id);
        broadcast({ kind: "status", status });
        sendJson(res, 200, { ok: true, modem: status.modem });
        return;
      }

      // POST /rsid — what to do when an RSID is heard (switch, notify, off), whether to send
      // one before each line, or { apply: true } to switch to the last one heard. For the
      // session; the starting values live in Settings (rsid.*).
      if (url.pathname === "/rsid") {
        const body = await readJson(req);
        if (body.receive !== undefined) {
          const r = String(body.receive).toLowerCase();
          if (r !== "switch" && r !== "notify" && r !== "off") {
            sendJson(res, 400, { error: "receive must be switch, notify or off" });
            return;
          }
          rsidTuning.receive = r;
        }
        if (body.transmit !== undefined) rsidTuning.transmit = body.transmit === true;
        if (body.apply === true) {
          if (!rsidLast?.mode) {
            sendJson(res, 409, { error: rsidLast ? `${rsidLast.name} is not a mode DigiShack has yet` : "No RSID has been heard" });
            return;
          }
          rsidLast.switched = await applyRsid(rsidLast);
          if (!rsidLast.switched) {
            publishRsid();
            sendJson(res, 502, { error: `Could not switch to ${rsidLast.name}` });
            return;
          }
        }
        publishRsid();
        broadcast({ kind: "status", status });
        sendJson(res, 200, { ok: true, rsid: status.rsid });
        return;
      }

      // POST /hell — move the Hell carrier (Hz audio), or change the Hell mode. Takes effect
      // at once; the starting values live in Settings (hell.centreHz, hell.variant).
      if (url.pathname === "/hell") {
        const body = await readJson(req);
        const centre = body.centreHz === undefined ? hellTuning.centreHz : Number(body.centreHz);
        if (!Number.isFinite(centre) || centre < 300 || centre > 2800) {
          sendJson(res, 400, { error: "centreHz must be between 300 and 2800" });
          return;
        }
        if (body.variant !== undefined && !isHellVariant(body.variant)) {
          sendJson(res, 400, { error: `variant must be one of ${HELL_VARIANTS.map((v) => v.id).join(", ")}` });
          return;
        }
        if (isHellVariant(body.variant)) hellTuning.variant = body.variant;
        hellTuning.centreHz = Math.round(centre);
        hellApply?.();
        broadcast({ kind: "status", status });
        sendJson(res, 200, { ok: true, hell: status.hell });
        return;
      }

      // POST /psk — move the PSK31 carrier (Hz audio) or change the speed. Takes effect at
      // once; the starting values live in Settings (psk31.*).
      if (url.pathname === "/psk") {
        const body = await readJson(req);
        const centre = body.centreHz === undefined ? pskTuning.centreHz : Number(body.centreHz);
        const speedRaw = body.speed === undefined ? pskTuning.speed : Number(body.speed);
        if (!Number.isFinite(centre) || centre < 300 || centre > 2800) {
          sendJson(res, 400, { error: "centreHz must be between 300 and 2800" });
          return;
        }
        if (!isPskSpeed(speedRaw)) {
          sendJson(res, 400, { error: "speed must be 31, 63, 125, 250 or 500" });
          return;
        }
        // Choosing one of QPSK and PSK-R clears the other.
        const pskr = body.pskr === undefined ? (body.qpsk === true ? false : pskTuning.pskr) : body.pskr === true;
        const qpsk = body.qpsk === undefined ? (pskr ? false : pskTuning.qpsk) : body.qpsk === true;
        if (qpsk && speedRaw > 125) {
          sendJson(res, 400, { error: "QPSK is 31, 63 or 125" });
          return;
        }
        if (pskr && speedRaw === 31) {
          sendJson(res, 400, { error: "PSK-R is PSK63F, PSK125R, PSK250R or PSK500R" });
          return;
        }
        if (qpsk && pskr) {
          sendJson(res, 400, { error: "QPSK or PSK-R, not both" });
          return;
        }
        pskTuning.qpsk = qpsk;
        pskTuning.pskr = pskr;
        pskTuning.centreHz = Math.round(centre);
        pskTuning.speed = speedRaw;
        pskApply?.();
        broadcast({ kind: "status", status });
        sendJson(res, 200, { ok: true, psk: status.psk });
        return;
      }

      // POST /rtty — move the RTTY tone pair: centre and shift, Hz audio. The sideband is
      // the slice's. Takes effect at once; the starting values live in Settings (rtty.*).
      if (url.pathname === "/rtty") {
        const body = await readJson(req);
        const centre = body.centreHz === undefined ? rttyTuning.centreHz : Number(body.centreHz);
        const shift = body.shiftHz === undefined ? rttyTuning.shiftHz : Number(body.shiftHz);
        if (!Number.isFinite(centre) || centre < 300 || centre > 5000) {
          sendJson(res, 400, { error: "centreHz must be between 300 and 5000" });
          return;
        }
        if (!Number.isFinite(shift) || shift < 23 || shift > 1000) {
          sendJson(res, 400, { error: "shiftHz must be between 23 and 1000" });
          return;
        }
        const baud = body.baud === undefined ? rttyTuning.baud : Number(body.baud);
        if (![45.45, 50, 75, 100].includes(baud)) {
          sendJson(res, 400, { error: "baud must be 45.45, 50, 75 or 100" });
          return;
        }
        rttyTuning.centreHz = Math.round(centre);
        rttyTuning.shiftHz = Math.round(shift);
        rttyTuning.baud = baud;
        if (typeof body.reverse === "boolean") rttyTuning.reverse = body.reverse;
        rttyApply?.();
        broadcast({ kind: "status", status });
        sendJson(res, 200, { ok: true, rtty: status.rtty });
        return;
      }

      if (url.pathname === "/tune") {
        const body = await readJson(req);
        const band = String(body.band ?? "").toUpperCase();
        const mode = String(body.mode ?? "FT8").toUpperCase() as DigitalMode;
        const tunable = ["FT8", "FT4", "FT2", "WSPR", "RTTY", "CW", "JS8", "PSK31", "OLIVIA", "SSTV", "HELL", "JTTY", ...registeredModems().map((m) => m.id)];
        if (!tunable.includes(mode)) {
          sendJson(res, 400, { error: `mode must be one of ${tunable.join(", ")}` });
          return;
        }
        // A modem has no calling frequencies: it is decoded where the dial already is.
        if (body.here === true) {
          if (!isModemId(mode)) {
            sendJson(res, 400, { error: `${mode} has calling frequencies: give a band` });
            return;
          }
          if (status.dialFrequency === null) {
            sendJson(res, 409, { error: "The radio has not reported a frequency yet" });
            return;
          }
          const r = await tuneTo(status.dialFrequency, mode);
          if (r.ok) sendJson(res, 200, { ok: true, mode, freqHz: r.hz });
          else sendJson(res, r.code, { ok: false, mode, freqHz: r.hz, error: r.error });
          return;
        }
        const r = await tuneToCalling(band, mode);
        if (r.ok) sendJson(res, 200, { ok: true, band, mode, freqHz: r.hz });
        else sendJson(res, r.code, { ok: false, band, mode, freqHz: r.hz, error: r.error });
        return;
      }

      // POST /station — operate as another station. See switchStation.
      if (url.pathname === "/station") {
        const body = await readJson(req);
        const r = await switchStation(String(body.stationId ?? ""), body.actorId ? String(body.actorId) : null);
        broadcast({ kind: "status", status });
        sendJson(res, r.ok ? 200 : 409, {
          ok: r.ok,
          error: r.error,
          detail: r.ok ? `Operating as ${r.callsign}. Any automatic mode was stopped - turn it back on deliberately.` : undefined,
        });
        return;
      }

      // POST /source — change radios without restarting the process.
      if (url.pathname === "/source") {
        const body = await readJson(req);
        const kind = String(body.kind ?? "");
        if (!["flex", "icom", "wsjtx"].includes(kind)) {
          sendJson(res, 400, { error: "kind must be flex | icom | wsjtx" });
          return;
        }
        // Voice mode does not follow a radio change.
        //
        // It promises two things — digital cannot transmit, and the radio is in a microphone
        // mode — and the second is a fact about a specific radio. Switching left the flag set
        // while the new radio came up in DIGU, so the page claimed voice mode on a radio in a
        // data mode. Dropped deliberately, like automatic modes, and the operator re-enters it.
        if (voice.active) {
          voice = idleVoiceState();
          setDigitalTransmitHold(false);
          status.voice = { active: false, mode: null, since: null };
          console.log("[radio] voice mode dropped: it belongs to a radio, and the radio changed");
        }
        // And forget what the OTHER radio reported. AGC, the noise blanker and the filter
        // are per radio, and showing the Icom's readings next to a FlexRadio is worse than
        // showing none.
        status.radioMode = null;
        status.receiver = { ...UNREAD_RECEIVER };

        const r = await switchSource(kind as "flex" | "icom" | "wsjtx");
        sendJson(res, r.ok ? 200 : 502, {
          ok: r.ok,
          source: status.source,
          error: r.error,
          detail: r.ok
            ? `Source is now ${status.source}. Any automatic mode was stopped — turn it back on deliberately.`
            : undefined,
        });
        return;
      }

      // Voice mode on or off.
      //
      // Turning it ON stops digital dead: automatic operation off, the decode pipeline
      // muted so the list stops filling and PSKReporter stops being told about it, and the
      // radio moved out of the data mode that ignores the microphone. Turning it OFF
      // restores the data mode but deliberately does NOT restart automatic operation —
      // same principle as changing radios, because resuming an unattended session is a
      // decision an operator should make in the open.
      if (url.pathname === "/voice") {
        const body = await readJson(req);
        const want = Boolean(body.active);

        if (want === voice.active) {
          sendJson(res, 200, { ok: true, voice, detail: "Already there" });
          return;
        }

        if (want) {
          const dialHz = status.dialFrequency;
          const sideband = conventionalSideband(dialHz);
          // NOT status.mode — that is the digital mode (FT8/FT4), not the radio's
          // modulation, and recording it here produced restoreTo: "FT8". Nothing is
          // recorded instead: what digital needs on the way back is USB-D or DIGU
          // regardless of what the radio happened to be in, so there is nothing to
          // remember and pretending otherwise was the whole error.
          const was = null;

          // Stop the digital operator BEFORE the mode changes, so it cannot start a
          // transmission into a radio that is halfway between two modes.
          activeAuto()?.setMode("off");
          disarmRestoreAuto = "off";
          void persistAutoMode("off");
          void stopFlexTune("voice mode");
          // Close the gate the TRANSMITTERS read, not just the one the endpoints read.
          // Without this a QSO already in flight kept keying and sending FT8 while the
          // operator was switching to voice — see isTransmitArmed.
          setDigitalTransmitHold(true);
          // And stop the transmission that is happening right now. Letting the current
          // waveform finish is the wrong answer for a control whose whole purpose is "the
          // microphone owns the radio from this moment".
          await activeTx?.unkey().catch(() => {});
          voice = { active: true, restoreTo: was, mode: sideband, since: Date.now() };
          status.voice = { active: true, mode: sideband, since: voice.since };
          // Said in the warnings list rather than refused: a radio moved to CW or a data
          // mode from its own front panel while voice is on is not something software
          // should fight, but the symptom otherwise is a radio that keys and sends nothing.
          if (!isVoiceCapableMode(sideband)) {
            status.txWarnings = [...status.txWarnings, `${sideband} does not carry a microphone`];
          }

          // Muted a long way out rather than "forever": a bridge restart clears it anyway,
          // and an unbounded value is the sort of thing that turns into a permanent deaf
          // receiver when a later refactor forgets to clear it.
          icomSource?.muteReceiveUntil(Date.now() + 24 * 3_600_000);
          // And redraw the waterfall for speech rather than for FT8 tones. The digital
          // profile transforms 170 ms of audio to separate tones 6 Hz apart, and 170 ms is
          // most of a spoken syllable — so voice comes out as blobs four times a second.
          icomSource?.setSpectrumProfile("voice");
          flexSource?.setSpectrumProfile("voice");

          let detail = `Voice mode on — ${sideband}`;
          try {
            if (status.source === "icom" && icomSource) {
              await icomSource.setVoiceMode(sideband);
            } else if (status.source === "flex") {
              const shared = flexGuiClient ?? flexRig;
              const idx = flexSliceIndex ?? 0;
              const r = await shared?.command(`slice set ${idx} mode=${sideband}`);
              if (r && r.status !== 0) detail += ` (the radio refused mode=${sideband})`;
            } else {
              detail += " — no native radio, so nothing was switched";
            }
          } catch (err) {
            detail += ` (mode change failed: ${err instanceof Error ? err.message : err})`;
          }
          console.log(`[radio] ${detail}. Digital transmit is closed until voice mode is off.`);
          broadcast({ kind: "status", status });
          sendJson(res, 200, { ok: true, voice, detail });
          return;
        }

        // Leaving. Put the radio back into the mode digital needs — which is a fixed
        // answer, not a remembered one.
        voice = idleVoiceState();
        setDigitalTransmitHold(false);
        icomSource?.setSpectrumProfile("digital");
        flexSource?.setSpectrumProfile("digital");
        status.voice = { active: false, mode: null, since: null };
        let detail = "Voice mode off";
        // Back to the modulation this FREQUENCY wants, not to USB-D whatever the dial says.
        //
        // Blindly restoring the data mode left the radio in USB-D on 7.200 MHz — a data mode
        // in a phone segment, which hears voice badly and cannot legally or usefully transmit
        // FT8 there anyway, since an automatic mode now refuses to start off a digital
        // frequency. The frequency knows what it wants; ask it.
        const back = modulationForFrequency(status.dialFrequency ?? 0) ?? "USB-D";
        try {
          if (status.source === "icom" && icomSource) {
            const set = await icomSource.setModulation(back);
            status.radioMode = set;
            detail += ` — back to ${set}`;
          } else if (status.source === "flex") {
            const shared = flexGuiClient ?? flexRig;
            const idx = flexSliceIndex ?? 0;
            // The modulation the frequency wants, in SmartSDR's spelling.
            const target = back === "USB-D" ? "DIGU" : back === "LSB-D" ? "DIGL" : back;
            const r = await shared?.command(`slice set ${idx} mode=${target}`);
            detail += r && r.status === 0 ? ` — back to ${target}` : ` (the radio refused ${target})`;
          }
        } catch (err) {
          detail += ` (mode change failed: ${err instanceof Error ? err.message : err})`;
        }
        console.log(`[radio] ${detail}. Automatic operation stays OFF — turn it on deliberately.`);
        broadcast({ kind: "status", status });
        sendJson(res, 200, { ok: true, voice, detail });
        return;
      }

      if (url.pathname === "/auto") {
        const auto = activeAuto();
        if (!auto) {
          sendJson(res, 503, { error: "Auto operation needs the native transmit path" });
          return;
        }
        const body = await readJson(req);
        const mode = String(body.mode ?? "off") as AutoMode;
        // The operator has chosen auto directly; an older header-disarm note no longer speaks for them.
        disarmRestoreAuto = "off";
        // WSPR IS RECEIVE-ONLY. Every automatic mode keys the radio, and the decoder is
        // listening to beacons no FT8 sequence can answer.
        if (mode !== "off" && status.subMode && NO_SEQUENCER_MODES.has(status.subMode)) {
          sendJson(res, 409, { error: noSequencerReason(status.subMode) });
          return;
        }
        // Every mode except `off` will eventually key the radio, so enabling one with
        // the gate shut is a request that cannot be honoured. Saying so now beats a
        // status line that reads "hunting K1ABC" forever while nothing transmits.
        if (mode !== "off" && !(await transmitArmed())) {
          // Two different reasons, two different places to go. This said "turn on Allow
          // transmit in Settings" whatever was wrong, and in voice mode that is a wrong
          // instruction — the setting is already on and the thing to change is one click
          // away on this very page.
          sendJson(res, 403, {
            error: voice.active
              ? `${VOICE_REFUSAL} (an automatic mode would never key the radio while it is on)`
              : "Transmit is off, so an automatic mode would never key the radio. Turn on " +
                `"Allow transmit" in Settings → ${gateSettingsTab()} first.`,
          });
          return;
        }
        // Refuse to operate automatically on a frequency that is not a digital one.
        //
        // This station transmitted FT8 on 7.200 MHz once — a phone frequency — because a test
        // left the dial there and CQ mode was enabled without anybody checking where the radio
        // was pointing. Nothing refused it: the gate was open, the guards were happy, the band
        // was legal. An automatic mode is precisely the case where nobody is looking at the
        // dial, so this is where the check belongs.
        //
        // The operator can still transmit there by hand. What is refused is walking away and
        // leaving a machine to do it.
        if (mode !== "off") {
          const dialHz = status.dialFrequency;
          // `subMode` FIRST, and that is the whole bug this line had.
          //
          // `status.mode` is the RADIO'S MODULATION - "DIGU" on a Flex, "USB-D" on an Icom -
          // and never the digital sub-mode. So `mode === "FT4"` was false whatever the
          // station was actually doing, and this guard fell through to FT8 every single
          // time. Reported on switching to FT4: 14.080 MHz, which IS the 20 m FT4 calling
          // frequency, refused with "14.080 MHz is not FT8".
          //
          // The false refusal is the visible half. The dangerous half is the other
          // direction: in FT4 the guard checked 14.074 - an FT8 frequency - and PASSED it,
          // so an automatic FT4 mode could have been started on top of the FT8 calling
          // frequency with the one check meant to prevent exactly that saying yes.
          //
          // The `subMode || mode` fallback is the same one `onWsjtxStatus` already uses;
          // this line simply never learned it.
          const digitalMode = (status.subMode || status.mode || "FT8").toUpperCase();
          const forMode = digitalMode === "FT4" ? "FT4" : digitalMode === "FT2" ? "FT2" : "FT8";
          if (dialHz === null) {
            sendJson(res, 409, {
              error: "The radio has not reported its frequency yet — nothing automatic can start",
            });
            return;
          }
          if (!digitalCallingFrequency(dialHz, forMode)) {
            const near = nearestDigitalFrequency(dialHz, forMode);
            sendJson(res, 409, {
              error:
                `${(dialHz / 1e6).toFixed(3)} MHz is not ${forMode} — an automatic mode here ` +
                `would transmit ${forMode} outside a digital segment` +
                (near ? `. The nearest ${forMode} frequency is ${(near / 1e6).toFixed(3)} MHz.` : "."),
            });
            return;
          }
        }
        if (!["off", "cq", "hunt", "hunt-pota", "pota-chase"].includes(mode)) {
          sendJson(res, 400, { error: "mode must be off | cq | hunt | hunt-pota | pota-chase" });
          return;
        }
        auto.setMode(mode);
        // Enabling a mode re-arms the guards, which closes any announced
        // guard-fault incident the same way an explicit re-arm does.
        if (mode !== "off") guardFaultsCleared();
        // Remember it across a PROCESS restart, not just a radio reconnect.
        //
        // The reconnect path below has held the mode in memory since 0.52.0, which
        // covers a dropped command channel and nothing else. Under PM2 with
        // autorestart, a crash at 2am silently ended the session instead — the same
        // failure that path was written to prevent, one level up.
        void persistAutoMode(mode);
        sendJson(res, 200, { ok: true, auto: auto.state });
        return;
      }

      // Rig control for the CAT panel. All of it goes through the GUI-client
      // connection, for the same reason RF power does: the radio ignores several
      // of these from a non-GUI client, silently.
      if (url.pathname === "/rig") {
        const body = await readJson(req);

        // RELATIVE TUNING, for a knob. Computed HERE against the frequency this process is
        // reporting, not in the web tier against a copy of it: a dial sends deltas, two can
        // be in flight, and the second must add to where the first left the receiver.
        if (body.deltaHz !== undefined) {
          const delta = Number(body.deltaHz);
          if (!Number.isInteger(delta) || delta === 0) {
            sendJson(res, 400, { error: "deltaHz must be a non-zero integer number of hertz" });
            return;
          }
          if (status.dialFrequency === null) {
            sendJson(res, 409, {
              error: "The radio has not reported a frequency yet, so there is nothing to tune relative to",
            });
            return;
          }
          body.freqHz = status.dialFrequency + delta;
        }

        // THE MANUAL-CONTROL POLICY, for callers that ask for it. A contact in progress, an
        // automatic mode, a transmission or FT-0 owns the receiver, and a knob does not take
        // it from them. The browser's rig panel does not send this flag: an operator
        // retuning by hand mid-contact is a decision, not an accident. Decided here, at the
        // moment of the command, so a worker and this process cannot disagree about whether
        // the receiver was free. The rule itself is in lib/radio/api.ts.
        if (body.respectLocks) {
          const qsoState = activeQso()?.state ?? null;
          const locks = locksFor({
            qsoActive: qsoState?.active === true,
            qsoWith: qsoState?.theirCall ?? null,
            autoMode: activeAuto()?.state.mode ?? "off",
            transmitting: status.transmitting,
            ft0: status.ft0,
          });
          if (locks.length > 0) {
            sendJson(res, 409, { error: locks.map((l) => l.detail).join("; "), locks });
            return;
          }
        }

        // The CAT panel on the Icom.
        //
        // Everything here except the filter passband now has a CI-V equivalent, and each
        // write waits for the radio's own OK or NG reply — so a sub-command this model
        // does not implement is reported as refused rather than silently doing nothing.
        // That confirmation is the point: nothing reads these back, so without it a wrong
        // command byte would be indistinguishable from success.
        //
        // Still refused by name, each for a reason:
        //   filterLo/filterHi — the Icom selects FIL1/2/3, whose widths live in the
        //     radio's menu, so there is no honest mapping from a passband in Hz. Guessing
        //     one would move the filter to something the operator did not ask for.
        //   agc: "off" — these radios have no AGC-OFF in this command set.
        if (status.source === "icom") {
          const src = icomSource;
          if (!src) {
            sendJson(res, 503, { error: "The Icom is not connected" });
            return;
          }
          // rxAnt/txAnt: these radios have ONE antenna socket, so there is nothing to
          // select. Named rather than ignored, for the same reason as the filter widths —
          // a control that silently does nothing is the failure this list exists to stop.
          const unsupported = ["filterLo", "filterHi", "rxAnt", "txAnt"].filter(
            (k) => body[k] !== undefined,
          );
          if (body.agc !== undefined && String(body.agc).toLowerCase() === "off") {
            unsupported.push("agc=off");
          }
          const results: { cmd: string; status: number }[] = [];
          try {
            if (body.freqHz !== undefined) {
              const hz = Number(body.freqHz);
              if (!Number.isFinite(hz) || hz < 1_800_000 || hz > 1_300_000_000) {
                sendJson(res, 400, { error: "freqHz is outside the amateur spectrum" });
                return;
              }
              await src.setFrequencyHz(hz);
              results.push({ cmd: `setFrequencyHz ${hz}`, status: 0 });
            }
            if (typeof body.mode === "string" && body.mode.trim() !== "") {
              // Was a three-name regex that answered USB, DIGU and USB-D all with
              // setDataMode() — so picking USB gave USB-D, and LSB, CW, AM, FM and RTTY did
              // nothing at all, silently, with the picker springing back.
              const set = await src.setModulation(String(body.mode));
              status.radioMode = set;
              results.push({ cmd: `mode ${set}`, status: 0 });
            }
            if (body.agc !== undefined && String(body.agc).toLowerCase() !== "off") {
              await src.setAgc(String(body.agc));
              results.push({ cmd: `agc ${String(body.agc).toLowerCase()}`, status: 0 });
            }
            if (body.rfGain !== undefined) {
              const pct = Number(body.rfGain);
              if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
                // The FlexRadio's rfGain is dB of attenuation on a -10..+30 scale; the
                // Icom's is a percentage. Rejecting out-of-range rather than clamping,
                // because a -10 silently becoming 0% is the panel lying about the radio.
                sendJson(res, 400, {
                  error: "rfGain is 0-100 on the Icom, not the FlexRadio's dB scale",
                });
                return;
              }
              await src.setRfGainPercent(pct);
              results.push({ cmd: `rfGain ${Math.round(pct)}%`, status: 0 });
            }
            if (body.nb !== undefined) {
              await src.setNoiseBlanker(Boolean(body.nb));
              results.push({ cmd: `nb ${body.nb ? "on" : "off"}`, status: 0 });
            }
            if (body.nr !== undefined) {
              await src.setNoiseReduction(Boolean(body.nr));
              results.push({ cmd: `nr ${body.nr ? "on" : "off"}`, status: 0 });
            }
            if (body.tune !== undefined) {
              // The Icom's equivalent of a tune carrier is the internal ATU's tune cycle,
              // and it keys the radio — so it is gated exactly like the FlexRadio's, and
              // like every other keying path here.
              if (!(await transmitArmed())) {
                sendJson(res, 403, { error: transmitRefusal() });
                return;
              }
              if (body.tune) {
                await src.tuneAtu();
                results.push({ cmd: "atu tune", status: 0 });
              } else {
                // No "stop tuning" on the ATU: the cycle runs a few seconds and ends by
                // itself. Unkeying is still the right answer to being told to stop, and it
                // goes through the transmitter, which is the only thing that keys.
                await activeTx?.unkey();
                results.push({ cmd: "unkey", status: 0 });
              }
            }
          } catch (err) {
            sendJson(res, 502, {
              error: err instanceof Error ? err.message : "The radio would not accept that",
            });
            return;
          }
          if (results.length === 0 && unsupported.length === 0) {
            sendJson(res, 400, { error: "Nothing to change" });
            return;
          }
          sendJson(res, 200, {
            ok: true,
            results,
            unsupported: unsupported.length > 0 ? unsupported : undefined,
            detail:
              unsupported.length > 0
                ? `Not available on the Icom: ${unsupported.join(", ")}`
                : undefined,
          });
          return;
        }

        const rig = flexGuiClient ?? flexRig;
        if (!rig) {
          sendJson(res, 503, { error: "No radio connection" });
          return;
        }
        const sliceIdx = flexSliceIndex ?? 0;
        const cmds: string[] = [];

        if (body.freqHz !== undefined) {
          const hz = Number(body.freqHz);
          if (!Number.isFinite(hz) || hz < 1_800_000 || hz > 1_300_000_000) {
            sendJson(res, 400, { error: "freqHz is outside the amateur spectrum" });
            return;
          }
          cmds.push(`slice tune ${sliceIdx} ${(hz / 1_000_000).toFixed(6)}`);
        }
        if (typeof body.mode === "string" && body.mode.trim() !== "") {
          // Translated, not passed through. The picker speaks one vocabulary for both radios
          // and SmartSDR has its own names for the data modes — and the pattern here used to
          // allow letters only, so "USB-D" was rejected before the radio ever saw it. Every
          // data mode selection on the FlexRadio silently did nothing.
          const flexMode = toFlexMode(body.mode);
          if (!flexMode) {
            sendJson(res, 400, { error: `"${body.mode}" is not a modulation this radio has` });
            return;
          }
          cmds.push(`slice set ${sliceIdx} mode=${flexMode}`);
        }
        if (body.filterLo !== undefined && body.filterHi !== undefined) {
          cmds.push(`filt ${sliceIdx} ${Number(body.filterLo)} ${Number(body.filterHi)}`);
        }
        if (body.agc !== undefined && /^(off|slow|med|fast)$/i.test(String(body.agc))) {
          cmds.push(`slice set ${sliceIdx} agc_mode=${String(body.agc).toLowerCase()}`);
        }
        if (body.rfGain !== undefined) {
          cmds.push(`slice set ${sliceIdx} rfgain=${Math.round(Number(body.rfGain))}`);
        }
        // The antenna port, on a radio with more than one.
        //
        // Validated against the list THE RADIO reported rather than against a table here:
        // a 6400 answers ANT1, ANT2, RX_A, XVTA and a 6300 does not have the same four,
        // and the transmit list is shorter than the receive list because RX_A is a
        // receive-only BNC. Refused with the real list in the message — sending an
        // unknown port would either be ignored by the radio or, worse, accepted.
        let panAnt: string | null = null;
        if (body.rxAnt !== undefined || body.txAnt !== undefined) {
          const ports = rig.state.antennas;
          for (const [field, role, list] of [
            ["rxAnt", "receive", ports.rx],
            ["txAnt", "transmit", ports.tx],
          ] as const) {
            if (body[field] === undefined) continue;
            const choice = resolveAntenna(String(body[field]), list, role);
            if (choice.refused) {
              sendJson(res, 400, { error: choice.refused });
              return;
            }
            if (!choice.ant) continue;
            cmds.push(
              `slice set ${sliceIdx} ${role === "receive" ? "rxant" : "txant"}=${choice.ant}`,
            );
            if (role === "receive") panAnt = choice.ant;
          }
        }
        // The radio accepts these and, in the case of `nb`, never mentions them again —
        // see noteNoiseState. The command is still what changes the radio; the note is
        // what lets the panel show that it happened.
        if (body.nb !== undefined) cmds.push(`slice set ${sliceIdx} nb=${body.nb ? 1 : 0}`);
        if (body.nr !== undefined) cmds.push(`slice set ${sliceIdx} nr=${body.nr ? 1 : 0}`);
        if (body.tune !== undefined) {
          // Explicit tune carrier. Gated like every other keying path.
          if (!(await transmitArmed())) {
            sendJson(res, 403, { error: transmitRefusal() });
            return;
          }
          cmds.push(`transmit tune ${body.tune ? 1 : 0}`);
        }

        if (cmds.length === 0) {
          sendJson(res, 400, { error: "Nothing to change" });
          return;
        }
        // Before the command, because the radio reports the key before it answers it.
        if (body.tune === true) noPower.carrier(Date.now());
        const results: { cmd: string; status: number }[] = [];
        for (const cmd of cmds) {
          const r = await rig.command(cmd);
          results.push({ cmd, status: r.status });
        }
        const allOk = results.every((r) => r.status === 0);
        if (body.tune === true && allOk) {
          if (tuneOffTimer) clearTimeout(tuneOffTimer);
          tuneOffTimer = setTimeout(() => void stopFlexTune(`it ran ${TUNE_MAX_MS / 1000} s, the limit`), TUNE_MAX_MS);
        } else if (body.tune === false && tuneOffTimer) {
          clearTimeout(tuneOffTimer);
          tuneOffTimer = null;
        }

        // Record the noise settings the radio will not report back. Only on success, so a
        // refused command never leaves the panel claiming a state the radio is not in.
        if (allOk && flexSource) {
          if (body.nb !== undefined) flexSource.noteNoiseState("nb", Boolean(body.nb));
          if (body.nr !== undefined) flexSource.noteNoiseState("nr", Boolean(body.nr));
          // The panadapter carries its own antenna and does not follow the slice. A
          // receiver moved to ANT2 with the display left on ANT1 shows a spectrum of a
          // socket nobody is listening to, and nothing about the display says so.
          if (panAnt) await flexSource.setPanadapterAntenna(panAnt).catch(() => {});
        }

        sendJson(res, allOk ? 200 : 502, { ok: allOk, results });
        return;
      }

      if (url.pathname === "/pan-span") {
        // Zoom the RF panadapter. Live, so the operator can widen the view to find
        // activity and narrow it to work a station without a bridge restart — the span
        // was previously only reachable as a Setting, which meant it never got changed.
        const body = (await readJson(req)) as { spanHz?: unknown } | null;
        const spanHz = Number(body?.spanHz);
        if (!Number.isFinite(spanHz) || spanHz <= 0) {
          sendJson(res, 400, { error: "spanHz must be a positive number of hertz" });
          return;
        }

        if (activeRadio !== "flex" || !flexSource) {
          // The Icom's spectrum comes from the radio's own scope, whose width is set on
          // the radio. Saying so is better than silently doing nothing.
          sendJson(res, 501, {
            error: "Panadapter zoom is a FlexRadio feature — the Icom's scope span is set on the radio",
          });
          return;
        }

        const applied = await flexSource.setPanSpan(spanHz);
        if (applied === null) {
          sendJson(res, 503, { error: "The panadapter is not running" });
          return;
        }
        // Remembered, so the next bridge start comes up at the span the operator chose
        // rather than back at the default. Best-effort: the zoom has already happened,
        // and failing to persist it is not a reason to report the zoom as failed.
        const spanUser = await prisma.user.findFirst({ select: { id: true } });
        if (spanUser) {
          await writeSettings(
            [{ key: "flex.panadapterSpanKHz", value: String(Math.round(applied / 1000)) }],
            spanUser.id,
          ).catch(() => {});
          invalidateSettingsCache();
        }
        sendJson(res, 200, { ok: true, spanHz: applied });
        return;
      }

      if (url.pathname === "/atu") {
        // Gated before anything else: an ATU cycle is a low-power carrier, and one
        // into a disconnected antenna is exactly as unwise as a CQ into one.
        if (!(await transmitArmed())) {
          sendJson(res, 403, { error: "ATU tune keys the transmitter — enable Allow transmit first" });
          return;
        }

        if (activeRadio === "icom") {
          const src = icomSource;
          if (!src) {
            sendJson(res, 503, { error: "No radio connection" });
            return;
          }
          // Waits for the tuner to finish rather than returning on the acknowledgement.
          // "Tuning started" is not the answer to "is the antenna matched".
          const r = await src.tuneAtu();
          // Still tuning at the limit: drop PTT rather than leave the tuner keyed with nobody
          // waiting on it. Unverified on the IC-7300 — whether PTT-off aborts its cycle.
          if (!r.ok && r.state === "tuning") {
            await activeTx?.unkey().catch(() => {});
            console.log("[radio] ATU still tuning at its limit — PTT dropped");
          }
          sendJson(res, r.ok ? 200 : 502, {
            ok: r.ok,
            state: r.state,
            detail: r.state === "tuning" ? `${r.reason ?? "Still tuning"} — transmit dropped` : r.reason,
          });
          return;
        }

        const atuClient = flexGuiClient ?? flexRig;
        if (!atuClient) {
          sendJson(res, 503, { error: "No radio connection" });
          return;
        }
        noPower.carrier(Date.now());
        const reply = await atuClient.command("atu start");
        sendJson(res, reply.status === 0 ? 200 : 502, {
          ok: reply.status === 0,
          detail: reply.message.trim() || undefined,
        });
        return;
      }

      if (["/call", "/qso-halt", "/qso-skip", "/rearm"].includes(url.pathname)) {
        const qso = activeQso();
        if (!qso) {
          sendJson(res, 503, {
            error:
              "Native transmit is not available — digital.source must be flex or icom, the " +
              "radio must have attached a transmitter, and a station must exist",
          });
          return;
        }
        const body = await readJson(req);
        switch (url.pathname) {
          case "/call": {
            if (status.subMode && NO_SEQUENCER_MODES.has(status.subMode)) {
              sendJson(res, 409, {
                error:
                  status.subMode === "WSPR"
                    ? "WSPR is receive-only: a beacon cannot be called"
                    : `${status.subMode} has no sequencer: nothing here can call a station in ${status.subMode} yet`,
              });
              return;
            }
            // Refuse here rather than accepting and failing a cycle later.
            //
            // This used to return 200, and the panel would say "Calling — waiting for
            // their report" while nothing keyed. The refusal arrived a cycle later in
            // 12px subtle text, and in auto mode the panel that shows it is not even
            // rendered. /tune and /atu have always answered 403 with a reason; these
            // two were the inconsistency.
            if (!(await transmitArmed())) {
              sendJson(res, 403, {
                error:
                  'Transmit is off. Turn on "Allow transmit" in Settings → ' +
                  `${gateSettingsTab()} before calling anyone.`,
              });
              return;
            }
            // A QSO is already running. The controller will refuse a second one — it
            // owns the transmitter — and that refusal is what made pressing Call during
            // an automatic mode look like a dead button. There are only two honest
            // answers, and the operator gets to pick which:
            //
            //   * QUEUE (the default). Work them next, when the contact in flight
            //     finishes. Nothing on the air is disturbed.
            //   * TAKE OVER (`takeOver: true`). Halt what is running and call them now.
            //     Explicit, because the station mid-exchange is a real person who is
            //     waiting for the next message in a sequence they can see.
            //
            // Queueing is only offered when an automatic mode is running, because the
            // queue is drained from the auto loop — with auto off nothing would ever
            // call them and "queued" would be a lie.
            const auto = activeAuto();
            if (qso.state.active) {
              const theirCall = String(body.theirCall ?? "").toUpperCase();
              if (body.takeOver) {
                await qso.halt();
              } else if (auto && auto.state.mode !== "off") {
                const { moved } = auto.queueOperatorCall({
                  call: theirCall,
                  grid: body.theirGrid ? String(body.theirGrid) : null,
                  snr: Number(body.theirSnr ?? 0),
                  offsetHz: Number(body.theirOffsetHz ?? 1500),
                  // The window THEY were heard in fixes whose parity is whose, exactly
                  // as it does for a station that called us. A manual call with no
                  // decode behind it sends `now`, which puts us on the next window.
                  windowStart: Number(body.theirWindowStart ?? Date.now()),
                  message: body.message ? String(body.message).slice(0, 128) : "",
                });
                sendJson(res, 200, {
                  ok: true,
                  queued: true,
                  reason:
                    `Working ${qso.state.theirCall ?? "someone"} — ${theirCall} is ` +
                    `${moved ? "moved to the front of" : "next in"} the queue.`,
                  qso: qso.state,
                  auto: auto.state,
                });
                return;
              } else {
                sendJson(res, 409, {
                  ok: false,
                  reason:
                    `Already working ${qso.state.theirCall ?? "someone"}. Halt that ` +
                    `contact first, or turn on an automatic mode so ${theirCall} can be queued.`,
                  qso: qso.state,
                });
                return;
              }
            }

            const result = await qso.startCall({
              theirCall: String(body.theirCall ?? "").toUpperCase(),
              theirGrid: body.theirGrid ? String(body.theirGrid) : null,
              theirSnr: Number(body.theirSnr ?? 0),
              theirOffsetHz: Number(body.theirOffsetHz ?? 1500),
              theirWindowStart: Number(body.theirWindowStart ?? 0),
              // The decode the operator clicked, so the transcript opens with it.
              // Optional: an older client that does not send it still gets a
              // transcript, just one that starts with our own first transmission.
              theirMessage: body.message ? String(body.message).slice(0, 128) : null,
            });
            sendJson(res, result.ok ? 200 : 409, { ...result, qso: qso.state });
            return;
          }
          case "/qso-halt":
            // HALT means everything: the active QSO and any auto mode — and it is SAVED as off.
            await haltOperating("HALT");
            sendJson(res, 200, { ok: true, qso: qso.state });
            return;
          case "/qso-skip":
            // Skip gives up on THIS station only — the auto mode keeps running and
            // picks someone else next window.
            await qso.skip();
            sendJson(res, 200, { ok: true, qso: qso.state });
            return;
          case "/rearm":
            qso.rearm();
            // A re-arm closes any announced guard-fault incident (SWR, PA heat).
            guardFaultsCleared();
            sendJson(res, 200, { ok: true, qso: qso.state });
            return;
        }
      }

      if (!status.decoderId || !status.peer) {
        // On a native path there is no external decoder and never will be; any route
        // that got this far simply doesn't exist there.
        sendJson(res, 404, {
          error: activeQso()
            ? `No such control action: ${url.pathname}`
            : "The external-decoder path (digital.source=wsjtx) has not connected yet",
        });
        return;
      }

      const body = await readJson(req);
      const id = status.decoderId;

      switch (url.pathname) {
        case "/reply": {
          // Must echo the originating decode: the decoder matches the reply against its
          // own decode list and silently ignores a mismatch.
          const ok = sendToDecoder(
            encodeReply({
              id,
              time: Number(body.time ?? 0),
              snr: Number(body.snr ?? 0),
              deltaTime: Number(body.deltaTime ?? 0),
              deltaFrequency: Number(body.freqOffset ?? 0),
              mode: String(body.mode ?? "FT8"),
              message: String(body.message ?? ""),
            }),
          );
          sendJson(res, ok ? 200 : 503, { sent: ok });
          return;
        }
        case "/halt":
          sendJson(res, 200, { sent: sendToDecoder(encodeHaltTx(id, Boolean(body.autoOnly))) });
          return;
        case "/highlight":
          sendJson(res, 200, {
            sent: sendToDecoder(
              encodeHighlightCallsign({
                id,
                callsign: String(body.callsign ?? ""),
                background: (body.background as { r: number; g: number; b: number }) ?? {
                  r: 194,
                  g: 24,
                  b: 7,
                },
                foreground: (body.foreground as { r: number; g: number; b: number }) ?? {
                  r: 255,
                  g: 255,
                  b: 255,
                },
              }),
            ),
          });
          return;
        case "/replay":
          sendJson(res, 200, { sent: sendToDecoder(encodeReplay(id)) });
          return;
        case "/clear":
          sendJson(res, 200, {
            sent: sendToDecoder(encodeClear(id, Number(body.window ?? 0))),
          });
          return;
        case "/free-text":
          sendJson(res, 200, {
            sent: sendToDecoder(
              encodeFreeText(id, String(body.text ?? ""), Boolean(body.send)),
            ),
          });
          return;
        default:
          sendJson(res, 404, { error: "Not found" });
      }
    })().catch((err) => {
      console.error("[bridge] request failed:", err);
      sendJson(res, 500, { error: "Internal error" });
    });
  });

  const wss = new WebSocketServer({ noServer: true });

  /**
   * Browsers listening to receiver audio.
   *
   * Its own socket rather than binary frames on the decode socket, because audio is
   * 96 kB/s at 48 kHz and every open page would receive it whether it wanted to or not.
   * Nobody listening means nothing is converted and nothing is sent — the tee below returns
   * on an empty set before it touches a sample.
   */
  const audioClients = new Set<WebSocket>();
  const audioWss = new WebSocketServer({ noServer: true });

  // The tee itself. Float32 in, 16-bit PCM out — half the bytes, and the format every
  // browser can turn into an AudioBuffer without a codec.
  //
  // Returns on the empty set FIRST, before the conversion, because this is called for every
  // audio frame the radio sends whether anybody is listening or not: at 48 kHz that is a
  // few hundred times a second, on the same thread as the decoder.
  sendAudio = (samples: Float32Array): void => {
    if (audioClients.size === 0) return;
    const pcm = float32ToS16le(samples);
    for (const ws of audioClients) {
      // Drop rather than queue when a listener cannot keep up. Audio is only useful live,
      // and a backlog on a slow socket would grow without bound and eventually take the
      // bridge's memory with it.
      if (ws.bufferedAmount > 400_000) continue;
      try {
        ws.send(pcm);
      } catch {
        audioClients.delete(ws);
      }
    }
  };

  // The same hello a listener gets at connect, re-sent on a source switch. Ordered after any
  // PCM already queued on each socket, so nothing from the old radio is read at the new rate.
  announceAudioFormat = (): void => {
    if (audioClients.size === 0) return;
    const hello = JSON.stringify({
      kind: "audio-hello",
      sampleRate: audioSampleRate(),
      format: "s16le",
      channels: 1,
      source: status.source,
    });
    for (const ws of audioClients) {
      try {
        ws.send(hello);
      } catch {
        audioClients.delete(ws);
      }
    }
    console.log(`[audio] format re-announced to ${audioClients.size} listener(s): ${audioSampleRate()} Hz`);
  };

  const routeUpgrade: UpgradeHandler = (req, sock, head) => {
    const { pathname } = new URL(req.url ?? "/", `http://localhost:${bridgePort}`);

    if (pathname === "/ws/audio") {
      audioWss.handleUpgrade(req, sock, head, (ws) => {
        audioClients.add(ws);
        ws.binaryType = "nodebuffer";
        // A listener has to be told the sample rate before the first frame means anything:
        // the Icom streams 48 kHz and the FlexRadio 24 kHz, and playing one at the other's
        // rate is a station that sounds like it is under water or on fast forward.
        try {
          ws.send(
            JSON.stringify({
              kind: "audio-hello",
              sampleRate: audioSampleRate(),
              format: "s16le",
              channels: 1,
              source: status.source,
            }),
          );
        } catch {
          /* a socket that died between upgrade and hello */
        }
        ws.on("close", () => audioClients.delete(ws));
        ws.on("error", () => audioClients.delete(ws));
        console.log(`[audio] listener attached (${audioClients.size} now)`);
      });
      return;
    }

    if (pathname !== "/ws/decodes") {
      sock.destroy();
      return;
    }
    wss.handleUpgrade(req, sock, head, (ws) => {
      clients.add(ws);
      // Give a new client the current picture immediately, rather than a blank
      // panel until the next 15-second cycle.
      try {
        ws.send(JSON.stringify({ kind: "status", status }));
        ws.send(JSON.stringify({ kind: "backlog", decodes: recentDecodes.slice(-50) }));
        if (streamText) ws.send(JSON.stringify({ kind: "text-backlog", mode: status.subMode ?? "RTTY", text: streamText }));
        // The Hell page so far, so a page opened mid-QSO shows what has been painted.
        if (status.subMode === "HELL" && hellBacklog && hellBacklog.data.length > 0) {
          ws.send(JSON.stringify({ kind: "hell-backlog", rows: hellBacklog.rows, data: hellBacklog.data.toString("base64"), tx: hellBacklog.tx.toString("base64") }));
        }
        // An SSTV picture half way in: the start and every row so far, so a page opened
        // mid-picture draws it rather than saying it is waiting - which it did for the first
        // picture ever received here, N3ABC on 14.230.
        if (sstvLive) {
          const live = sstvLive;
          ws.send(JSON.stringify({ kind: "sstv-start", mode: live.mode, width: live.width, height: live.height, at: live.at }));
          if (live.rows > 0) {
            ws.send(
              JSON.stringify({
                kind: "sstv-rows",
                from: 0,
                to: live.rows,
                width: live.width,
                rgb: Buffer.from(live.rgb.subarray(0, live.rows * live.width * 3)).toString("base64"),
              }),
            );
          }
        }
        if (lastSpectrum) ws.send(JSON.stringify(lastSpectrum));
        if (lastPanadapter) ws.send(JSON.stringify(lastPanadapter));
        // The auto and QSO states are otherwise only broadcast when they CHANGE, so a
        // browser opened after the schedule (or another browser) picked a mode showed
        // "Off" until the next change — which, for a station happily hunting all
        // afternoon, could be hours away.
        const auto = activeAuto();
        if (auto) ws.send(JSON.stringify({ kind: "auto", auto: auto.state }));
        const qso = activeQso();
        if (qso) ws.send(JSON.stringify({ kind: "qso", qso: qso.state }));
      } catch {
        /* ignore */
      }
      ws.on("close", () => clients.delete(ws));
      ws.on("error", () => clients.delete(ws));
    });
  };

  // EVERY upgrade is authenticated before routeUpgrade sees it — unknown paths too, so a
  // socket added above later cannot be born unauthenticated. A signed-in session cookie
  // (what a browser sends on a same-origin handshake), or this bridge's own token from a
  // process on this machine connecting straight to the port; a cross-site Origin is
  // refused whatever it carries. Refusals are answered 401/403 here, before any WebSocket
  // exists. The scheme, and why "anonymous from loopback" is not in it: lib/bridge/ws-auth.ts.
  const wsGate = createWsGate({ bridgeToken: () => token });
  server.on("upgrade", wsGate.guard(routeUpgrade));

  // Without this, a port clash raises an unhandled 'error' event and the process
  // dies *after* a DAX stream has been created — leaving the radio streaming
  // audio to a socket nobody owns. Shut down through the normal path instead.
  server.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EADDRINUSE") {
      console.error(
        `[bridge] port ${bridgePort} is already in use — another bridge is probably running.\n` +
          `         Stop it first, or change bridge.port in Settings.`,
      );
    } else {
      console.error("[bridge] HTTP server error:", err.message);
    }

    void (async () => {
      // Release the radio-side resources before exiting.
      await (flexTeardown ?? stopFlex)?.().catch(() => {});
      udpSocket?.close();
      process.exit(1);
    })();
  });

  // Bind LOOPBACK explicitly.
  //
  // Omitting the host made Node listen on 0.0.0.0 while the log line below, the
  // comment in pages/api/bridge/status.ts and deploy/nginx/digishack.conf all
  // assert loopback-only — and GET /status needs no authentication. On any machine
  // with a route to the shack LAN this exposed radio status, and /power and slice
  // tune behind nothing but a bearer token.
  // Loopback by default. See the setting's help text for what opening it exposes — the
  // control API has a shared secret, the WebSockets want a signed-in session
  // (lib/bridge/ws-auth.ts), and GET /status still answers anyone who can reach it.
  const bindAddress = (await getSetting("bridge.bindAddress")) || "127.0.0.1";
  server.listen(bridgePort, bindAddress, () => {
    console.log(
      `[bridge] http+ws on http://${bindAddress}:${bridgePort} (ws /ws/decodes, /ws/audio)` +
        (bindAddress === "127.0.0.1"
          ? " — this machine only, so audio cannot be heard from another device"
          : " — REACHABLE FROM YOUR NETWORK: GET /status answers anyone; the WebSockets need a signed-in session"),
    );
  });

  // No heartbeat for 30s means the external decoder is gone.
  //
  // ONLY there. This check predates the native paths and assumes `connected` means an
  // external decoder is talking to us; on a native radio the heartbeat comes from decode
  // windows, and a genuinely quiet band produces none. Left ungated it fired on the Icom
  // within a minute of connecting and said the decoder had gone quiet about a radio that was
  // decoding perfectly — the liveness watchdog is what covers the native paths, and it
  // watches windows rather than decodes precisely so silence does not look like death.
  if (status.source === "wsjtx") {
    setInterval(() => {
      if (
        status.connected &&
        status.lastHeartbeat !== null &&
        Date.now() - status.lastHeartbeat > 30_000
      ) {
        markDisconnected();
      }
    }, 5_000);
  }

  // Automatic QSL emailing, if it is switched on.
  //
  // On a timer rather than on the qso-logged event: a run of FT8 contacts would
  // otherwise fire a run of mail, and the age floor in runAutoQsl exists precisely
  // to put distance between logging a contact and emailing a stranger about it.
  //
  // The interval is read once at start, like every other bridge setting. Nothing
  // sends unless BOTH qsl.auto.enabled and qsl.auto.approve are on.
  const autoQslMinutes = await getNumberSetting("qsl.auto.intervalMinutes", 30);
  const autoQslEnabled = await getBooleanSetting("qsl.auto.enabled", false);
  if (autoQslEnabled) {
    const approve = await getBooleanSetting("qsl.auto.approve", false);
    console.log(
      `[qsl] automatic QSL emailing on, every ${autoQslMinutes} min` +
        (approve ? " (sending without review)" : " (queue only — review required)"),
    );
    const tick = async () => {
      try {
        const r = await runAutoQsl();
        if (!r.ran) {
          if (r.reason && !/is off/.test(r.reason)) console.log(`[qsl] skipped: ${r.reason}`);
          return;
        }
        if (r.queued > 0 || r.sent > 0 || r.failed > 0) {
          console.log(
            `[qsl] considered ${r.considered}, queued ${r.queued}, no address ${r.noAddress}, ` +
              `sent ${r.sent}, failed ${r.failed}, ${r.remainingToday} left today` +
              (r.samples.length > 0 ? ` — ${r.samples.join(", ")}` : ""),
          );
        }
      } catch (err) {
        console.error(`[qsl] automatic run failed: ${err instanceof Error ? err.message : err}`);
      }
    };
    // First pass shortly after start, so a misconfiguration shows up promptly
    // rather than after the first full interval.
    setTimeout(() => void tick(), 60_000);
    setInterval(() => void tick(), Math.max(5, autoQslMinutes) * 60_000);
  }

  // Logbook of the World, on a timer.
  //
  // It had no schedule at all: `syncLotwConfirmations` was reachable only from the
  // Sync button, so confirmations arrived when somebody remembered to press it. On
  // this station that meant the newest confirmation was nine days old.
  //
  // Hourly, which is what Cloudlog's own cron recommends for the same service, and
  // an incremental run is one small request. Download only — uploading needs the
  // operator's TQSL certificate — so this is read-only against ARRL and cannot
  // damage their LoTW record.
  if (await getBooleanSetting("lotw.autoSync", true)) {
    const lotwMinutes = await getNumberSetting("lotw.syncMinutes", 60);
    let lotwFailures = 0;

    const lotwTick = async () => {
      // Nothing to do without credentials, and saying so once an hour would be
      // noise for an operator who does not use LoTW.
      if (!(await getLotwCredentials())) return;
      try {
        const r = await syncLotwConfirmations({ dryRun: false, full: false });
        if (!r.ok) {
          lotwFailures++;
          console.error(`[lotw] sync failed: ${r.error}`);
          // Only after several. LoTW throttles routinely and a single 503 is not
          // worth an email — a day of them is.
          if (lotwFailures >= 4) {
            void raiseAlert("lotw-sync", "LoTW sync is failing", [
              r.error,
              "",
              `${lotwFailures} attempts in a row have failed. Confirmations are not being downloaded.`,
            ]);
          }
          return;
        }
        if (lotwFailures > 0) {
          void clearAlert("lotw-sync", "LoTW sync is working again", [
            "Confirmations are downloading normally.",
          ]);
        }
        lotwFailures = 0;
        const rep = r.report;
        // Quiet when there is nothing new, which is most hours.
        if (rep.matched > 0 || rep.updated > 0) {
          console.log(
            `[lotw] ${rep.fetched} record(s): ${rep.matched} matched, ${rep.updated} newly confirmed` +
              (rep.enriched > 0 ? `, ${rep.enriched} enriched` : ""),
          );
        }
      } catch (err) {
        lotwFailures++;
        console.error(`[lotw] sync threw: ${err instanceof Error ? err.message : err}`);
      }
    };

    // Five minutes after start, not immediately.
    //
    // The first run on a station with no marker downloads the whole history year by
    // year, and a bridge in a restart loop must not point that at ARRL every time it
    // comes up.
    setTimeout(() => void forEachStation(lotwTick), 5 * 60_000);
    setInterval(() => void forEachStation(lotwTick), Math.max(15, lotwMinutes) * 60_000);
    console.log(`[lotw] automatic sync every ${Math.max(15, lotwMinutes)} min`);
  }



  // Verify LoTW kept what we uploaded.
  //
  // An accepted upload is a QUEUE acknowledgement, not a receipt, so `lotwSent` is optimistic
  // and nothing else would ever notice a batch LoTW refused during processing. This asks LoTW
  // what it holds and clears the flag on anything missing, which puts it back in the upload
  // queue. It only ever CLEARS: being wrong costs one redundant upload, which LoTW discards.
  if (await getBooleanSetting("lotw.reconcile", true)) {
    const hours = Math.max(6, await getNumberSetting("lotw.reconcileHours", 24));

    const reconcileTick = async () => {
      if (!(await getLotwCredentials())) return;
      try {
        // A WEEK of receipts, not a day. The window has to be comfortably wider than the
        // interval: a contact uploaded shortly before a run and still in LoTW's queue would
        // otherwise be judged missing exactly once, and a narrow window gives it no second
        // chance to be seen as present.
        const since = new Date(Date.now() - 7 * 86_400_000);
        const r = await reconcileLotwSent({ since });
        if (!r.ok) {
          console.error(`[lotw] reconcile failed: ${r.error ?? "no detail"}`);
          return;
        }
        if (r.missing > 0) {
          console.warn(
            `[lotw] ${r.missing} of ${r.local} contact(s) marked sent are NOT in the LoTW log — ` +
              `${r.cleared} re-queued: ${r.samples.join(", ")}`,
          );
        } else if (r.local > 0) {
          console.log(`[lotw] verified ${r.local} upload(s) against ${r.remote} LoTW record(s)`);
        }
      } catch (err) {
        console.error(`[lotw] reconcile threw: ${err instanceof Error ? err.message : err}`);
      }
    };

    // Twenty minutes after start, well clear of the confirmation sync's five: both hit the
    // same rate-limited endpoint, and although every report request is now serialised, a
    // reconciliation waiting behind a full history download would sit there for minutes.
    setTimeout(() => void forEachStation(reconcileTick), 20 * 60_000);
    setInterval(() => void forEachStation(reconcileTick), hours * 3_600_000);
    console.log(`[lotw] upload verification every ${hours} h`);
  }

  // eQSL confirmations, on a timer.
  //
  // `syncEqslInbox` was written, tested and NEVER CALLED BY ANYTHING — the same shape of
  // defect as the LoTW upload that could not run: reachable only from code that did not
  // exist, so the 7,286 eQSL confirmations in the log all arrived through an ADIF import
  // by hand. Asked as "can we just pull eQSL to confirm contacts?", and the answer was
  // yes, except that nothing did.
  //
  // READ ONLY. This downloads the inbox and matches it; it uploads nothing and posts no
  // card to anybody, which is why it defaults to ON while the eQSL upload defaults to off.
  if (await getBooleanSetting("eqsl.autoSync", true)) {
    const eqslMinutes = Math.max(15, await getNumberSetting("eqsl.syncMinutes", 60));
    let eqslFailures = 0;

    const eqslTick = async () => {
      // No credentials means the operator does not use eQSL. Saying so hourly would be noise.
      if (!(await getEqslCredentials())) return;
      try {
        const r = await syncEqslInbox();
        if (!r.ok) {
          eqslFailures++;
          console.error(`[eqsl] inbox sync failed: ${r.error ?? "no detail"}`);
          if (eqslFailures >= 4) {
            void raiseAlert("eqsl-sync", "eQSL inbox sync is failing", [
              r.error ?? "no detail",
              "",
              `${eqslFailures} attempts in a row have failed. Confirmations are not being downloaded.`,
            ]);
          }
          return;
        }
        if (eqslFailures > 0) {
          void clearAlert("eqsl-sync", "eQSL inbox sync is working again", [
            "Confirmations are downloading normally.",
          ]);
        }
        eqslFailures = 0;
        // Quiet when nothing changed, which is most hours.
        //
        // `unmatched` is reported as "not in this log" rather than as something wrong. On an
        // eQSL login that owns several QTHs the inbox is the whole ACCOUNT's — the records
        // carry no station or QTH field at all — so confirmations for another profile's
        // contacts arrive here every time and match nothing. On this station that is 1,799 of
        // 9,427, and phrasing it as a failure made an hourly log line out of normal
        // behaviour.
        if (r.matched > 0) {
          console.log(
            `[eqsl] ${r.found} confirmation(s): ${r.matched} matched` +
              (r.alreadyKnown > 0 ? `, ${r.alreadyKnown} already known` : "") +
              (r.unmatched > 0 ? `, ${r.unmatched} not in this log` : ""),
          );
        }
      } catch (err) {
        eqslFailures++;
        console.error(`[eqsl] inbox sync threw: ${err instanceof Error ? err.message : err}`);
      }
    };

    // Six minutes after start, offset from the LoTW sync's five. Both fetch a whole
    // history on a station with no marker, and a bridge in a restart loop should not aim
    // two of those at two volunteer-funded services in the same second.
    setTimeout(() => void forEachStation(eqslTick), 6 * 60_000);
    setInterval(() => void forEachStation(eqslTick), eqslMinutes * 60_000);
    console.log(`[eqsl] automatic inbox sync every ${eqslMinutes} min`);
  }

  // Received QSL cards, from the station mailbox.
  //
  // The timer ALWAYS exists and the switch is read on every tick, unlike the jobs above: this
  // one is off by default and will mostly be switched on from the settings page, and "turn it
  // on, then restart the bridge" is a step people miss and then report as the feature not
  // working. Only the interval is read once, at start.
  //
  // READ ONLY against the mailbox. A run that finds nothing new says nothing.
  {
    const inboundMinutes = Math.max(5, await getNumberSetting("qsl.inbound.intervalMinutes", 15));
    let inboundFailures = 0;
    const inboundTick = async () => {
      try {
        const r = await runInboundImport();
        if (!r.ran) return;
        const rep = r.report;
        if (rep?.error) {
          inboundFailures++;
          console.error(`[qsl-in] import failed: ${rep.error}`);
          if (inboundFailures >= 4) {
            void raiseAlert("qsl-inbound", "Importing received QSL cards is failing", [
              rep.error,
              "",
              `${inboundFailures} runs in a row have failed. Received cards are not being imported.`,
            ]);
          }
          return;
        }
        if (inboundFailures > 0) {
          void clearAlert("qsl-inbound", "Importing received QSL cards is working again", [
            "The mailbox is being read normally.",
          ]);
        }
        inboundFailures = 0;
        if (rep && rep.cards + rep.replies + rep.notices + rep.bounces > 0) console.log(`[qsl-in] ${r.summary}`);
      } catch (err) {
        console.error(`[qsl-in] import threw: ${err instanceof Error ? err.message : err}`);
      }
    };
    setTimeout(() => void inboundTick(), 2 * 60_000);
    setInterval(() => void inboundTick(), inboundMinutes * 60_000);
  }

  // Prune the decode log.
  //
  // 42,000 rows a day on a busy band, and nothing used to delete any of them. Hourly
  // rather than on a schedule the operator has to think about, and the first pass is
  // delayed so a restart loop cannot spend all its time deleting.
  const pruneTick = async () => {
    try {
      const days = await getNumberSetting("digital.decodeRetentionDays", 30);
      if (days <= 0) return;
      const r = await pruneDecodes(days);
      if (r.deleted > 0) {
        console.log(
          `[bridge] pruned ${r.deleted.toLocaleString()} decodes older than ${days}d ` +
            `(${r.keptLinked.toLocaleString()} kept — attached to logged contacts)`,
        );
      }
    } catch (err) {
      // Never fatal. Failing to tidy up must not take the radio down.
      console.error(`[bridge] decode prune failed: ${err instanceof Error ? err.message : err}`);
    }
  };
  /** Consecutive failing sweeps per upload service, for the alert threshold. */
  const uploadFailStreak = new Map<string, number>();
  const uploadTick = async () => {
    try {
      const mins = await getNumberSetting("uploads.intervalMinutes", 10);
      if (mins <= 0) return;
      const r = await runUploads();
      if (!r.ran) return;
      for (const s of r.services) {
        if (s.uploaded > 0 || s.duplicates > 0) {
          console.log(
            `[upload] sweep ${s.service}: ${s.uploaded} sent` +
              (s.duplicates ? `, ${s.duplicates} already there` : "") +
              // The remote end's own words, where it gave any. LoTW replies with its own
              // count, and a log line that states ours without theirs is asserting
              // something the service has not confirmed.
              (s.detail ? ` — ${s.detail.slice(0, 160)}` : ""),
          );
        }
        if (s.skipped) console.warn(`[upload] ${s.service} skipped — ${s.skipped}`);

        // Three consecutive failing sweeps is half an hour of a service refusing —
        // a wrong key or an outage, not a blip. One clean sweep resets the count
        // and, if an alert went out, says so.
        if (s.failed > 0 && s.uploaded === 0) {
          const n = (uploadFailStreak.get(s.service) ?? 0) + 1;
          uploadFailStreak.set(s.service, n);
          if (n === 3) {
            void raiseAlert(`uploads-${s.service}`, `${s.service} uploads are failing`, [
              `${s.service} has failed ${n} sweeps in a row (${s.failed} contact(s) refused on the last one).`,
              ...(s.errors.length ? [`Last errors: ${s.errors.slice(0, 3).join(" | ")}`] : []),
              "Contacts stay queued and nothing is lost — check the service's API key in Settings → Logbooks.",
            ]);
          }
        } else if (s.attempted > 0) {
          uploadFailStreak.set(s.service, 0);
          void clearAlert(`uploads-${s.service}`, `${s.service} uploads are working again`, [
            `The last sweep uploaded ${s.uploaded} contact(s) cleanly.`,
          ]);
        }
      }
    } catch (err) {
      console.error(`[upload] sweep failed: ${err instanceof Error ? err.message : err}`);
    }
  };
  {
    const mins = await getNumberSetting("uploads.intervalMinutes", 10);
    if (mins > 0) {
      setTimeout(() => void uploadTick(), 90_000);
      setInterval(() => void uploadTick(), Math.max(1, mins) * 60_000);
    }
  }

  // Ask PSKReporter who heard us.
  //
  // On a timer rather than after each contact, which is what the setting used to
  // promise. A lookup fired the moment a QSO is logged finds nothing: PSKReporter
  // aggregates reports from receivers that upload on their own five-minute cycles, so a
  // report of a transmission we just made does not exist yet. A sweep with a lookback
  // wide enough to cover the gap since the last query catches them once they land.
  //
  // The rate limit lives in collectReceptionReports against a stored timestamp, so this
  // timer cannot become a way to hammer a free service — and neither can a restart loop.
  const pskTick = async () => {
    try {
      if (!(await getBooleanSetting("pskreporter.enabled", false))) return;
      const r = await collectReceptionReports();
      if (!r.ran) {
        // Only worth a line when it is a refusal rather than the rate limit doing its
        // job, which is the ordinary case on a 5-minute timer.
        if (r.skipped && !/until the next query/.test(r.skipped)) {
          console.warn(`[psk] reception reports skipped — ${r.skipped}`);
        }
        return;
      }
      if (r.attached > 0 || r.fetched > 0) {
        console.log(
          `[psk] ${r.fetched} reception report(s): ${r.attached} in a contact` +
            // Not a fault and usually the majority — a CQ nobody answered produced no
            // contact for the report to belong to. Stored anyway; it is still a receiver
            // that heard us, which is what the coverage view is for.
            (r.unattached ? `, ${r.unattached} outside any contact` : "") +
            (r.duplicates ? `, ${r.duplicates} already stored` : "") +
            (r.foreign ? `, ${r.foreign} for another station (unexpected)` : ""),
        );
      }
    } catch (err) {
      console.error(`[psk] reception report sweep failed: ${err instanceof Error ? err.message : err}`);
    }
  };
  setTimeout(() => void pskTick(), 150_000);
  setInterval(() => void pskTick(), MIN_QUERY_INTERVAL_MS);

  // THE FT8 SHOWDOWN SCOREBOARD, for Showdown mode. Read-only polling of the JSON its own
  // page polls, kept in the database so the decodes page can score the week's holdings. The
  // cadence follows the switch - see lib/contest/ft8showdown-tracker.ts.
  startShowdownTracker({
    on: () => getBooleanSetting("sd.enabled", false),
    log: (line) => console.log(line),
  });

  // Poll the gate so the badge is honest without the operator reloading.
  //
  // It is a database setting an admin can change at any moment, and the whole point
  // of showing it is that it reflects reality now rather than at attach time.
  const gateTick = async () => {
    try {
      const on = await transmitArmed();
      const why = on ? null : transmitRefusal();
      if (on !== status.allowTransmit || why !== status.transmitOffReason) {
        // Armed by some other route (Settings, FT-0 release): that is a fresh decision, not the
        // header resume a pending note was waiting for.
        if (on && !status.allowTransmit) disarmRestoreAuto = "off";
        if (!on && tuneOffTimer) void stopFlexTune("transmit turned off");
        status.allowTransmit = on;
        status.transmitOffReason = why;
        console.log(
          `[radio] transmit gate is now ${on ? "ARMED" : `OFF — ${why}`}`,
        );
        broadcast({ kind: "status", status });
      }
    } catch {
      /* a settings read failure is not worth taking the radio down for */
    }
  };
  // Resume the mode that was running before this process stopped.
  //
  // Deliberately after the source is up and the gate has been read once. Three
  // things can stop it, and each is the right answer:
  //
  //   * transmit turned off while we were down — that decision wins
  //   * the run's wall-clock budget already elapsed — the session is over, and
  //     resuming would hand a crash loop an unlimited run
  //   * no mode stored — nothing was running
  const resumeAfterRestart = async () => {
    try {
      const stored = (await getSetting(KEY_AUTO_MODE)) as AutoMode | null;
      if (!stored || stored === "off") return;

      if (!(await transmitArmed())) {
        console.log(
          `[radio] not resuming auto "${stored}": ${transmitGateKey(activeRadio)} is off`,
        );
        return;
      }

      const startedRaw = await getSetting(KEY_AUTO_RUN_STARTED);
      const startedAt = startedRaw ? Date.parse(startedRaw) : NaN;
      const maxRunMinutes = await getNumberSetting("auto.maxRunMinutes", 240);
      if (Number.isFinite(startedAt) && maxRunMinutes > 0) {
        const elapsedMin = (Date.now() - startedAt) / 60_000;
        if (elapsedMin >= maxRunMinutes) {
          console.log(
            `[radio] not resuming auto "${stored}": the run started ${Math.round(elapsedMin)} min ago and the limit is ${maxRunMinutes}`,
          );
          await persistAutoMode("off");
          return;
        }
      }

      const a = activeAuto();
      if (!a) return;
      // Through the automation gate: the dial may have moved to JS8 while the bridge was
      // down (1.197.0's own live test did), and hunt must not resume there.
      gateAutomation(a, automationGate).setMode(stored);
      activeGuards?.beginRun(Number.isFinite(startedAt) ? startedAt : undefined, 0);
      console.log(
        `[radio] resumed auto "${stored}" after restart (run started ${startedRaw || "now"})`,
      );
    } catch (err) {
      console.error(`[radio] auto resume failed: ${err instanceof Error ? err.message : err}`);
    }
  };
  setTimeout(() => void resumeAfterRestart(), 8_000);

  startClockSync(await getNumberSetting("time.syncMinutes", 60));

  void gateTick();
  setInterval(() => void gateTick(), 10_000);

  setTimeout(() => void pruneTick(), 5 * 60_000);
  setInterval(() => void pruneTick(), 60 * 60_000);

  const shutdown = () => {
    console.log("[bridge] shutting down");
    // BYE to the node, so it does not hold the call as still connected.
    void cluster.stop();
    void flushDecodes()
      .then(() => (flexTeardown ?? stopFlex)?.())
      .finally(() => {
        udpSocket?.close();
        // Close the WebSocket server too, and tell the clients why.
        //
        // Without this, `server.close()` waits on the upgraded connections, which
        // never end on their own — so a restart hung until the process was killed,
        // and every browser sat waiting on a socket that would never answer.
        for (const ws of clients) {
          try {
            ws.close(1001, "bridge shutting down");
          } catch {
            /* already gone */
          }
        }
        wss.close();
        server.close(() => process.exit(0));

        // A client that ignores the close frame must not hold the process open.
        setTimeout(() => process.exit(0), 5_000).unref();
      });
  };
  // An unhandled rejection must not take the station off the air.
  //
  // Node exits on one by default, PM2 restarts, and if the cause is a radio that is simply not
  // there — a VPN down, the rig switched off — the same rejection happens again immediately.
  // That is a crash loop with a healthy-looking log: 187 restarts in an evening, each one
  // announcing that it was carrying on without a radio. The specific bug is fixed (see
  // icom-source's `connected.catch`), but the shape of it will recur, because this process is
  // mostly promises attached to hardware that comes and goes.
  //
  // Logged loudly and in full rather than swallowed. A supervisor that hides faults is worse
  // than one that dies; a supervisor that dies because a radio is unplugged is worse than both.
  process.on("unhandledRejection", (reason) => {
    console.error(
      "[bridge] UNHANDLED REJECTION — staying up rather than crash-looping. This is a bug; " +
        "the stack below is where to start.",
    );
    console.error(reason instanceof Error ? (reason.stack ?? reason.message) : reason);
  });

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error("[bridge] failed to start:", err);
  process.exit(1);
});
