// A DJ session: takes over the song that's playing, keeps sets coming in the same sound until asked for
// something else, has every track loaded and analysed before it's needed, plans and schedules each
// transition and talk break, and follows what you do with TIDAL's own controls.
import type { Analysis } from "./audio/analysis";
import { within } from "./audio/source";
import { closeAnyMixer, Mixer, type Clip, type Deck, type Loaded, type MashFit, type MashSide } from "./audio/mixer";
import { everyHeard, hasLead, heardIn, known, meet, sung, SUNG, wayRound, type Heard } from "./audio/meet";
import { HOOK_BEATS, hookLines, planHook, planNow, planTransition, type MashWay, type Mixing, type Move, type Plan, type Recent, type Style } from "./audio/plan";
import { BAL_LAP, BAL_PARTS_MARGIN, BAL_PIECE, BAL_VOICE_MARGIN, cardThere, prepareParts, prepareSeparator, separate, separatorProgress, STEM_MARGIN, STEM_PIECE, takeApart } from "./audio/stems";
import {
  anchorFromSegment,
  anchorFromTrack,
  continueSegment,
  ensureTracks,
  findTrack,
  initBrain,
  keyOf,
  lastSessionAt,
  markPlayed,
  markSession,
  mashupCandidates,
  warmMashup,
  nextSegment,
  request as brainRequest,
  sessionCount,
  tasteNotes,
  trackFacts,
  trackInfo,
  type Anchor,
  type Segment,
  type Track,
} from "./brain";
import { persona, settings } from "./config";
import { log, notify, warn } from "./log";
import { lineFor, mashupLine, stockLines, type Context, type GenericKind, type Here, type Moment } from "./talk/script";
import { prepareStock, reread, speak, stockLine, voiceState } from "./talk/voice";
import { dropOwnUpcoming, playTrackAt, TidalLink } from "./tidal";
import { nativeReady } from "./access";
import { later } from "./later";
import { bestVersionWithin, indexOfTrack, lookAhead, playsBest, realMaxOn, sameTrack, versionAmong } from "./versions";

// ------------------ STATUS (for the UI) ------------------
export type StageDeck = {
  id: string;
  track: Track;
  /** The set it belongs to */
  set: string;
  deck: string;
  started: boolean;
  /** Where in the track it is (s), and how fast it plays (1: its own tempo) */
  pos: number;
  rate: number;
  /** Mixer time → track position, in pieces (see Deck in mixer.ts) */
  map: { t: number; pos: number; rate: number }[];
  startsAt?: number;
  /** An incoming track: when it takes over (mixer clock) */
  swap?: number;
  duration: number;
  analysed: boolean;
  bpm: number;
  /** Seconds per beat, and where one falls (s into the track) */
  period: number;
  phase: number;
  bars: number[];
  barEnergy: number[];
  introEnd: number;
  outroStart: number;
  key?: { tonic: number; mode: "major" | "minor"; conf: number };
  gain: number;
};
export type Stage = {
  /** The mixer's clock at what is heard right now */
  now: number;
  follow: boolean;
  current?: StageDeck;
  /** The one before the current one, while it is still heard */
  outgoing?: StageDeck;
  incoming?: StageDeck;
  upcoming: { track: Track; set: string; first: boolean; ready: boolean }[];
  /**
   * The transition that is planned and not scheduled yet, as it is expected to go, with the track it goes into. (One
   * is scheduled only a few seconds ahead, see arm, and Status.transition is the scheduled one: the full-screen view
   * puts the two tracks side by side well before that.)
   */
  planned?: { transition: CoverTransition; deck: StageDeck };
  /** With no song in the mixer: the one that is being picked up, or that TIDAL is on (paused, or left to TIDAL's own player) */
  idle?: { id: string; track?: Track; playing: boolean };
  mashUntil: number;
  mashing: boolean;
};
export type Status = {
  phase: "off" | "starting" | "playing" | "stopping";
  /** follow: transitions only (TIDAL's own queue, mixed); dj: the full DJ */
  mode?: "dj" | "follow";
  /** The DJ is speaking right now */
  talking: boolean;
  caption?: string;
  /** When the line in the caption is said, on the mixer's clock: from its first sound to its last (see mixerClock) */
  captionSpan?: { start: number; end: number };
  /** The set that's playing */
  segment?: string;
  /** Something the DJ is busy with ("Picking music") */
  busy?: string;
  /** The track that is about, when it is about one (a song being tried for a mashup, the one it is put together with) */
  busyTrack?: string;
  /** A short message for the panel ("Couldn't find anything for that") */
  note?: string;
  /** The transition that's scheduled or under way (the cover art follows it) */
  transition?: CoverTransition;
};
/** Times are on the mixer's clock, in seconds (see mixerClock) */
export type CoverTransition = {
  seq: number;
  fromId: string;
  toId: string;
  kind: "blend" | "drop" | "fade" | "cut" | "mashup";
  /** A mashup: the two songs, to be shown together while it lasts, and when the incoming song starts taking over altogether */
  songs?: { a: string; b: string; artistA: string; artistB: string };
  mid?: number;
  start: number;
  /** The big moment: the bass changes hands (blend) or the new track lands (drop, cut) */
  swap: number;
  end: number;
  /** Seconds per beat, when the transition is on a beat */
  beat?: number;
  /** What the DJ does in it, for the full-screen view's breakdown (times on the mixer's clock) */
  detail?: TransitionDetail;
};
export type TransitionDetail = {
  /** Each track's own tempo */
  bpmA: number;
  bpmB: number;
  /** The incoming track's tempo while the two play together (its own times this), and how it goes back to its own afterwards: from `glideAt`, over `glide` seconds */
  speed?: number;
  glide?: number;
  glideAt?: number;
  /** A blend: how many beats, when the bass changes hands, and how the two cross */
  beats?: number;
  bassAt?: number;
  /** ...or, for a fade, how the outgoing track leaves (see Style in plan.ts) */
  style?: Style;
  /** When the incoming track is all the way up, when the outgoing one starts to leave, and when it is gone */
  inUntil?: number;
  outFrom?: number;
  outEnd?: number;
  /** How the incoming track's drums were lined up */
  nudgeMs?: number;
  beatShift?: number;
  /** A drop: how the outgoing track leaves */
  move?: Move;
  /** A mashup: what goes over what (see Plan.way), how many bars, and whether each sings */
  way?: MashWay;
  bars1?: number;
  bars2?: number;
  sings?: { a?: boolean; b?: boolean };
  keyA?: { tonic: number; mode: "major" | "minor" };
  keyB?: { tonic: number; mode: "major" | "minor" };
  /** A mashup: how the other song was made to fit (its tempo times `speed`, moved `semitones`), how well its notes fit
   * this song's bass (-1 to 1), how well the drums agree, and by how many beats it was moved for them */
  mash?: { speed: number; semitones: number; /** ...of which by its singer alone, the song staying where it is (cents) */ voice?: number; fit: number; /** how alike the notes the two are made of are (-1 to 1) */ notes?: number; rhythm: number; shift: number };
  /** A voice mashup: whose band plays when it starts (a: the playing song's, under the other's singer; b: the other way round) */
  bed?: "a" | "b";
};
/** Whether what the DJ is busy with is looking for music (the full-screen view flicks through records while it does) */
export const lookingForMusic = (busy: string | undefined) =>
  !!busy && /^(Picking music|Switching it up|Finding that|Looking for a song|Trying it with|Asking TIDAL's AI|TIDAL's AI is|Reading what it picked|Choosing where to start)/.test(busy);
let transitionSeq = 0;
/** The tools the last transitions used, newest first, so the next ones take others (see plan.ts) */
const recent: Required<Recent> = { moves: [], blends: [], fades: [] };
const used = <T>(list: T[], tool: T) => {
  list.unshift(tool);
  list.length = Math.min(list.length, 4);
};
let status: Status = { phase: "off", talking: false };
const listeners = new Set<(s: Status) => void>();
export const getStatus = () => status;
/**
 * The singer and the rest of the playing song, percent of what they are, and of the rest its drums, its bass and
 * what else there is, percent of the music's level (see VOCALS AND MUSIC in the session)
 */
export type BalanceName = "vocals" | "music" | "drums" | "bass" | "other";
const balance: Record<BalanceName, number> = { vocals: 100, music: 100, drums: 100, bass: 100, other: 100 };
/** Until when the song is taken apart although every instrument is as it is (the instrument sliders are open: one may be moved any moment) */
let balanceWarmUntil = 0;
const balanceWarm = () => Date.now() < balanceWarmUntil;
/** Whether the instruments are (or may be) at levels of their own: the song is then taken apart, not just its voice taken out */
const balanceApart = () => balance.drums !== 100 || balance.bass !== 100 || balance.other !== 100;
/** Why a song can't be taken apart on this computer, once that has been found out (no graphics card and a 32-bit TIDAL: see stems.page.js) */
let balanceUnable: string | undefined;
const balanceOn = () => balance.vocals !== 100 || balance.music !== 100 || balanceApart() || balanceWarm();
export const onStatus = (fn: (s: Status) => void) => {
  listeners.add(fn);
  return () => void listeners.delete(fn);
};
const setStatus = (patch: Partial<Status>) => {
  // (a track goes with the words it was given with, and no further)
  if ("busy" in patch && !("busyTrack" in patch)) patch = { ...patch, busyTrack: undefined };
  status = { ...status, ...patch };
  for (const fn of listeners) {
    try {
      fn(status);
    } catch {}
  }
};

// ------------------ TYPES ------------------
type Talk = {
  type: Moment["type"];
  text: string;
  clip: Promise<Clip | null>;
  ready?: Clip | null;
  /** A song's own introduction: the track it was written to follow */
  after?: string;
  /** Whether there is still a moment to say it at: a line that has none left by the time its turn comes isn't made */
  wanted?: () => boolean;
};
type Item = {
  track: Track;
  /**
   * The track as it was picked, when `track` is the best version of it (see versions.ts): `track` is what is
   * loaded, mixed and put in TIDAL's queue, this is what the DJ talks about and goes by
   */
  from?: Track;
  /** The version picked stays (the best version of it wouldn't load) */
  keep?: true;
  segment: Segment;
  /** First track of its set: the DJ talks before it */
  first: boolean;
  talk?: Talk;
  loading?: Promise<unknown>;
  ready?: Loaded;
  failed?: boolean;
};
type Playing = { item: Item; deck: Deck };
type Pending = Playing & { swap: number };
// What a session needs to know to pick up a mixer that played on while TIDAL's page was away (it died,
// or was reloaded: see CARRIED OVER in mixer.native.ts). Kept there, in step, for as long as music plays.
type SegmentNote = { kind: Segment["kind"]; key: string; title: string };
type Carry = {
  v: 1;
  mode: "dj" | "follow";
  current: { id: string; deck: string; segment: SegmentNote };
  /** A transition that is scheduled: the track coming in, and when it takes over (on the mixer's clock) */
  pending?: { id: string; deck: string; swap: number; segment: SegmentNote };
  upcoming: { id: string; segment: SegmentNote; first: boolean }[];
  mashUntil: number;
};
/** What the mixer says of a transition it has scheduled (see Mixer.transition) */
/** A track as its voice and the rest, piece by piece: piece i of it is STEM_PIECE samples from `base` + i pieces on */
type Stems = { name: string; what: { id?: string; key?: string }; base: number; band: boolean; voice: Map<number, number[]>; level: Map<number, number[]>; making: Map<number, Promise<number[]>> };
type Scheduled = { swap: number; end: number; bStart: number; bassBeat?: number; first?: number; mid?: number; nudgeMs?: number; beatShift?: number; move?: Move; style?: Style; said?: string };
type Prep = { forId: string; fromId: string; plan?: Plan; stretchKey?: string; working?: boolean; /** The DJ introduces the incoming set over this transition */ voice?: boolean; /** A mashup: what it was matched on */ mash?: TransitionDetail["mash"]; /** It is left by its singer (see sungOut) */ sung?: boolean };

const TICK_MS = 200;
/** How far TIDAL's own position (and with it the lyrics) may be from the sound before it is put right, seconds */
const SYNC_SLACK = 0.11;
/** ...and while TIDAL's window can't be seen (nobody is reading lyrics or looking at the progress bar): only roughly */
const SYNC_SLACK_UNSEEN = 1.5;
/**
 * The soonest TIDAL is moved again after having been moved, ms, and the longest that grows to. Moving it stalls
 * its player for an instant (it stops, fills up again and starts), and how long that takes varies, the more so
 * while something else keeps the computer busy (a game): then TIDAL landed outside the tenth of a second every
 * time, and was moved again every three seconds for as long as the song lasted. So every move doubles the wait
 * for the next one, and it goes back to the shortest once TIDAL has stayed in place for ten seconds.
 */
const SEEK_WAIT_MS = 2500;
const SEEK_WAIT_MAX_MS = 60000;
/**
 * Whether two tracks make a mashup worth hearing, from what was measured (see mashMatch in mixer.page.js),
 * and how good a one. A song the DJ picks itself has to pass on both counts:
 *   in key: the two are made of the same notes where they meet, over the build and around the line it
 *     lands on, with the singer moved to where the match says (`notes`: the same key or its relative is
 *     0.8 in the middle, a fifth apart 0.6), in no other key nearly as much (a pair whose right key is
 *     out of the singer's reach shows up here: the best it can be given is worse than what it would
 *     need), and without too many of either's notes outside the other's scale (a song in a minor key
 *     over one in the major key on the same note shares its root and fifth, and grates on its third).
 *     Measured over the 112 pairs that 26 dance tracks make within reach of each other's tempo: 33 of
 *     the 40 in the same key or its relative pass, 9 of the 53 a fifth apart, and none of those two
 *     steps apart;
 *   on the beat: both tracks have their grid on their kick drum, to the millisecond (see refineKick in
 *     dsp.js), or, failing that, the two songs' drums could be read against each other in at least two
 *     of the places looked at, with readings that agree.
 * `again`: the pair has passed once and is measured a second time, on the stretch it will really play:
 *   there it only has to hold up, a little under the bar it cleared (or a pair right at the bar would
 *   pass and fail by turns).
 * How good a one: the notes, how far they stand out from any other key, and where it lands (the other
 * song's drop on this song's own is the best there is; on a phrase line, where its bass was there all
 * along, the least).
 */
const MASH_GREAT = 0.62;
const mashVerdict = (f: MashFit, again = false): { ok: boolean; quality: number; why?: "notes" | "drums" } => {
  const clamp = (v: number) => Math.max(0, Math.min(1, v));
  const apart = f.notes - f.notesElsewhere;
  const slack = again ? 0.04 : 0;
  const inKey = f.notes >= 0.65 - slack && apart >= 0.1 - slack && Math.max(f.outside[0], f.outside[1]) <= 0.33 + slack;
  const onBeat = f.locked[0] >= 2;
  const landing = 0.5 * (f.at.a === "drop" ? 1 : f.at.a === "section" ? 0.6 : f.at.a === "phrase" ? 0.35 : 0) + 0.5 * (f.at.b === "drop" ? clamp(f.at.lift / 12) : 0.3);
  const quality = 0.45 * clamp((f.notes - 0.5) / 0.4) + 0.2 * clamp(apart / 0.4) + 0.25 * landing + 0.1 * clamp(f.rhythm / 0.4) - 0.03 * Math.abs(f.semitones) - 6 * Math.abs(f.joins);
  return { ok: inKey && onBeat, quality, why: !inKey ? "notes" : !onBeat ? "drums" : undefined };
};
/**
 * A track's beat as a mashup needs it: one tempo, a bar line, which bars start a phrase, and up to where
 * that holds. Where the track keeps one grid from start to end, that is it. A grid that is nearly that
 * (the same bar the DJ's blends go by: beats within 30 ms of it, more than half of them on it) will do
 * as well: a mashup has where the two songs' drums really hit measured on the audio, in several
 * places, and a pair whose drums can't be read against each other is turned down (see mashVerdict).
 * Failing that (a free intro, a break out of time), it is the longest run of the track's bars, from
 * `from` on, that a straight line goes through: the beat only has to hold for as long as the mashup
 * lasts. Before, anything short of the perfect grid simply "had no steady beat", which was one in
 * six of the songs tried, and now and then the one that was playing.
 */
export const mashGrid = (an: Analysis, from = 0): { period: number; bar0: number; phrase: number; last: number; /** it is the track's own grid, put on its kick drum (see refineKick in dsp.js) */ kick: boolean } | undefined => {
  if (an.steady && an.grid) return { period: an.grid.period, bar0: an.bars[0] ?? an.firstBeat, phrase: an.phrasePhase, last: an.lastSound, kick: !!an.grid.onKick };
  const bars = an.bars;
  const g = an.grid;
  if (g && g.resid < 0.03 && g.inlierShare > 0.5 && bars.length) return { period: g.period, bar0: g.phase + Math.round((bars[0] - g.phase) / g.period) * g.period, phrase: an.phrasePhase, last: an.lastSound, kick: !!g.onKick };
  // (bars are read off the tracked beats, to a fortieth of a second each: a line through a run of them is far finer)
  const TOL = 0.016;
  const fit = (m0: number, m1: number) => {
    const n = m1 - m0;
    let sx = 0;
    let sy = 0;
    let sxx = 0;
    let sxy = 0;
    for (let m = m0; m < m1; m++) {
      const x = m - m0;
      sx += x;
      sy += bars[m];
      sxx += x * x;
      sxy += x * bars[m];
    }
    const slope = (n * sxy - sx * sy) / (n * sxx - sx * sx);
    const at = (sy - slope * sx) / n;
    let sq = 0;
    let worst = 0;
    for (let m = m0; m < m1; m++) {
      const d = Math.abs(bars[m] - at - slope * (m - m0));
      sq += d * d;
      if (d > worst) worst = d;
    }
    return { slope, at, rms: Math.sqrt(sq / n), worst };
  };
  const holds = (f: { rms: number; worst: number }) => f.rms <= TOL && f.worst <= 0.045;
  let best: { m0: number; m1: number; slope: number; at: number } | undefined;
  let m0 = Math.max(
    0,
    bars.findIndex((t) => t >= from - 0.01),
  );
  while (m0 + 24 <= bars.length) {
    let m1 = m0 + 16;
    let f = fit(m0, m1);
    if (!holds(f)) {
      m0 += 4;
      continue;
    }
    while (m1 < bars.length) {
      const longer = fit(m0, m1 + 1);
      if (!holds(longer)) break;
      f = longer;
      m1++;
    }
    if (!best || m1 - m0 > best.m1 - best.m0) best = { m0, m1, slope: f.slope, at: f.at };
    m0 = m1;
  }
  if (!best || best.m1 - best.m0 < 40 || !(best.slope > 0.8 && best.slope < 8)) return undefined;
  // (a line through the tracked beats: never put on the kick, so the two songs' drums are read against each other)
  return { period: best.slope / 4, bar0: best.at, phrase: (((an.phrasePhase - best.m0) % 4) + 4) % 4, last: Math.min(an.lastSound, best.at + best.slope * (best.m1 - best.m0)), kick: false };
};

/** For a song that was asked for by name and holds no beat of its own (see mashGrid): the nearest thing to one, its tempo from its first beat on, or `beat` where it has no tempo either */
const anyGrid = (an: Analysis, beat = 0.5): NonNullable<ReturnType<typeof mashGrid>> => {
  const period = an.grid?.period ?? (an.bpm > 30 ? 60 / an.bpm : beat);
  return { period, bar0: an.bars[0] ?? an.firstBeat ?? 0, phrase: an.phrasePhase || 0, last: an.lastSound, kick: false };
};

const tenths = (voice: number[]) => voice.map((v) => Math.min(9, Math.round(v * 10))).join("");
// (The other song is left with its own ending to play, not joined so late that it is nearly over)
// (...and with its beat read at double or half time where that is what brings it within reach of
// this one's: a voice at 87 over drum and bass at 174. Its bars are then half or twice as long,
// and its phrases start on other ones)
const otherSide = (an: Analysis, g: NonNullable<ReturnType<typeof mashGrid>>, beat: number): MashSide => {
  const s: MashSide = { period: g.period, bar0: g.bar0, phrase: g.phrase, body: Math.max(an.introEnd, g.bar0), from: 0, last: Math.min(g.last, an.outroStart + 4 * g.period), sections: an.sections ?? [], kick: g.kick };
  const fold = Math.round(Math.log2(s.period / beat));
  if (fold === 1) return { ...s, period: s.period / 2, phrase: 2 * s.phrase, every: 8 };
  if (fold === -1) return { ...s, period: s.period * 2, bar0: s.bar0 + (s.phrase % 2) * 4 * s.period, phrase: (s.phrase - (s.phrase % 2)) / 2, every: 2 };
  return s;
};
/** About how many seconds the search for the other song takes (see mashLead for what comes after it) */
const MASH_LEAD = 30;
/**
 * How long the vocal separator takes over one piece (see STEM_PIECE), seconds: the average of the last
 * thirty or so, as measured (2.5 s before a mashup starts and 3.3 s while it plays, on the machine this
 * was written on: the average is what the planning needs, the last one would have it wait too long)
 */
let pieceSeconds = 3.2;
let piecesTimed = 4;
/** ...and how much longer than that each piece is allowed to take, when working out how soon a mashup can start */
const PIECE_SLACK = 1.1;
/**
 * How long it is from a mashup being set to the soonest its build can start (bars of `bar` seconds): the other song
 * brought to this one's tempo, two pieces of its voice to hear whether it sings, and then a head start for the pieces of
 * a build of up to thirty-two bars, the line it lands on and up to sixteen more (both songs' pieces: two for every piece of time that
 * plays) that is just enough for them to be made before each is heard. Where the separator is faster than the music
 * (a graphics card: under a second for 5.6 s of both songs), that is the first pieces and one in hand: ten seconds or so
 * in all. Where it is slower (a processor), the head start grows to cover the whole of it: most of a minute.
 * (It used to wait for every piece to be made one after the other before the build could start: twenty seconds
 * and more of waiting on a graphics card, for pieces that would have been made in time while it played.)
 */
const mashLead = (bar: number) => {
  const per = pieceSeconds * PIECE_SLACK;
  const span = STEM_PIECE / 44100;
  // (piece k of each song is needed (k - 1) pieces of time after the start, and is made after 2k pieces of work)
  const behind = (bars: number) => {
    const n = Math.ceil(((bars * bar + 1) * 44100) / STEM_PIECE) + 1;
    return Math.max(2 * per, 2 * n * per - (n - 1) * span);
  };
  // (Where the separator is slower than the music, the head start for all of a long mashup is two minutes of nothing
  // happening. So there it is that of a build of sixteen bars; a longer one is made where this song's pieces, which are
  // made from the moment a mashup is asked for, turn out to be there for it: see `affordable`)
  return 6 + 2 * per + Math.min(behind(49), Math.max(20, behind(17))) + 2 * per;
};
/** Two voices are taken out slower than they are heard */
const behindMusic = () => 2 * pieceSeconds * PIECE_SLACK > STEM_PIECE / 44100;
/** Where a separator starts from: what its first piece took on the graphics card, or what one usually takes on a processor. Measured from then on */
const paceFrom = (engine: { backend?: string; run?: number }) => {
  if (piecesTimed > 4) return;
  if (engine.backend === "webgpu") pieceSeconds = Math.max(0.6, (engine.run ?? 1000) / 1000 + 0.35);
  // (this many pieces' worth of trust in that)
  piecesTimed = 5;
};
/** There is a graphics card to take voices out on (asked now and then, answered here; see cardThere) */
let cardKnown = false;
let cardAskedAt = 0;
/** ...and it is quick at it: a second or so a piece, so whatever else runs on the computer hardly notices */
const quickCard = () => {
  if (!cardKnown && Date.now() - cardAskedAt > 10_000) {
    cardAskedAt = Date.now();
    void cardThere().then((there) => (cardKnown = there));
  }
  return cardKnown && piecesTimed > 4 && pieceSeconds < 1.5;
};
const describeFit = (f: MashFit) =>
  f.ok
    ? `lands on its ${f.at.a === "half" ? "half phrase" : f.at.a} at ${f.landA.toFixed(1)}s with the other's ${f.at.b} at ${f.landB.toFixed(1)}s (bass up ${f.at.lift} dB${f.at.sung === undefined ? "" : `; ${Math.round(f.at.sung * 100)}% of its build sung`}), a build of ${f.bars1} bars${f.bars2 ? ` and ${f.bars2} to ride on` : ""}, same notes ${f.notes.toFixed(2)} (the build alone ${f.notesBuild.toFixed(2)}; any other key at best ${f.notesElsewhere.toFixed(2)}; outside the other's scale ${f.outside.map((v) => v.toFixed(2)).join("/")}), on each other's bass ${f.fit.toFixed(2)} (${f.halves.map((v) => v.toFixed(2)).join("/")}; other keys' middle ${f.median.toFixed(2)}, beats ${f.beaten} of 11), drums ${f.rhythm.toFixed(2)} (${f.onKicks ? "both grids on their kicks" : `read in ${f.locked[0]} of ${f.locked[1]} places`}), ${f.tempo.map((v) => v.toFixed(2)).join(" vs ")} BPM, tuned ${f.tuning.join(" vs ")} cents (clarity ${f.clarity.join("/")}), ${f.semitones} semitones${f.voice ? ` (the singer alone, ${f.voice} cents)` : ""}, joins ${(f.joins * 100).toFixed(1)}%, off ${f.off.toFixed(0)} cents${f.onKicks ? "" : `, drum lags ${f.lags.join("/") || "none"} ms`}, took ${f.ms?.join(" + ") ?? "?"} ms`
    : `no (${f.why}): ${f.tempo?.map((v) => v.toFixed(2)).join(" vs ")} BPM, tuned ${f.tuning?.join(" vs ")} cents`;
/** The "set" every track belongs to in transitions-only mode */
const FOLLOW_SEGMENT: Segment = { kind: "more", key: "queue", title: "Transitions only", tracks: [], facts: {} };
const ARM_LEAD = 5;
/** How long a track's load waits for the best version of it to be known (ms): it is looked for from the moment its set is picked */
const BEST_WAIT = 4000;
/** The track as the DJ picked it (see Item.from) */
const picked = (i: Item) => i.from ?? i.track;

const context = (link: TidalLink, here?: Here): Context => ({
  name: link.firstName(),
  tone: persona().tone,
  less: settings.commentary === "less" || settings.commentary === "off",
  dj: persona().name,
  here: { ...here, taste: tasteNotes() },
});
/** The DJ introduces sets (and says why it picked them) */
const talksSets = () => settings.commentary === "full" || settings.commentary === "every";
/** ...and every song on its own as well, like a radio presenter */
const everySong = () => settings.commentary === "every";
const LOUDNESS = { off: 0, less: 1, full: 2, every: 3 };
/**
 * Whether a line of this kind may be said, as the setting is now: asked when a line is made and again when its turn
 * comes. With "less chatter" that is a hello and a goodbye and nothing else, whatever was asked for. (An answer to a
 * request was said all the same, and so was every line made before the setting was turned down: "on less chatter it still chats")
 */
const maySay = (type: Moment["type"] | "mash") => {
  const level = LOUDNESS[settings.commentary] ?? 2;
  return type === "open" || type === "signoff" ? level >= 1 : type === "track" ? level >= 3 : level >= 2;
};

/** The line for a moment (a set's introduction gets what is known about its first song to talk about) */
const lineOf = (m: Moment, link: TidalLink, here?: Here) => {
  if ("segment" in m && !m.facts && m.segment.tracks[0]) m.facts = trackFacts(m.segment.tracks[0]);
  return lineFor(m, context(link, here));
};
const makeTalk = (m: Moment, link: TidalLink, urgent: boolean, here?: Here): Talk => {
  const text = lineOf(m, link, here);
  const talk: Talk = { type: m.type, text, clip: speak(text, urgent, () => talk.wanted?.() ?? true) };
  talk.clip
    .then((c) => {
      talk.ready = c;
      // (read by the stand-in while the online voice was down: by the online voice after all, if it is back before the line is said)
      if (c) void reread(c, text, () => talk.wanted?.() ?? true).then((better) => better && (talk.ready = better));
    })
    .catch(() => (talk.ready = null));
  return talk;
};

// ------------------ SESSION ------------------
class Session {
  readonly mixer = new Mixer();
  private readonly link: TidalLink;
  private timer?: ReturnType<typeof setInterval>;
  private planned: Segment[] = []; // every set so far, including queued ones
  private items: Item[] = []; // upcoming, next first
  private known = new Map<string, Item>(); // every track of this session
  private current?: Playing;
  /** The track that was playing before the current one, while it may still be heard (going out of a mix, or under a mashup) */
  private outgoing?: Playing;
  private pending?: Pending;
  private prep?: Prep;
  /** Start the next item as soon as it has loaded (optionally around a line being spoken) */
  private awaiting?: { voiceStart?: number; voiceEnd?: number };
  /** The song left on, low, under a line the DJ says between two songs (see talkBetween), and what takes it (and anything else still on) away */
  private bed?: Deck;
  private leaving?: ReturnType<typeof setTimeout>;
  /** After the DJ button or a request: mix the next track in on the next bar line rather than at the current track's end */
  private immediate = false;
  private immediateTries = 0;
  /** A set's introduction that wasn't ready when its transition was scheduled: spoken as soon as it is, while the transition lasts */
  private lateVoice?: { item: Item; until: number };
  private alt?: { segment: Segment; talk?: Talk; building?: boolean };
  /** The sound the DJ stays with until asked for something else */
  private anchor?: Anchor;
  private fetching = false;
  private opening = true;
  /** For the DJ to talk about: when this session began, how many songs it has played, and how things stood when it began */
  private readonly began = Date.now();
  private songs = 0;
  private readonly before = { sessions: sessionCount(), sinceLast: lastSessionAt() ? Date.now() - lastSessionAt() : undefined };
  private here(next?: Item): Here {
    const place = next ? { index: next.segment.tracks.indexOf(picked(next)), of: next.segment.tracks.length } : undefined;
    return { ...this.before, minutes: (Date.now() - this.began) / 60e3, songs: this.songs, place: place && place.index >= 0 ? place : undefined };
  }
  private greeted = false;
  stopped = false;
  private lastTid?: string;
  private nextSeekAt = 0;
  private seekCheckAt = 0;
  private seekLead = 0.15;
  private offCount = 0;
  private inPlaceCount = 0;
  private seekWait = SEEK_WAIT_MS;
  private wasUnseen = false;
  private justMoved = false;
  private pausedAt = 0;
  private talkUntil = 0;
  /** What the DJ said last (until talkUntil) */
  private saying = "";
  private captionTimer?: ReturnType<typeof setTimeout>;
  private starvedSince = 0;
  /** When a switch/request started: further ones wait until its first track is playing */
  private cutting = 0;
  /** A mashup is being put together */
  private mashing = false;
  /** A mashup was asked for with too little of the song left: it is waiting for the next one */
  private mashNext = false;
  /** The mashup last put together, as a share code has it (see shareCode): the song, where in it it was asked for, the other song, and whether it was turned round */
  shareMash?: { a: string; at: number; b: string; flipped: boolean };
  /** This session was started by asking for a mashup */
  forMashup = false;
  /** Until when (on the mixer's clock) a mashup is playing out: nothing else is started over it */
  private mashUntil = 0;
  /** A mashup's voices are being taken out (see mashup): nothing else that is heavy on the processor is started meanwhile */
  private piecing = false;
  private failures = 0;

  // Everything that touches the mixer runs one at a time, in order: the loop, and whatever you do meanwhile
  /** Transitions only: what to play is TIDAL's business (its queue, whatever you put on); this only mixes it */
  readonly follow: boolean;
  private picking = false;
  private queueBusy = false;
  /** Tracks that couldn't be picked up just now: not tried again until the time given */
  private avoid = new Map<string, number>();

  private chain: Promise<unknown> = Promise.resolve();
  private run<T>(fn: () => Promise<T> | T): Promise<T | undefined> {
    const job = this.chain.then(() => (this.stopped ? undefined : fn()));
    this.chain = job.catch((err) => warn("DJ error", err));
    return job as Promise<T | undefined>;
  }

  constructor(follow = false) {
    this.follow = follow;
    this.link = new TidalLink({
      seek: (t) => void this.run(() => this.onSeek(t)),
      playing: (p) => this.onPlaying(p),
      volume: (v, muted) => this.onVolume(v, muted),
    });
  }

  // ------------------ OUTPUT DEVICE ------------------
  /** The device the mixer was last set to play out of ("" the system's default), see syncOutput */
  private outKey?: string;
  private outBusy = false;
  /** When the mixer's connection to the device is to be opened afresh (after TIDAL's player has let go of it) */
  private reopenAt = 0;
  private toldExclusive = false;
  /** The voice's volume from the settings */
  applyVoiceVolume() {
    return this.mixer.setVoiceVolume(settings.voiceVolume ?? 100).catch(() => {});
  }
  // ------------------ VOCALS AND MUSIC ------------------
  // The singer and the rest of the song at levels of their own (the small sliders by the full screen's volume: see
  // VOCALS AND MUSIC in mixer.page.js), and with the arrow next to them the rest one instrument at a time: drums, bass
  // and what else there is. The mixer says which piece of what is playing it wants parts of next, and those are taken
  // out: a few pieces ahead of where the song is, for as long as a slider is off its top. For the singer alone that is
  // the vocal separator's work (as in a mashup); with the instruments the whole song is taken apart by a network of
  // its own (see stems.js), two pieces at a time. That one is kept at it for a while once the instrument sliders have
  // been opened, whatever they say, so that the first move of one is heard at once.
  private balancing = false;
  private balanceWarmed = false;
  applyBalance() {
    const m = balance.music / 100;
    this.balanceWarmed = balanceWarm();
    void this.mixer.setBalance({ vocals: balance.vocals / 100, drums: (m * balance.drums) / 100, bass: (m * balance.bass) / 100, other: (m * balance.other) / 100 }, this.balanceWarmed ? ["v", "d", "b"] : []);
    if (balanceOn()) void this.balanceLoop();
  }
  private async balanceLoop() {
    if (this.balancing) return;
    this.balancing = true;
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const tag = `bal${Date.now().toString(36)}`;
    let jobs = 0;
    let fails = 0;
    let told = false;
    let toldApart = false;
    let toldSpeed = false;
    try {
      while (!this.stopped && !this.mixer.gone && (balanceOn() || this.balanceWarmed)) {
        // (the while the instruments were kept ready for is over: the mixer is told)
        if (this.balanceWarmed !== balanceWarm()) {
          this.applyBalance();
          continue;
        }
        if (!this.mixer.running) {
          await wait(500);
          continue;
        }
        try {
          const { want } = await this.mixer.balWant();
          if (!want) {
            await wait(400);
            continue;
          }
          const job = `${tag}j${jobs++}`;
          if (want.parts.some((p) => p !== "v")) {
            // The song taken apart: `count` pieces at once, with their laps, and beyond those what the network is given to hear what is around them
            const engine = await prepareParts();
            if (engine.unable) {
              // (nothing to be done about it here: the instruments go back to where they were and their arrow goes)
              balanceUnable = engine.unable;
              balance.drums = balance.bass = balance.other = 100;
              balanceWarmUntil = 0;
              warn(`The instrument sliders can't work on this computer: ${engine.unable}`);
              notify("DJ: the drums, bass and other sliders need a graphics card they can use (and \"Use the graphics card for mashups\" on, in the settings). Vocals and music still work");
              this.applyBalance();
              continue;
            }
            if (!toldApart) {
              toldApart = true;
              log(`Instrument sliders (drums ${balance.drums}%, bass ${balance.bass}%, the rest ${balance.other}%): what plays is taken apart, ${engine.backend === "webgpu" ? "on the graphics card" : `${engine.threads} threads of the processor at it`}`);
            }
            const span = want.count * BAL_PIECE;
            const out = await this.mixer.stemOut(job, { id: want.id }, want.from - BAL_PARTS_MARGIN, want.from + span + BAL_PARTS_MARGIN);
            const head = want.from - out.from;
            const pre = Math.min(BAL_LAP, head);
            const took = await takeApart(job, head - pre, Math.min(out.samples - (head - pre), pre + span + BAL_LAP));
            await this.mixer.balGive(job, want.id, want.index, want.count, pre, ["d", "b", "v"]);
            if (!toldSpeed) {
              toldSpeed = true;
              log(`...${took.seconds.toFixed(1)} s of it in ${(took.ms / 1000).toFixed(1)} s${took.net ? ` (the network ${(took.net / 1000).toFixed(1)} s)` : ""}`);
            }
          } else {
            const engine = await prepareSeparator();
            if (!told) {
              told = true;
              log(`Vocals ${balance.vocals}%, music ${balance.music}%: the voice is taken out of what plays (${engine.backend === "webgpu" ? "on the graphics card" : "on the processor"})`);
            }
            // (one piece, with what is around it for the separator to hear)
            const to = Math.min(want.to, want.from + BAL_PIECE);
            const out = await this.mixer.stemOut(job, { id: want.id }, want.from - BAL_VOICE_MARGIN, to + BAL_VOICE_MARGIN);
            await separate(job);
            await this.mixer.balGive(job, want.id, want.index, 1, want.from - out.from, ["v"]);
          }
          fails = 0;
        } catch (err) {
          // (a song that was unloaded meanwhile, the separator closing: tried again, more and more slowly)
          if (++fails === 3) warn("Couldn't take what plays apart (the full screen's vocals, music and instrument sliders)", err);
          await wait(Math.min(15_000, 500 * 2 ** Math.min(fails, 5)));
        }
      }
    } finally {
      this.balancing = false;
    }
  }
  /** Has TIDAL's player hold its device in shared mode while the DJ plays (see shareDevice in tidal.ts) */
  private async shareDevice() {
    if (!(await this.link.shareDevice())) return;
    // (TIDAL's player had the device to itself until now: the mixer's connection to it is opened again once it has let go)
    this.reopenAt = Date.now() + 1500;
    if (this.toldExclusive) return;
    this.toldExclusive = true;
    notify("DJ: TIDAL plays in shared mode while the DJ is on, so the mix can be heard. Exclusive mode is back when the DJ stops");
  }
  /** Keeps the mixer on the device TIDAL plays out of */
  private async syncOutput() {
    if (this.outBusy || this.mixer.gone) return;
    if (this.outKey === undefined) {
      void this.applyVoiceVolume();
      this.applyBalance();
    }
    const key = this.link.output().name ?? "";
    const reopen = this.reopenAt > 0 && Date.now() >= this.reopenAt;
    if (key === this.outKey && !reopen) return;
    this.outBusy = true;
    try {
      const r = await this.mixer.setOutput(key || undefined, reopen);
      if (reopen) this.reopenAt = 0;
      this.outKey = key;
      if (r.changed) log(`Mixer playing out of ${r.sink}${reopen ? " (opened afresh)" : ""}`);
    } catch (err) {
      warn("Couldn't move the mixer to TIDAL's output device", err);
      this.outKey = key;
      this.reopenAt = 0;
    } finally {
      this.outBusy = false;
    }
  }

  /**
   * The volume the mixer had when it was picked up again (see adopt), and until when that is what counts.
   * TIDAL's page comes back with its volume at full, and only finds yours again a little later: taken
   * from it at that moment, the music jumped to full volume and then back. So for the first seconds it
   * goes the other way: the mixer keeps its volume and TIDAL is given it.
   */
  private kept?: { percent: number; until: number };
  private onVolume(v: number, muted: boolean) {
    const k = this.kept;
    if (k && Date.now() < k.until) {
      if (muted) return;
      if (Math.round(v) !== k.percent) return void this.link.setVolume(k.percent);
    }
    void this.mixer.setVolume(v, muted).catch(() => {});
  }

  /** Ends this session, whether or not it is (still) the current one */
  private endSelf(reason: string) {
    if (session === this) void stopSession(reason, true);
    else void this.stop(reason, { quick: true });
  }

  // ------------------ START ------------------
  async start() {
    if (this.follow) {
      // Nothing to pick and nothing to say: the mixer is opened and waits for TIDAL to play something
      setStatus({ phase: "playing", mode: "follow", busy: undefined, note: undefined, caption: undefined, segment: FOLLOW_SEGMENT.title });
      await this.openMixer();
      if (this.stopped) return;
      // (what the DJ remembers of you is read meanwhile, not waited for: mixing what TIDAL plays takes none of it)
      void initBrain().catch((err) => warn("Couldn't read what the DJ knows of your listening", err));
      this.timer = setInterval(() => this.tick(), TICK_MS);
      log("Transitions only: mixing whatever TIDAL plays");
      return;
    }
    setStatus({ phase: "starting", mode: "dj", busy: "Getting ready", note: undefined, caption: undefined, segment: undefined });
    // What the DJ knows of your listening takes a while to read (a minute and more, the first time, on a slow connection:
    // your library is gone through). The song that is playing needs none of it to be picked up, so it isn't waited for
    // until there is music to pick. (It used to be, with "Getting ready" on the screen all that time.)
    const brain = initBrain();
    brain.catch(() => {});
    await this.openMixer();
    if (this.stopped) return;

    // A song is playing: the DJ picks it up exactly where it is and carries on from there. (Where you have gone on to
    // another one meanwhile, or it couldn't be had at once, that is tried, before the DJ puts on something of its own)
    for (let n = 0; n < 3; n++) {
      const playingId = this.link.playing ? this.link.currentTrackId() : undefined;
      if (!playingId) {
        if (!n) log("Nothing is playing: opening with a set of the DJ's own");
        break;
      }
      if (await this.takeOver(playingId, brain)) return void (this.stopped || this.readyVoice());
      if (this.stopped) return;
      setStatus({ busy: "Getting ready" });
    }

    const voice = await voiceState();
    const talkative = settings.commentary !== "off" && voice.usable;
    this.readyVoice(voice);
    await brain;
    if (this.stopped) return;

    // Nothing playing: open with a set of what you've been into lately
    setStatus({ busy: "Picking music" });
    const segment = await nextSegment([]);
    if (this.stopped) return;
    this.link.takeOver(true);
    this.anchor = anchorFromSegment(segment);
    this.greeted = true;
    this.queueSegment(segment, false);
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.ensureLoading(this.items[0]);
    let said: { text: string; clip: Clip } | null = null;
    if (talkative) {
      const m: Moment = { type: "open", segment, firstEver: sessionCount() === 0, sameDay: Date.now() - lastSessionAt() < 8 * 3600e3 };
      const text = lineOf(m, this.link, this.before);
      // Only worth waiting for when it's quick (an online voice); otherwise a stock hello
      const clip = voice.quick ? await Promise.race([speak(text, true), new Promise<null>((r) => setTimeout(() => r(null), 6000))]) : null;
      said = clip ? { text, clip } : await stockLine("hello");
    }
    if (this.stopped) return;
    markSession();
    await this.run(async () => {
      if (said) {
        const t = await this.mixer.talk(said.clip, {});
        this.say(said.text, t.voiceStart, t.voiceEnd, "open");
        this.awaiting = { voiceStart: t.voiceStart, voiceEnd: t.voiceEnd };
      } else this.awaiting = {};
    });
    setStatus({ busy: "Loading the first track" });
    log(`Session started with "${segment.title}"${said ? `, opening line: "${said.text}"` : ""}`);
  }

  /** The mixer, opened and set up as TIDAL's player is */
  private async openMixer() {
    // (TIDAL's device is asked for in shared mode: no answer is no reason to wait for good)
    await within(this.shareDevice(), 6000, "TIDAL's player didn't say").catch((err) => warn("Couldn't share the device", err));
    await within(this.mixer.open(), 30_000, "The mixer didn't open");
    await this.syncOutput();
    const v = this.link.volumeState();
    await this.mixer.setVolume(v.percent, v.muted);
  }
  /** The lines the DJ says often are made ahead */
  private readyVoice(known?: Awaited<ReturnType<typeof voiceState>>) {
    if (settings.commentary === "off") return;
    void (async () => {
      const voice = known ?? (await voiceState());
      if (!voice.usable || this.stopped) return;
      if (!voice.fish && !voice.cloud && !voice.online && !voice.downloaded) notify("DJ: setting up the voice (one-time download, about 330 MB). The voice joins in a few minutes");
      // (Started for a mashup: the voice's stock lines are made once that is under way, not while it is
      // being put together, which the same processor has to do)
      if (!this.forMashup) prepareStock();
    })().catch((err) => warn("Couldn't get the voice ready", err));
  }

  /** Picks up the song TIDAL is playing, at the position it's at. TIDAL's own sound stays on until the mixer has it */
  private async takeOver(id: string, brain?: Promise<unknown>) {
    // (with the song itself: the full screen shows its cover while it waits, see digging in stage.ts)
    setStatus({ busy: this.follow ? "Getting this song ready" : "Picking up this song", busyTrack: id });
    try {
      await ensureTracks([id]);
      const track = trackInfo(id);
      if (!track) {
        log(`Couldn't read details of the playing song (${id})`);
        return false;
      }
      // (Not worth picking up a song for its last few seconds)
      if (this.follow && track.duration - this.link.position() < 8) return false;
      const loaded = await this.mixer.load(id, settings.quality, track.bpm, this.link.normalizes, true);
      if (this.stopped) return true;
      const engaged = await this.run(async () => {
        // Still the same song, still playing? (in another version, put on in its place by RealMAX, it still is: see versions.ts)
        if (!sameTrack(this.link.currentTrackId(), id) || !this.link.playing) {
          log(`The song changed or was paused while ${this.follow ? "it was loading" : "the DJ was getting ready"}`);
          await this.mixer.unload(id);
          return false;
        }
        const segment: Segment = this.follow ? FOLLOW_SEGMENT : { kind: "more", key: "now", title: "Now playing", tracks: [track], facts: {} };
        const item: Item = { track, segment, first: false, ready: loaded };
        const deck = this.mixer.createDeck(loaded);
        // (the mixer may have been stopped with a pause, and the song put on since then by going to another one: it was
        // picked up by a mixer that stood still, silent, until you pressed pause and play again)
        this.pausedAt = 0;
        if (!this.mixer.running) await this.mixer.resume();
        await this.mixer.startAlone(deck, Math.min(this.link.position() + 0.12, loaded.duration - 1), undefined, 0.1);
        this.link.takeOver(!this.follow);
        this.current = { item, deck };
        this.known.set(id, item);
        if (!this.follow) this.planned.push(segment);
        this.opening = false;
        this.lastTid = id;
        this.nextSeekAt = Date.now() + 4000;
        return true;
      });
      if (!engaged) return engaged === undefined;
      if (this.follow) {
        setStatus({ phase: "playing", mode: "follow", busy: undefined, segment: FOLLOW_SEGMENT.title });
        log(`Transitions only: picked up ${track.artists[0]?.name} - ${track.title}`);
        // Tracks the full DJ put in TIDAL's queue and left there (before 1.14.2 it left what it hadn't played when it
        // stopped) come out: with the DJ off they are nobody's, and they came before your own queue
        const left = dropOwnUpcoming();
        if (left) log(`Transitions only: took ${left} track${left === 1 ? "" : "s"} the DJ had left in TIDAL's queue out of it, in front of yours`);
        return true;
      }
      // (the song plays from the mixer now, and is shown: what the DJ goes on with is seen to behind that)
      setStatus({ phase: "playing", busy: undefined, segment: "Now playing" });
      this.fetching = true;
      this.timer ??= setInterval(() => this.tick(), TICK_MS);
      try {
        await brain;
        if (this.stopped) return true;
        markSession();
        markPlayed(id);
        this.anchor = await anchorFromTrack(id);
      } finally {
        // (nothing is picked before it is known what goes with this song)
        this.fetching = false;
      }
      setStatus({ phase: "playing", busy: undefined, segment: this.anchor.label ? `Staying with ${this.anchor.label}` : "Now playing" });
      log(`Session started on the playing song: ${track.artists[0]?.name} - ${track.title}, staying with "${this.anchor.label || "this sound"}"`);
      setTimeout(() => this.prepareAlt(), 4000);
      return true;
    } catch (err) {
      warn("Couldn't pick up the playing song", err);
      // (it plays from the mixer already: what went wrong is what comes after it, and that is tried again as it goes)
      if (this.current?.item.track.id === id) {
        setStatus({ phase: "playing", busy: undefined });
        this.timer ??= setInterval(() => this.tick(), TICK_MS);
        return true;
      }
      return false;
    }
  }

  // ------------------ TRANSITIONS ONLY ------------------
  /** Takes over the song TIDAL is playing (it keeps sounding from TIDAL's own player until the mixer has it) */
  private async pickUp(id: string) {
    this.picking = true;
    try {
      if (!(await this.takeOver(id))) this.avoid.set(id, Date.now() + 5000);
    } finally {
      this.picking = false;
      if (!this.stopped && status.busyTrack === id) setStatus({ busy: undefined });
    }
  }

  /**
   * Hands the sound straight back to TIDAL's own player and waits. Used when TIDAL goes somewhere the
   * mixer has nothing ready for (you put another track on, the queue ran out): TIDAL plays on at once,
   * and the mixer picks the song up again a moment later, where it is.
   */
  private async letGo(why: string) {
    log(`Transitions only: ${why}; TIDAL plays on, to be picked up again`);
    setStatus({ transition: undefined });
    this.pending = undefined;
    this.prep = undefined;
    this.awaiting = undefined;
    this.current = undefined;
    this.opening = true;
    this.offCount = 0;
    this.link.release();
    await this.mixer.killAll(0.05);
    this.discard(this.items);
    this.items = [];
  }

  /** The next tracks in TIDAL's queue after the one the mixer is on */
  private async followQueue() {
    if (this.queueBusy || !this.current || this.opening) return;
    const wanted = () => {
      if (this.link.repeatsOne) return [] as string[];
      const list = this.link.queueFromCurrent();
      // (TIDAL may be on another version of it: see versions.ts)
      const cur = this.current?.item.track.id;
      let at = indexOfTrack(list, cur);
      // (TIDAL somewhere else entirely is sorted out by reconcile, not here)
      if (at < 0) return undefined;
      // (another version of it right after it is RealMAX's, put there as TIDAL got to the song: not a song of its own)
      while (at + 1 < list.length && list[at + 1] !== cur && sameTrack(list[at + 1], cur)) at++;
      const ids = list.slice(at + 1, at + 3);
      const blocked = ids.findIndex((id) => Date.now() < (this.avoid.get(id) ?? 0));
      return blocked < 0 ? ids : ids.slice(0, blocked);
    };
    // (items stand for the queue's tracks as they are in it, also once the mixer has the best version of one)
    const same = (ids: string[]) => ids.length === this.items.length && ids.every((id, i) => picked(this.items[i]).id === id);
    const want = wanted();
    if (!want || same(want)) return;
    this.queueBusy = true;
    try {
      // (the versions RealMAX will put on as TIDAL gets to them, looked for meanwhile: see ensureLoading)
      if (playsBest(true)) lookAhead(want);
      await ensureTracks(want);
      if (this.stopped || !this.current) return;
      const now = wanted();
      if (!now || now.join() !== want.join()) return;
      const next: Item[] = [];
      for (const id of want) {
        const track = trackInfo(id);
        // (A video or something unavailable: the mix stops before it and TIDAL plays it itself)
        if (!track) break;
        next.push(this.items.find((i) => picked(i).id === id) ?? { track, segment: FOLLOW_SEGMENT, first: false });
      }
      // A track already being mixed in stays, whatever the queue says now
      if (this.pending && !next.includes(this.pending.item)) return;
      const dropped = this.items.filter((i) => !next.includes(i));
      this.items = next;
      for (const item of next) this.known.set(item.track.id, item);
      this.discard(dropped);
      if (this.prep && this.prep.forId !== next[0]?.track.id) this.prep = undefined;
    } catch (err) {
      warn("Couldn't read TIDAL's queue", err);
    } finally {
      this.queueBusy = false;
    }
  }

  // ------------------ QUEUE ------------------
  /** `talk` is `item`'s: wanted for as long as the item is still to come, is coming in, or is waited for after its transition began */
  private give(item: Item, talk: Talk) {
    item.talk = talk;
    talk.wanted = () => !this.stopped && item.talk === talk && (this.items.includes(item) || this.pending?.item === item || this.lateVoice?.item === item);
  }

  private queueSegment(segment: Segment, withTalk: boolean, talk?: Talk) {
    const prev = this.planned[this.planned.length - 1];
    this.planned.push(segment);
    segment.tracks.forEach((track, i) => {
      const item: Item = { track, segment, first: i === 0 };
      if (i === 0) {
        if (talk) item.talk = talk;
        else if (!this.greeted && talksSets()) {
          // The DJ's hello comes with the first set it brings in
          item.talk = makeTalk({ type: "open", segment, firstEver: sessionCount() <= 1, sameDay: false }, this.link, true, this.before);
        } else if (withTalk) item.talk = makeTalk({ type: "segment", segment, prev }, this.link, true, this.here());
        if (item.talk) this.give(item, item.talk);
      }
      this.items.push(item);
      this.known.set(track.id, item);
    });
    // (the best version of each is looked for from now on, so it is known by the time the track is loaded)
    if (playsBest(this.follow)) lookAhead(segment.tracks.map((t) => t.id));
    this.syncQueue();
  }

  private syncQueue() {
    // (Transitions only: TIDAL's queue is yours, never written to)
    if (this.opening || this.stopped || this.follow) return;
    const ids = this.items.map((i) => i.track.id);
    // After a skip TIDAL is already on the next item (or on another version of it, see versions.ts)
    if (sameTrack(ids[0], this.link.currentId())) ids.shift();
    this.link.setUpcoming(ids).catch((err) => warn("Couldn't update TIDAL's queue", err));
  }

  // Loading is strictly one track at a time, and only for tracks still wanted. The audio itself lives in
  // the mixer's process; anything dropped from the queue is unloaded there at once
  private loadChain: Promise<unknown> = Promise.resolve();
  private wanted(item: Item) {
    return !this.stopped && this.items.includes(item);
  }
  private inUse(id: string) {
    if (this.current?.item.track.id === id || this.pending?.item.track.id === id) return true;
    for (const d of this.mixer.decks) if (d.id === id) return true;
    return this.items.some((i) => i.track.id === id && (i.ready || i.loading));
  }
  private discard(items: Item[]) {
    for (const item of items) {
      const had = !!item.ready;
      item.ready = undefined;
      if (had && !this.inUse(item.track.id)) this.mixer.unload(item.track.id);
    }
  }

  /**
   * `item` made the best version of its song (see versions.ts) before it is loaded: that is what is analysed, mixed
   * and put in TIDAL's queue. Looked for since its set was picked (transitions only: since it came up in TIDAL's
   * queue), waited for here a few seconds at most; not found by then, the version picked plays.
   */
  private async toBest(item: Item) {
    if (item.from || item.keep || item.ready || !playsBest(this.follow)) return;
    const was = item.track;
    const id = await bestVersionWithin(was.id, BEST_WAIT);
    if (id === was.id || item.from || item.ready || item.track !== was || !this.wanted(item)) return;
    item.from = was;
    item.track = { ...was, id };
    this.known.set(id, item);
    log(`Best version of ${was.artists[0]?.name} - ${was.title}: ${id} (picked: ${was.id})`);
    this.syncQueue();
  }
  /** The best version of `item` wouldn't load: the version picked, then */
  private toPicked(item: Item) {
    if (!item.from) return;
    item.track = item.from;
    item.from = undefined;
    item.keep = true;
    this.syncQueue();
  }

  private ensureLoading(item: Item) {
    if (item.loading || item.failed || item.ready) return;
    const job = this.loadChain.then(async () => {
      if (!this.wanted(item)) return;
      await this.toBest(item);
      if (!this.wanted(item)) return;
      try {
        let loaded: Loaded;
        try {
          loaded = await this.mixer.load(item.track.id, settings.quality, item.track.bpm, this.link.normalizes);
        } catch (err) {
          if (!item.from || !this.wanted(item)) throw err;
          warn(`Couldn't load the best version of ${item.from.artists[0]?.name} - ${item.from.title}, playing the version picked`, err);
          this.toPicked(item);
          loaded = await this.mixer.load(item.track.id, settings.quality, item.track.bpm, this.link.normalizes);
        }
        if (!this.wanted(item)) {
          if (!this.inUse(item.track.id)) this.mixer.unload(item.track.id);
          return;
        }
        item.ready = loaded;
        this.failures = 0;
      } catch (err) {
        if (!this.wanted(item)) return;
        warn(`Couldn't load ${item.track.artists[0]?.name} - ${item.track.title}`, err);
        item.failed = true;
        // Several in a row isn't about one track: stop rather than keep trying
        if (++this.failures >= 3) {
          if (!this.follow) notify("DJ stopped: tracks couldn't be loaded");
          this.endSelf("tracks couldn't be loaded");
        }
      }
    });
    this.loadChain = job.catch(() => {});
    item.loading = job.finally(() => (item.loading = undefined));
  }

  private async fillQueue() {
    if (this.fetching || this.stopped) return;
    this.fetching = true;
    try {
      // More of the sound the DJ is staying with; a themed set only when there's nothing to stay with
      let segment: Segment | undefined;
      if (this.anchor) segment = await continueSegment(this.anchor, this.planned).catch((err) => (warn("Couldn't continue this sound", err), undefined));
      segment ??= await nextSegment(this.planned);
      if (this.stopped) return;
      this.anchor ??= anchorFromSegment(segment);
      this.queueSegment(segment, talksSets());
    } catch (err) {
      warn("Couldn't pick the next set", err);
    } finally {
      this.fetching = false;
    }
  }

  /** A different set kept ready, so the DJ button answers instantly */
  private async prepareAlt() {
    // (Not while a mashup is being put together: picking a set and voicing its introduction would slow that down)
    if (this.alt || this.stopped || this.mashing) return;
    const alt: NonNullable<Session["alt"]> = { segment: null!, building: true };
    this.alt = alt;
    try {
      const playing = this.current?.item.segment ?? this.planned[this.planned.length - 1];
      const segment = await nextSegment(this.planned, playing?.kind);
      alt.segment = segment;
      alt.building = false;
      // (so the DJ button has the first one's best version at once: the rest are looked for if the set is ever played)
      if (playsBest(this.follow)) lookAhead(segment.tracks.slice(0, 1).map((t) => t.id));
      if (maySay("switch")) {
        const talk = makeTalk({ type: "switch", segment }, this.link, false);
        talk.wanted = () => !this.stopped && this.alt === alt;
        alt.talk = talk;
      }
    } catch {
      if (this.alt === alt) this.alt = undefined;
    }
  }

  // ------------------ SPEECH ------------------
  private sayingType: Parameters<typeof maySay>[0] = "segment";
  private level = settings.commentary;
  /** "Less chatter" (or none) was chosen: that holds from now, also for the line being said and for the ones already made */
  private quieter() {
    const was = this.level;
    this.level = settings.commentary;
    if (LOUDNESS[this.level] >= LOUDNESS[was]) return;
    if (this.mixer.now < this.talkUntil && !maySay(this.sayingType)) {
      clearTimeout(this.captionTimer);
      this.talkUntil = 0;
      setStatus({ talking: false, caption: undefined });
      void this.mixer.stopVoice(0.25);
    }
    for (const item of this.items) if (item.talk && !maySay(item.talk.type)) item.talk = undefined;
    if (this.alt?.talk && !maySay("switch")) this.alt.talk = undefined;
    if (this.prep?.voice && !this.items[0]?.talk) this.prep.voice = false;
    if (this.lateVoice && !this.lateVoice.item.talk) this.lateVoice = undefined;
  }
  private say(text: string, start: number, end: number, type: Parameters<typeof maySay>[0] = "segment") {
    this.sayingType = type;
    this.talkUntil = end;
    this.saying = text;
    this.greeted = true;
    clearTimeout(this.captionTimer);
    const show = () => setStatus({ talking: true, caption: text, captionSpan: { start, end } });
    const wait = (start - this.mixer.now) * 1000;
    if (wait > 30) this.captionTimer = setTimeout(show, wait);
    else show();
  }

  // ------------------ THE LOOP ------------------
  private ticking = false;
  private tick() {
    if (this.stopped || this.ticking) return;
    this.ticking = true;
    this.run(() => this.step()).finally(() => {
      this.ticking = false;
      this.noteCarry();
    });
  }

  // ------------------ CARRIED OVER ------------------
  private carried = "";
  /** Keeps the mixer's side told what it would take to pick this session up again, should TIDAL's page go while the music plays */
  private noteCarry() {
    const cur = this.current;
    let json = "";
    if (cur && !this.opening && !this.stopped && !this.mixer.gone && this.mixer.running && this.link.playing) {
      const note = (s: Segment): SegmentNote => ({ kind: s.kind, key: s.key, title: s.title });
      const p = this.pending;
      const carry: Carry = {
        v: 1,
        mode: this.follow ? "follow" : "dj",
        current: { id: cur.item.track.id, deck: cur.deck.ref, segment: note(cur.item.segment) },
        pending: p && { id: p.item.track.id, deck: p.deck.ref, swap: Math.round(p.swap * 1000) / 1000, segment: note(p.item.segment) },
        upcoming: this.items
          .filter((i) => i !== p?.item)
          .slice(0, 12)
          .map((i) => ({ id: i.track.id, segment: note(i.segment), first: i.first })),
        mashUntil: Math.round(this.mashUntil * 1000) / 1000,
      };
      json = JSON.stringify(carry);
    }
    if (json === this.carried) return;
    this.carried = json;
    this.mixer.carry(json);
  }

  /**
   * Picks up the mixer that played on while TIDAL's page was away, and the session that page had: the
   * song that is playing, a transition that was scheduled, the sets that were to come. TIDAL's own player
   * is put back on the song, silently, at the place the music is at. False: there was nothing left to
   * pick up (the song had ended meanwhile, or TIDAL can't be put on it).
   */
  async adopt(c: Carry, alone: number): Promise<boolean> {
    setStatus({ phase: "starting", mode: this.follow ? "follow" : "dj", busy: "Picking the music back up", note: undefined, caption: undefined, segment: c.current.segment.title });
    const { decks, tracks, volume } = await this.mixer.adopt();
    // (the mixer's volume stands, and TIDAL gets it: see onVolume. Not if it was at nothing: then you had it muted)
    if (volume > 0) this.kept = { percent: volume, until: Date.now() + 25000 };
    if (!(await this.link.whenReady(10000))) throw new Error("TIDAL's player didn't come back");
    await initBrain();
    if (this.stopped) return true;
    await this.mixer.status();
    const now = this.mixer.now;
    const byRef = new Map(decks.map((d) => [d.ref, d]));
    let cur = c.current;
    let pend = c.pending;
    if (pend && !byRef.get(pend.deck)) pend = undefined;
    // A transition the session had only just scheduled when the page went is not in what it left behind,
    // but it is in the mixer: the playing deck has been given an end, and there is a deck the session's
    // notes don't know, which will not end. That one is the track coming in. (Unseen, it played on by
    // itself and the session started its track a second time: the song twice, one over the other.)
    const noted = byRef.get(cur.deck);
    if (!pend && noted && noted.stopAt < Infinity) {
      const coming = decks.filter((d) => d !== noted && d.started && d.stopAt === Infinity && d.map[0].t >= noted.map[0].t).sort((x, y) => y.map[0].t - x.map[0].t)[0];
      if (coming) {
        const known = c.upcoming.find((u) => u.id === coming.id);
        // (when it takes over isn't known any more: half-way between its start and the other one's end)
        pend = { id: coming.id, deck: coming.ref, swap: (Math.max(coming.map[0].t, noted.map[0].t) + noted.stopAt) / 2, segment: known?.segment ?? cur.segment };
        c.upcoming = c.upcoming.filter((u) => u !== known);
      }
    }
    // (a transition that was scheduled may have happened meanwhile: then its track is the one playing)
    if (pend && now >= pend.swap) {
      cur = pend;
      pend = undefined;
    }
    const deck = byRef.get(cur.deck);
    const incoming = pend ? byRef.get(pend.deck) : undefined;
    if (pend && !incoming) pend = undefined;
    const sounding = (d: Deck) => d.started && d.stopAt > now + 1.5 && d.positionAt(now) < d.loaded.duration - 1.5;
    if (!deck || deck.id !== cur.id || !(sounding(deck) || (incoming && sounding(incoming)))) return false;
    // Whatever else is in the mixer and not on its way out is nobody's: stopped, so it can't play on under the rest
    for (const d of decks) if (d !== deck && d !== incoming && d.stopAt === Infinity) void this.mixer.kill(d, 0.3);

    const ids = [cur.id, ...(pend ? [pend.id] : []), ...c.upcoming.map((u) => u.id)];
    await ensureTracks(ids);
    const track = trackInfo(cur.id);
    if (!track) return false;
    // The sets, as they were
    const segments = new Map<string, Segment>();
    const segmentOf = (n: SegmentNote): Segment => {
      if (this.follow) return FOLLOW_SEGMENT;
      const key = `${n.kind}|${n.key}|${n.title}`;
      let s = segments.get(key);
      if (!s) segments.set(key, (s = { kind: n.kind, key: n.key, title: n.title, tracks: [], facts: {} }));
      return s;
    };
    const item: Item = { track, segment: segmentOf(cur.segment), first: false, ready: deck.loaded };
    if (!this.follow) item.segment.tracks.push(track);
    const items: Item[] = [];
    const pendTrack = pend && trackInfo(pend.id);
    let pending: Pending | undefined;
    if (pend && incoming && pendTrack) {
      const next: Item = { track: pendTrack, segment: segmentOf(pend.segment), first: false, ready: incoming.loaded };
      if (!this.follow) next.segment.tracks.push(pendTrack);
      items.push(next);
      pending = { item: next, deck: incoming, swap: pend.swap };
    }
    if (!this.follow) {
      for (const u of c.upcoming) {
        const t = trackInfo(u.id);
        if (!t) continue;
        const segment = segmentOf(u.segment);
        segment.tracks.push(t);
        items.push({ track: t, segment, first: u.first });
      }
      this.anchor = await anchorFromTrack(cur.id).catch(() => undefined);
    }
    if (this.stopped) return true;

    const engaged = await this.run(async () => {
      this.link.takeOver(!this.follow);
      this.current = { item, deck };
      this.pending = pending;
      this.items = items;
      for (const i of [item, ...items]) this.known.set(i.track.id, i);
      if (!this.follow) this.planned = [...new Set([item, ...items].map((i) => i.segment))];
      this.greeted = true;
      this.mashUntil = c.mashUntil;
      // TIDAL's own player back on the song (it is silent now): the full DJ gives it its queue again,
      // transitions only finds the song in the queue TIDAL has
      if (!this.follow) {
        // (TIDAL usually puts the song back on by itself: then only what comes after it is set, and the
        // song isn't in its history twice)
        if (sameTrack(this.link.currentId(), cur.id)) {
          await this.link.setUpcoming(items.map((i) => i.track.id));
          this.link.play();
        } else {
          await this.link.startQueue([cur.id, ...items.map((i) => i.track.id)]);
          setTimeout(() => this.syncQueue(), 1500);
        }
      } else {
        if (!this.link.moveTo(cur.id)) return false;
        this.link.play();
      }
      // (only now: TIDAL's page comes back paused, which is not you pausing the music)
      this.opening = false;
      this.lastTid = cur.id;
      // (...and at the place the music is at: see reconcile)
      this.justMoved = true;
      this.nextSeekAt = Date.now() + 1200;
      return true;
    });
    if (!engaged) return engaged === undefined;
    // What the mixer still holds of tracks that are no longer playing is let go of
    const inUse = new Set(this.mixer.decks.size ? [...this.mixer.decks].map((d) => d.id) : []);
    for (const id of tracks) if (!inUse.has(id)) void this.mixer.unload(id);
    setStatus({ phase: "playing", busy: undefined, segment: item.segment.title });
    this.timer = setInterval(() => this.tick(), TICK_MS);
    log(`Picked the music back up: TIDAL's page was away for ${(alone / 1000).toFixed(1)}s and ${track.artists[0]?.name} - ${track.title} played on${pending ? `, with the transition into ${pending.item.track.title} still to come` : ""}${this.follow ? " (transitions only)" : `; ${items.length} tracks still queued`}`);
    if (!this.follow) {
      if (settings.commentary !== "off") void voiceState().then((v) => v.usable && !this.stopped && prepareStock());
      setTimeout(() => this.prepareAlt(), 4000);
    }
    return true;
  }

  private async step() {
    await this.mixer.status().catch(() => {});
    this.keepPlaying();
    if (this.mixer.gone) {
      // Whatever happened to it, the sound goes straight back to TIDAL's own player: never silence
      this.link.release();
      if (!this.follow) notify("DJ stopped: its mixer closed unexpectedly");
      this.endSelf("mixer gone");
      return;
    }
    const now = this.mixer.now;
    this.link.observe();
    await this.syncOutput();
    this.quieter();
    this.autoMash(now);
    if (status.talking && now > this.talkUntil + 0.2) setStatus({ talking: false, caption: undefined });

    // Decks that have finished
    for (const d of [...this.mixer.decks]) {
      if (d === this.current?.deck || d === this.pending?.deck) continue;
      if (d.stopAt < now - 0.4 || (d.started && d.endTime < now - 0.4)) {
        this.mixer.dispose(d);
        if (!this.inUse(d.id)) this.mixer.unload(d.id);
      }
    }

    // Tracks that couldn't be loaded leave the queue
    if (this.items.some((i) => i.failed)) {
      const dropped = this.items.filter((i) => i.failed);
      this.items = this.items.filter((i) => !i.failed);
      // (Transitions only: TIDAL plays that one itself; not tried again for a while)
      if (this.follow) for (const d of dropped) this.avoid.set(picked(d).id, Date.now() + 20000);
      // The set's talk moves to its next track
      for (const d of dropped) {
        if (!d.first) continue;
        const heir = this.items.find((i) => i.segment === d.segment);
        if (heir) {
          heir.first = true;
          heir.talk = d.talk;
          if (d.talk) this.give(heir, d.talk);
        }
      }
      this.prep = undefined;
      this.syncQueue();
    }

    // The incoming track has taken over
    if (this.pending && now >= this.pending.swap) this.swap();

    // An introduction that wasn't ready when its transition was scheduled
    if (this.lateVoice) {
      const { item, until } = this.lateVoice;
      const involved = this.pending?.item === item || this.current?.item === item;
      if (now > until || !involved || !item.talk || item.talk.ready === null) this.lateVoice = undefined;
      else if (item.talk.ready) {
        this.lateVoice = undefined;
        await this.voiceOver(item, now + 0.1, until);
      }
    }

    if (this.follow) {
      // Whatever TIDAL is playing gets picked up; what comes next is read from its queue
      if (!this.current && !this.awaiting && !this.picking) {
        const id = this.link.playing ? this.link.currentTrackId() : undefined;
        if (id && Date.now() > (this.avoid.get(id) ?? 0)) void this.pickUp(id);
      }
      void this.followQueue();
    } else if (this.items.length < 2 && !this.mashing) this.fillQueue();
    const next = this.items[0];
    if (next) this.ensureLoading(next);

    // Waiting to start the next track (session start, DJ button, a skip, or the previous track ran out)
    if (this.awaiting && !this.pending && next?.ready) {
      const { voiceStart, voiceEnd } = this.awaiting;
      this.awaiting = undefined;
      this.starvedSince = 0;
      const deck = this.mixer.createDeck(next.ready);
      const a = next.ready.analysis;
      const pos = a.firstSound;
      const start =
        voiceEnd !== undefined && voiceStart !== undefined && now < voiceEnd ? await this.mixer.bringIn(deck, pos, Math.max(0, a.introEnd - pos), voiceStart, voiceEnd) : await this.mixer.startAlone(deck, pos);
      this.pending = { item: next, deck, swap: start };
      // Whatever was still playing underneath makes way as the new track arrives
      this.leaveAt(start, 0.9, deck);
      this.bed = undefined;
      setStatus({ busy: undefined });
    }

    const cur = this.current;
    if (cur && !this.pending && !this.awaiting) {
      const pos = cur.deck.positionAt(now);
      const a = cur.deck.analysis;
      // Introducing every song: the line for the next one is written once it's certain what it follows
      // (the first song of a set has the set's introduction, which names it; a mashup needs no words)
      if (!this.piecing && !this.follow && everySong() && next && next.segment.key !== "mashup" && !(next.first && next.talk && !next.talk.after) && next.talk?.after !== cur.item.track.id) {
        const talk = makeTalk({ type: "track", track: picked(next), prev: picked(cur.item), facts: trackFacts(picked(next), picked(cur.item)), prevFacts: trackFacts(picked(cur.item)) }, this.link, false, this.here(next));
        talk.after = cur.item.track.id;
        this.give(next, talk);
        if (this.prep?.forId === next.track.id) this.prep.voice = !this.immediate;
      }
      // (A song picked up mid-play is analysed after it starts: no planning until that's in)
      // (...and none while a mashup's voices are still being taken out, which is a race against the playing:
      // the next transition's tempo shift and the DJ's line for it can wait the few seconds that takes)
      if (next?.ready && cur.deck.loaded.analysed && !(this.piecing && this.prep?.forId !== next.track.id)) this.prepare(cur, next, pos);
      const prep = this.prep;
      if (next?.ready && prep?.plan && prep.forId === next.track.id && prep.fromId === cur.item.track.id) this.trySung(cur, next, prep, pos, now);
      if (next?.ready && prep && prep.forId === next.track.id && prep.fromId === cur.item.track.id && !prep.working) await this.arm(cur, next, prep, pos);
      // The track ran out with nothing ready to follow it
      if (!this.pending && pos >= a.lastSound - 0.05) {
        if (this.follow) {
          // Nothing to mix into: TIDAL carries on by itself (the next track, autoplay, a repeat, or nothing)
          await this.letGo("the track ended with nothing mixed in after it");
          return;
        }
        this.awaiting = {};
        this.starvedSince ||= Date.now();
        if (Date.now() - this.starvedSince > 1500) setStatus({ busy: "Loading the next track" });
      }
    }

    await this.reconcile();
  }

  /** Works out how `cur` hands over to `next`, ahead of time */
  private prepare(cur: Playing, next: Item, pos: number) {
    if (this.prep && this.prep.forId === next.track.id && this.prep.fromId === cur.item.track.id) return;
    const prep: Prep = { forId: next.track.id, fromId: cur.item.track.id };
    this.prep = prep;
    // A new set is introduced by the DJ, over the transition into it (after the DJ button or a request
    // the DJ has already spoken)
    prep.voice = !this.immediate && !!next.talk && maySay(next.talk.type) && (next.talk.after ? everySong() && next.talk.after === cur.item.track.id : next.first);
    const a = cur.deck.analysis;
    const b = next.ready!.analysis;
    const keys = { keyA: keyOf(cur.item.track), keyB: keyOf(next.track) };
    const immediate = this.immediate;
    // (Right away still means on the beat: a few seconds ahead, so the tempo shift can be worked out first)
    const make = (mixing: Mixing, at: number) => (immediate ? planNow(a, b, { mixing, from: at + 2.5, recent, ...keys }) : planTransition(a, b, { mixing, earliest: at + 1, recent, ...keys }));
    const plan = make(settings.mixing, pos);
    prep.plan = plan;
    log(`Transition ${cur.item.track.title} → ${next.track.title}: ${plan.kind} at ${plan.aStart.toFixed(1)}s (${plan.note})${prep.voice ? ", with the DJ over it" : ""}`);
    if (plan.kind === "blend" && Math.abs((plan.speed ?? 1) - 1) > 2e-5) {
      prep.working = true;
      const sr = 44100;
      this.mixer
        .stretch(next.track.id, Math.round(plan.bStart * sr), plan.speed!, Math.round(plan.duration * sr), Math.round((plan.glide ?? 0) * sr))
        .then((key) => (prep.stretchKey = key))
        .catch((err) => {
          warn("Tempo matching failed, crossfading instead", err);
          prep.plan = make("crossfade", cur.deck.positionAt(this.mixer.now));
        })
        .finally(() => (prep.working = false));
    }
  }

  /**
   * Left by its singer. An ordinary transition (see prepare) is made whenever there is nothing better; better is what DJs do with
   * a song that is sung, and what that takes is its voice, taken out, which takes a while. So once the song is well into its second
   * half, and with the ordinary transition standing by, it is seen whether this one can be had for these two.
   */
  private sungFor?: string;
  private trySung(cur: Playing, next: Item, prep: Prep, pos: number, now: number) {
    // (not with the singer or the band turned down: a vocal transition is the singer on their own)
    if (!settings.vocalMixes || settings.mixing !== "auto" || this.immediate || prep.sung || prep.mash || prep.working || balanceOn()) return;
    if (this.mashing || this.mashNext || this.piecing || this.alt?.building || now < this.mashUntil) return;
    // (mashup mode has the first go)
    if (!this.follow && settings.mashupMode && this.autoMashFor !== cur.item.track.id) return;
    const key = `${cur.item.track.id}>${next.track.id}`;
    if (this.sungFor === key) return;
    // (only on a graphics card: on the processor it takes all of it for a minute, for every song; and not behind a game
    // on one that is slow at it)
    if (!quickCard() && (document.hidden || !cardKnown)) return;
    const last = cur.deck.map[cur.deck.map.length - 1];
    if (!last || last.rate !== 1 || last.t > now) return;
    // (the rest of the song is what it costs: never more than its last third or so)
    const end = cur.deck.analysis.lastSound;
    const early = Math.max(0.6 * end, end - 100);
    if (pos < early - 70) return;
    this.sungFor = key;
    if (end - pos < 25) return;
    void this.sungOut(cur, next, prep, early).catch((err) => warn("Couldn't work out a vocal transition", err));
  }

  /**
   * The vocal transition out of `cur`, from `early` seconds into it on. Where the two go together (tempo, key, beat: see mashVerdict)
   * it is the same thing as a mashup, with the song that is next anyway: this one's singer over the other's build until that one
   * drops (see mashMatch, and HOOKS in mixer.page.js for what is done with the singer). Where they don't, the singer leaves alone, on a
   * line they sing up to, and the next song lands on it (the move "hook" in plan.ts). Everything it takes is made before it is
   * settled on, so nothing can come too late; until then, and if nothing comes of it, the ordinary transition stands.
   */
  private async sungOut(cur: Playing, next: Item, prep: Prep, early: number) {
    const a = cur.deck.analysis;
    const b = next.ready!.analysis;
    const idA = cur.deck.loaded.id;
    const idB = next.ready!.id;
    const names = `${cur.item.track.title} → ${next.track.title}`;
    const still = () => !this.stopped && this.current === cur && this.prep === prep && !this.pending && !this.awaiting && !this.mashing && !this.mashNext && !this.immediate && this.items[0] === next;
    const here = () => cur.deck.positionAt(this.mixer.now);
    const started = await prepareSeparator();
    paceFrom(started);
    if (started.backend !== "webgpu" || !still()) return;
    const sr = 44100;
    const tag = `v${Date.now().toString(36)}`;
    const sets: string[] = [];
    const { stems, pieceOf } = this.stemShop(tag, sets);
    const base = Math.round(Math.max(here() + 2, early - 8) * sr);
    const A = stems(`${tag}a`, { id: idA }, base, false);
    const lastA = Math.floor((a.lastSound * sr - base) / STEM_PIECE) - 1;
    let per = 1.5;
    /** Makes the pieces `from`..`to` (not `to` itself) of a set, gently while the window is out of sight (there may be a game in front of it). False: the song has moved on */
    const makeAll = async (s: Stems, from: number, to: number) => {
      for (let i = from; i < to; i++) {
        if (!still()) return false;
        if (s.voice.has(i)) continue;
        const t = performance.now();
        await pieceOf(s, i);
        per += (Math.min(6, (performance.now() - t) / 1000) - per) * 0.3;
        if (document.hidden) await new Promise((r) => setTimeout(r, 1200));
      }
      return still();
    };
    const pace = () => per * 1.2 + (document.hidden ? 1.3 : 0);
    let stretchKey: string | undefined;
    let kept = false;
    const settle = (plan: Plan, more: Partial<Prep>) =>
      this.run(() => {
        // (ARM_LEAD before it starts it is scheduled, and it has to be there by then)
        if (!still() || cur.deck.timeAt(plan.aStart) < this.mixer.now + ARM_LEAD + 0.5) return false;
        if (prep.stretchKey) void this.mixer.dropStretch(prep.stretchKey);
        Object.assign(prep, { plan, stretchKey: undefined, sung: true, ...more });
        return true;
      });
    const mash = async (): Promise<string> => {
      const gridA = mashGrid(a, here());
      const gridB = mashGrid(b);
      if (!gridA || !gridB) return "no steady beat";
      const beat = gridA.period;
      const bar = 4 * beat;
      const pre = 4 * beat;
      if (!(await makeAll(A, 0, Math.min(2, lastA)))) return "moved on";
      // (a build of 32 bars is some twelve pieces of each of the two)
      const from = Math.max(early, here() + ARM_LEAD + 8 + 24 * pace());
      const sideA: MashSide = { period: beat, bar0: gridA.bar0, phrase: gridA.phrase, body: a.introEnd, from, last: gridA.last, sections: a.sections ?? [], kick: gridA.kick, stems: A.name, horizon: 1000, leave: true };
      const fit = await this.mixer.mashMatch(idA, idB, sideA, { ...otherSide(b, gridB, beat), until: Math.min(90, 0.4 * b.lastSound) }, false, true);
      const verdict = fit.ok ? mashVerdict(fit) : undefined;
      if (!fit.ok || !verdict?.ok || Math.abs(fit.joins) > 0.03) return describeFit(fit) + (verdict ? ` (${verdict.why ?? "too many joins"})` : "");
      if (!still()) return "moved on";
      const whole = fit.bars1 + fit.bars2;
      const hold = pre + whole * bar;
      const x0 = Math.round((fit.bPos - pre * fit.speed) * sr);
      if (x0 < 0) return "no room before the other's build";
      const i0 = Math.max(0, Math.floor(((fit.aPos - HOOK_BEATS * beat - 0.25) * sr - base) / STEM_PIECE));
      const i1 = Math.ceil(((fit.aPos + whole * bar + 0.3) * sr - base) / STEM_PIECE);
      // This song's voice first: without a singer in it, or in the other, it isn't worth the rest
      if (!(await makeAll(A, i0, Math.min(i1, lastA + 1)))) return "moved on";
      const over = (s: Stems, from: number, to: number) => Array.from({ length: Math.max(0, to - from) }, (_, k) => s.voice.get(from + k) ?? []).flat();
      const heardA = over(A, Math.max(i0, Math.floor((fit.aPos * sr - base) / STEM_PIECE)), Math.ceil(((fit.aPos + fit.bars1 * bar) * sr - base) / STEM_PIECE));
      if (Math.abs(fit.speed - 1) > 2e-5 || Math.abs(fit.pitch - 1) > 2e-5) {
        const glide = Math.abs(fit.speed - 1) > 0.02 || Math.abs(fit.joins) > 0.01 ? 28 : 16;
        stretchKey = await this.mixer.stretch(idB, x0, fit.speed, Math.round(hold * sr), Math.round(glide * sr), fit.pitch);
      }
      const B = stems(`${tag}b`, stretchKey ? { key: stretchKey } : { id: idB }, stretchKey ? 0 : x0, true);
      const countB = Math.ceil(((hold + 1) * sr) / STEM_PIECE);
      const cents = fit.voice || 0;
      void this.mixer.stemShift(A.name, -cents);
      void this.mixer.stemShift(B.name, cents);
      if (!(await makeAll(B, 0, countB))) return "moved on";
      const nB = Math.ceil(((pre + fit.bars1 * bar) * sr) / STEM_PIECE);
      const skip = Math.floor(pre);
      const heardB = over(B, 0, nB).slice(skip);
      const loudB = Array.from({ length: nB }, (_, k) => B.level.get(k) ?? []).flat().slice(skip);
      const { way, bed } = wayRound(fit, heardA, heardB, false);
      if (way === "layer") return `nobody sings there (${tenths(heardA)} / ${tenths(heardB)})`;
      const sungB = loudB.filter((_, k) => heardB[k] >= SUNG).sort((x, y) => x - y);
      const ride = bed === "b" ? fit.bars2 : 0;
      const total = fit.bars1 + ride;
      const plan: Plan = {
        kind: "mashup",
        aStart: fit.aPos - pre,
        duration: pre + total * bar,
        bStart: x0 / sr,
        bAt: 0,
        swapAt: pre,
        beats: total * 4,
        period: beat,
        speed: fit.speed,
        way,
        bed,
        voiceCents: cents,
        sings: { a: sung(heardA), b: sung(heardB) },
        voiceLevel: sungB.length ? sungB[sungB.length >> 1] : 0,
        pre,
        bars1: fit.bars1,
        bars2: ride,
        hold: fit.at.lift < 6,
        hook: true,
        stemsA: A.name,
        stemsB: B.name,
        stems: { seg: STEM_PIECE, a: { base, from: i0, to: Math.ceil(((fit.aPos + total * bar + 0.3) * sr - base) / STEM_PIECE) }, b: { base: B.base, from: 0, to: Math.ceil(((pre + total * bar + 1) * sr) / STEM_PIECE) } },
        note: `${fit.bars1} bars of ${bed === "b" ? "its singer over the next song's build" : "the next song's singer over its band"}, then the next one lands`,
      };
      const ok = await settle(plan, { stretchKey, mash: { speed: fit.speed, semitones: fit.semitones, voice: cents, fit: fit.fit, notes: fit.notes, rhythm: fit.rhythm, shift: fit.shift } });
      if (!ok) return "not in time";
      kept = true;
      log(`Vocal transition ${names}: ${plan.note}, at ${plan.aStart.toFixed(1)}s (${describeFit(fit)})`);
      return "";
    };
    const alone = async (): Promise<string> => {
      const at = hookLines(a, b, Math.max(early, a.lastSound - 80, here() + ARM_LEAD + 3));
      if (!at) return "no steady beat";
      const pieceAt = (t: number) => Math.floor((t * sr - base) / STEM_PIECE);
      const lines = at.lines.filter((t) => pieceAt(t - (HOOK_BEATS + 1) * at.beat) >= 0 && pieceAt(t + 2 * at.beat) <= lastA).reverse();
      const span = (t: number) => ({ from: pieceAt(t - (HOOK_BEATS + 1) * at.beat), to: pieceAt(t + 2 * at.beat) + 1 });
      // (from the end of the song back: the first lines that will do are the best ones)
      let best: { at: number; score: number; how: string } | undefined;
      for (let i = 0; i < lines.length && !(best && best.score > 0.9); i += 3) {
        const some = lines.slice(i, i + 3);
        for (const t of some) if (!(await makeAll(A, span(t).from, span(t).to))) return "moved on";
        const found = (await this.mixer.hookAt(A.name, some, at.beat))[0];
        // (an eighth of a point for every minute is what a line loses among its three: the same from one three to the next)
        const score = found ? found.score - (0.35 * (lines[0] - some[0])) / 60 : 0;
        if (found && score > (best?.score ?? 0.7) && cur.deck.timeAt(found.at - HOOK_BEATS * at.beat) > this.mixer.now + ARM_LEAD + 1) best = { ...found, score };
      }
      if (!best) return "nobody sings up to a line";
      const s = span(best.at);
      const plan = planHook(a, b, best.at, A.name, { seg: STEM_PIECE, a: { base, from: s.from, to: s.to } });
      if (!plan) return "no room";
      if (!(await settle(plan, {}))) return "not in time";
      kept = true;
      log(`Vocal transition ${names}: ${plan.note} (${best.how}, ${best.score.toFixed(2)})`);
      return "";
    };
    try {
      const plain = prep.plan!;
      const why = await mash();
      if (why && still()) {
        // (of two songs that can be blended, not every one is cut: not two in a row)
        const not = plain.kind === "blend" && recent.moves[0] === "hook" && this.lastHook ? "the last one was one" : await alone();
        if (not) log(`No vocal transition ${names}: over the next song: ${why}; on its own: ${not}`);
      }
      if (!kept) return;
      const plan = prep.plan!;
      const over = cur.deck.timeAt(plan.aStart) + plan.duration;
      const on = () => this.prep === prep || this.pending?.item === next || (this.current?.item === next && this.mixer.now < over + 6);
      while (!this.stopped && on()) await new Promise((r) => setTimeout(r, 1000));
      if (this.stopped || plan.kind !== "mashup" || this.current?.item !== next) return;
      const went = (await this.mixer.feedState().catch(() => undefined))?.arrangement;
      if (went?.length) log(`Vocal transition as it went (${names}): ${went.join("; ")}`);
      // (the screens go back to the song)
      const done = getStatus().transition;
      if (done?.kind === "mashup" && done.toId === next.track.id) setStatus({ transition: undefined });
    } finally {
      for (const name of sets) void this.mixer.stemDrop(name);
      if (stretchKey && !kept) void this.mixer.dropStretch(stretchKey);
    }
  }
  /** Whether the last transition was a singer's way out (see sungOut) */
  private lastHook = false;

  /** Schedules the prepared transition once it's a few seconds away */
  private async arm(cur: Playing, next: Item, prep: Prep, pos: number) {
    const now = this.mixer.now;
    const a = cur.deck.analysis;
    let plan = prep.plan;
    if (!plan) return;
    // (the song has already run out, which takes TIDAL standing still for a while: nothing left to mix out
    // of, and a transition planned now would start after seconds of silence. The next song simply starts)
    if (pos >= a.lastSound - 0.05) return;
    let t0 = cur.deck.timeAt(plan.aStart);
    if (t0 - now > ARM_LEAD) return;
    let stretchKey = prep.stretchKey;
    if (plan.kind === "mashup" && t0 < now + 0.3) {
      // Too late for it: the track simply comes next, mixed in the usual way
      log(prep.sung ? "Missed the start of the vocal transition" : "Missed the start of the mashup");
      if (!prep.sung) setStatus({ note: "Missed the moment for that mashup. Try again" });
      this.prep = undefined;
      return;
    }
    if (t0 < now + 0.15) {
      if (this.immediate && this.immediateTries < 2) {
        // Missed the bar line (the tempo shift took longer than expected): take the next one
        this.immediateTries++;
        this.prep = undefined;
        log("Missed the bar line, taking the next one");
        return;
      }
      // Missed the planned point (a late load or a seek past it): take the next best exit
      const mixing = settings.mixing === "none" ? "none" : "crossfade";
      plan = this.immediate ? planNow(a, next.ready!.analysis, { mixing, from: pos + 0.4 }) : planTransition(a, next.ready!.analysis, { mixing, earliest: pos + 0.4 });
      stretchKey = undefined;
      t0 = Math.max(now + 0.15, cur.deck.timeAt(plan.aStart));
      log(`Late for the planned transition: ${plan.kind} now`);
    }
    const deck = this.mixer.createDeck(next.ready!);
    try {
      const sched = await this.mixer.transition(cur.deck, deck, plan, t0, stretchKey);
      this.pending = { item: next, deck, swap: sched.swap };
      if (plan.kind === "mashup") {
        this.mashUntil = sched.end;
        setStatus({ segment: next.segment.title, busy: undefined, note: undefined });
        log(`${prep.sung ? "Vocal transition" : "Mashup"} scheduled: it starts ${((sched.first ?? t0) - now).toFixed(1)}s from now (${plan.note}${sched.levels ? `; the voice at ${(20 * Math.log10(sched.levels.voice)).toFixed(1)} dBFS over a band at ${(20 * Math.log10(sched.levels.band)).toFixed(1)}, ${(sched.lift ?? 1) >= 1 ? "brought up" : "brought down"} by ${Math.abs(20 * Math.log10(sched.lift || 1)).toFixed(1)} dB` : ""})`);
      }
      const move = sched.move ?? plan.move;
      const style = sched.style ?? plan.style;
      if (plan.kind === "drop" && move) used(recent.moves, move);
      this.lastHook = move === "hook";
      if (plan.kind === "blend" && style) used(recent.blends, style);
      if (plan.kind === "fade" && plan.duration > 2) used(recent.fades, style ?? "plain");
      this.announce(cur, next, plan, t0, sched, prep.mash);
      if (plan.kind === "blend") log(`Blend scheduled: drums lined up by moving the incoming track ${sched.nudgeMs ?? 0} ms${sched.beatShift ? `, and ${sched.beatShift} beat(s) later so the patterns match` : ""}; ${style === "echo" || style === "roll" ? `the old track ${style === "roll" ? "rolls into" : "is cut with an echo on"}` : "bass hands over on"} beat ${sched.bassBeat ?? "?"}`);
      if (sched.said) log(`Left by its singer: ${sched.said}`);
      if (plan.kind === "drop" && move !== plan.move) log(`The old track leaves another way than planned: ${move} (it is not on its own untouched sound)`);
      // (The mixer has to have it worked out before it starts: if it ever hasn't, that should be known)
      const ahead = t0 - this.mixer.now;
      if (ahead < 0.3) warn(`The transition was scheduled late: ${ahead.toFixed(1)}s before its start`);
    } catch (err) {
      if (plan.kind === "mashup") {
        // (The current track is still playing untouched: nothing to rescue, the mashup just doesn't happen)
        warn("Couldn't schedule the mashup", err);
        this.mixer.dispose(deck);
        this.prep = undefined;
        if (!prep.sung) setStatus({ note: "That mashup didn't work out. Try again", busy: undefined });
        return;
      }
      // Never leave silence because of a scheduling error: cut straight over
      warn("Couldn't schedule the transition, cutting over", err);
      this.mixer.dispose(deck);
      // (everything that is on, not only the playing deck: whatever stood in the way of the transition is not to play on under the new track)
      await this.silence(0.2);
      const plain = this.mixer.createDeck(next.ready!);
      this.pending = { item: next, deck: plain, swap: await this.mixer.startAlone(plain, next.ready!.analysis.firstSound, this.mixer.now + 0.2) };
    }
    const key = prep.stretchKey;
    // (The tempo-shifted lead-in is let go of once it has been played. A mashup's is in use for as long as
    // the mashup lasts: its voice is still being taken out of it, piece by piece, while it plays)
    if (key) setTimeout(() => this.mixer.dropStretch(key), Math.max(60, plan.kind === "mashup" ? plan.duration + 30 : 0) * 1000);
    if (prep.voice && prep.sung) {
      // (never over the singer, who is the transition: eight bars into the new song, with what there is to say by then)
      const at = (this.pending?.swap !== undefined && plan.kind === "mashup" ? this.mashUntil : t0 + plan.bAt) + 16;
      if (next.talk?.ready) await this.voiceOver(next, at, at + 1);
    } else if (prep.voice) {
      // Over a blend the DJ comes in just after the new track does; around a quick handover, a little
      // before the new track lands
      const blend = plan.kind === "blend" && plan.duration > 6;
      const land = t0 + plan.bAt;
      const at = blend ? t0 + Math.min(1.2, plan.duration * 0.1) : Math.max(now + 0.1, land - 3);
      await this.voiceOver(next, at, blend ? t0 + plan.duration * 0.5 : land + 2.5);
    }
  }

  /** Tells the UI what's about to happen to the sound, so the cover art can do the same */
  private announce(cur: Playing, next: Item, plan: Plan, t0: number, sched: Scheduled, mash?: TransitionDetail["mash"]) {
    setStatus({ transition: { seq: ++transitionSeq, ...this.describe(cur, next, plan, t0, sched, mash) } });
  }

  /** A transition as the UI is told about it: `plan` starting at `t0`, as the mixer scheduled it (or, before it has, as it is expected to) */
  private describe(cur: Playing, next: Item, plan: Plan, t0: number, sched: Scheduled, mash?: TransitionDetail["mash"]): Omit<CoverTransition, "seq"> {
    const beat = plan.period;
    let start = t0;
    let swap = sched.swap;
    let end = t0 + plan.duration;
    let songs: CoverTransition["songs"];
    let mid: number | undefined;
    const style = sched.style ?? plan.style;
    /** A blend whose outgoing track is cut on a line (see Style): when */
    const cutOn = plan.kind === "blend" && (style === "echo" || style === "roll") ? sched.swap : undefined;
    if (plan.kind === "mashup") {
      // From where the other song's voice comes in to where that song is on its own
      start = sched.first ?? t0;
      end = sched.end;
      songs = { a: cur.item.track.title, b: next.track.title, artistA: cur.item.track.artists[0]?.name ?? "", artistB: next.track.artists[0]?.name ?? "" };
      mid = sched.mid ?? sched.end - (plan.bars2 ?? 4) * 4 * (beat ?? 0.5);
      // (the cover lands on the new one with the other song, as with a drop: see cover.ts)
      end = Math.max(end, mid + 1.6);
    } else if (plan.kind === "blend") {
      // The bass handover is the moment, unless the incoming track never brings a bass in during the blend
      if (beat && sched.bassBeat !== undefined && sched.bassBeat < (plan.beats ?? 0) - 1) swap = t0 + sched.bassBeat * beat;
      // (the old track cut on a line: that line is the moment, and the cover lands on the new one as with a drop)
      if (cutOn !== undefined) {
        swap = cutOn;
        end = cutOn + 1.6;
      }
    } else if (plan.kind === "drop") {
      // The cover builds up while the outgoing track leaves (at least three beats of it), and lands with the new one
      swap = sched.bStart;
      start = Math.min(t0, swap - (beat ? 3 * beat : 1.5));
      end = swap + 1.6;
    } else if (plan.kind === "cut") {
      swap = sched.bStart;
      start = swap - 0.6;
      end = swap + 1.3;
    } else swap = t0 + plan.duration / 2;
    const aA = cur.deck.analysis;
    const aB = next.ready?.analysis;
    const detail: TransitionDetail = {
      bpmA: aA.grid?.bpm ?? aA.bpm,
      bpmB: aB ? (aB.grid?.bpm ?? aB.bpm) : 0,
      speed: plan.speed,
      glide: plan.glide,
      glideAt: plan.speed && plan.speed !== 1 ? t0 + plan.duration : undefined,
      beats: plan.beats,
      bassAt: plan.kind === "blend" && beat && sched.bassBeat !== undefined ? t0 + sched.bassBeat * beat : undefined,
      style,
      inUntil: cutOn ?? t0 + plan.bAt + (plan.fadeIn ?? 0),
      outFrom: cutOn !== undefined ? cutOn - (style === "roll" && beat ? 4 * beat : 0.05) : t0 + (plan.fadeOutFrom ?? 0),
      outEnd: cutOn ?? t0 + plan.duration,
      nudgeMs: sched.nudgeMs,
      beatShift: sched.beatShift,
      move: plan.kind === "drop" ? (sched.move ?? plan.move) : undefined,
      way: plan.way,
      bed: plan.bed,
      bars1: plan.bars1,
      bars2: plan.bars2,
      sings: plan.sings,
      keyA: aA.key?.conf ? { tonic: aA.key.tonic, mode: aA.key.mode } : undefined,
      keyB: aB?.key?.conf ? { tonic: aB.key.tonic, mode: aB.key.mode } : undefined,
      mash,
    };
    return { fromId: cur.item.track.id, toId: next.track.id, kind: plan.kind, songs, mid, start, swap, end, beat, detail };
  }

  /** The DJ introduces `item`'s set over the music at `at`. If the line is still being made, it's said as soon as it's ready, up to `until` */
  private async voiceOver(item: Item, at: number, until: number) {
    const talk = item.talk;
    if (!talk || !maySay(talk.type)) return;
    if (talk.ready) {
      try {
        const t = await this.mixer.aside(talk.ready, at);
        this.say(talk.text, t.voiceStart, t.voiceEnd, talk.type);
        log(`The DJ over the transition into "${item.segment.title}": "${talk.text}"`);
      } catch (err) {
        warn("Couldn't speak over the transition", err);
      }
    } else if (talk.ready === undefined) this.lateVoice = { item, until };
  }

  private swap() {
    const p = this.pending!;
    this.pending = undefined;
    const previous = this.current;
    this.cutting = 0;
    this.immediate = false;
    this.current = { item: p.item, deck: p.deck };
    this.outgoing = previous;
    const i = this.items.indexOf(p.item);
    if (i >= 0) this.discard(this.items.splice(0, i + 1).filter((x) => x !== p.item));
    this.prep = undefined;
    markPlayed(p.item.track.id);
    this.songs++;
    if (previous) previous.item.ready = undefined;
    setStatus({ phase: "playing", segment: p.item.segment.title, busy: undefined });
    log(`Now playing: ${p.item.track.artists[0]?.name} - ${p.item.track.title} [${p.item.segment.title}]`);
    // (what a mashup of it would be looked for among is gathered while it plays, once it is in: asking for one then
    // starts with the audio, not with a quarter of a minute of asking TIDAL. The one it came from is picked, see picked)
    if (!this.follow) {
      const forItem = p.item;
      setTimeout(() => !this.stopped && this.current?.item === forItem && warmMashup(picked(forItem)), 12000);
    }
    if (this.opening) {
      this.opening = false;
      const ids = [p.item.track.id, ...this.items.map((x) => x.track.id)];
      // (then what TIDAL still had coming after it gives way to the DJ's own)
      this.link
        .startQueue(ids)
        .then(() => setTimeout(() => this.syncQueue(), 1500))
        .catch((err) => warn("Couldn't set TIDAL's queue", err));
    }
    if (p.item.first && !this.alt) setTimeout(() => this.prepareAlt(), 4000);
  }

  // ------------------ TIDAL ↔ MIXER ------------------
  /** A track of this session that `id` is (or is another version of) */
  private knownAs(id: string): Item | undefined {
    const known = this.known.get(id);
    if (known) return known;
    for (const [k, item] of this.known) if (sameTrack(k, id)) return item;
    return undefined;
  }
  private async reconcile() {
    if (this.opening || !this.current) return;
    const now = this.mixer.now;
    const want = this.current.item.track.id;
    const tid = this.link.currentId();
    const changed = tid !== this.lastTid;
    this.lastTid = tid;
    // (TIDAL on another version of the same song is on it: RealMAX puts its best version on in place of what TIDAL
    // was moved to, see versions.ts)
    if (sameTrack(tid, want)) {
      // Keep TIDAL's position where the music you hear actually is: lyrics, the progress bar and
      // everything else in TIDAL follow it. A tenth of a second or so is the most it may be out.
      const heard = this.current.deck.positionAt(now) - this.mixer.latency;
      const dur = this.current.deck.loaded.duration;
      const off = this.link.position() - heard;
      // How far TIDAL landed from where the last correction aimed tells how long its seeks take
      if (this.seekCheckAt && Date.now() > this.seekCheckAt) {
        this.seekCheckAt = 0;
        if (Math.abs(off) < 1.5) this.seekLead = Math.max(0, Math.min(1.2, this.seekLead - off * 0.7));
      }
      const unseen = document.hidden;
      const slack = unseen ? SYNC_SLACK_UNSEEN : SYNC_SLACK;
      // (the window is back: put right at once, whatever was held back while nobody was looking)
      if (this.wasUnseen && !unseen) {
        this.seekWait = SEEK_WAIT_MS;
        this.nextSeekAt = 0;
      }
      this.wasUnseen = unseen;
      this.offCount = Math.abs(off) > slack ? this.offCount + 1 : 0;
      // (in place for ten seconds: the next correction is not held back)
      this.inPlaceCount = Math.abs(off) > slack ? 0 : this.inPlaceCount + 1;
      if (this.inPlaceCount * TICK_MS >= 10000) this.seekWait = SEEK_WAIT_MS;
      // Right after TIDAL has been moved to a new track it starts from zero while the mixer is already
      // well into it: line it up at once instead of waiting to be sure
      if (this.justMoved && Math.abs(off) > slack) {
        this.offCount = 3;
        this.seekWait = SEEK_WAIT_MS;
      }
      this.justMoved = false;
      if (this.link.playing && this.offCount >= 3 && Date.now() > this.nextSeekAt && heard > 0.3 && heard < dur - 3) {
        this.offCount = 0;
        this.nextSeekAt = Date.now() + this.seekWait;
        this.seekWait = Math.min(SEEK_WAIT_MAX_MS, this.seekWait * 2);
        this.seekCheckAt = Date.now() + 1200;
        this.link.seek(heard + this.seekLead);
      }
      return;
    }
    if (this.link.selfMoved || !tid) return;
    // TIDAL is already on the track the mixer is moving to
    const target = this.pending?.item ?? (this.awaiting ? this.items[0] : undefined);
    if (target && sameTrack(tid, target.track.id)) return;
    if (!changed) {
      // The mixer moved on and TIDAL hasn't followed yet. (Transitions only: an entry of your queue that is another
      // version of the track the mixer has, RealMAX's best version of it, is made that version on the way, as
      // RealMAX would have)
      if (!this.link.moveTo(want, this.follow && realMaxOn(), !this.follow)) {
        // (unless TIDAL is on another version of it after all, one that wasn't known for one yet)
        if ((await versionAmong(tid, [want], 1500)) === want) return;
        if (this.stopped || this.current?.item.track.id !== want) return;
        if (this.follow) return this.letGo("TIDAL's queue changed during the mix");
        this.syncQueue();
      }
      this.nextSeekAt = Date.now() + 500;
      this.justMoved = true;
      return;
    }
    // TIDAL changed track on its own: either it reached the end a moment before the mixer did, or you did it
    const ids = this.items.map((i) => i.track.id);
    let index = indexOfTrack(ids, tid);
    const known = index < 0 ? this.knownAs(tid) : undefined;
    if (index < 0 && !known) {
      // Another version of the song the mixer is on or the next one, which RealMAX has put on in its place, is no
      // reason to end anything: asked once, briefly (it is usually known already), before anything is
      const match = await versionAmong(tid, [want, ...ids.slice(0, 2)], 1500);
      if (this.stopped || this.current?.item.track.id !== want || this.link.currentId() !== tid) return;
      if (match === want) return log(`TIDAL is on another version of ${this.current.item.track.title} (${tid}): the same song`);
      if (match !== undefined) index = ids.indexOf(match);
    }
    const pos = this.current.deck.positionAt(now);
    if (index === 0 && pos > this.current.deck.analysis.lastSound - 6) return;
    if (this.follow) {
      // The next track, already loaded: straight to it. Anything else: TIDAL plays it and the mixer picks it up
      const item = index >= 0 ? this.items[index] : undefined;
      if (item?.ready) return this.jump(item);
      return this.letGo("you put something else on");
    }
    if (index >= 0) return this.jump(this.items[index]);
    if (known) {
      // Back to something played earlier
      const again: Item = { track: known.track, from: known.from, keep: known.keep, segment: known.segment, first: false };
      this.items.unshift(again);
      return this.jump(again);
    }
    // You put something else on: that ends the session
    this.endSelf("you played something else");
  }

  /** Cuts to an item right away (next/previous or a click in the queue) */
  /** `quiet`: without the line that would introduce it */
  private async jump(item: Item, quiet = false) {
    log(`Jumping to ${item.track.title}`);
    setStatus({ transition: undefined });
    await this.dropPending();
    const i = this.items.indexOf(item);
    if (i > 0) this.discard(this.items.splice(0, i));
    this.prep = undefined;
    this.immediate = false;
    this.lateVoice = undefined;
    this.talkUntil = 0;
    // (a mashup that was playing ends here)
    this.mashUntil = 0;
    await this.mixer.stopVoice();
    this.ensureLoading(item);
    // Skipping into a new set still gets its introduction, when the line is ready
    const clip = !quiet && (item.first || everySong()) && item.talk && maySay(item.talk.type) ? item.talk.ready : null;
    if (clip) await this.talkBetween(clip, item.talk!.text, item.talk!.type);
    else {
      clearTimeout(this.leaving);
      this.bed = undefined;
      await this.silence(0.12);
      this.awaiting = {};
    }
    if (!item.ready) setStatus({ busy: "Loading" });
    this.syncQueue();
  }

  /**
   * The DJ says `clip` between two songs. The song being left is not cut off for it (that was the words
   * over nothing at all, for as long as the line lasts): it stays on, low under the voice, and leaves as
   * the next song arrives, or after the line if that one is still loading. That one song only: anything
   * else that is on goes at once (see silence).
   */
  private async talkBetween(clip: Clip, text: string, type: Moment["type"]) {
    clearTimeout(this.leaving);
    const now = this.mixer.now;
    const old = this.current?.deck;
    const bed = old && !old.disposed && old.started && old.stopAt > now + 0.5 ? old : undefined;
    await this.silence(0.25, bed);
    const t = await this.mixer.talk(clip, bed ? { t0: await this.mixer.duckAll() } : {});
    this.say(text, t.voiceStart, t.voiceEnd, type);
    this.awaiting = { voiceStart: t.voiceStart, voiceEnd: t.voiceEnd };
    this.bed = bed;
    if (bed) this.leaveAt(t.voiceEnd + 0.2, 1.5);
  }
  /**
   * Cuts off every deck but `keep`, over `fade`. The song the DJ is on is not always the only one sounding:
   * the one before it plays on under it to the end of its mix, and through a whole mashup (minutes of it).
   * Leaving the song therefore means stopping all of them, or the old one carries on over what comes next.
   */
  private async silence(fade: number, keep?: Deck) {
    const now = this.mixer.now;
    await Promise.all([...this.mixer.decks].filter((d) => d !== keep && !d.disposed && d.stopAt > now + fade).map((d) => this.mixer.kill(d, fade)));
  }
  /**
   * Has every deck there is now, but `keep`, fade away at `at` (on the mixer's clock). One at a time: asked
   * again, the earlier one is off. (Decks made after this was asked are not its business.)
   */
  private leaveAt(at: number, fade: number, keep?: Deck) {
    clearTimeout(this.leaving);
    const going = [...this.mixer.decks].filter((d) => d !== keep);
    this.leaving = setTimeout(() => {
      const now = this.mixer.now;
      for (const d of going) if (!d.disposed && d.stopAt > now + fade) void this.mixer.kill(d, fade);
    }, Math.max(0, at - this.mixer.now) * 1000);
  }

  private async dropPending() {
    const p = this.pending;
    this.pending = undefined;
    if (!p) return;
    setStatus({ transition: undefined });
    await this.mixer.kill(p.deck, 0.08);
    setTimeout(() => this.mixer.dispose(p.deck), 400);
  }

  /**
   * A seek asked for here (the full screen's waveform), not on TIDAL's progress bar: TIDAL is moved, and the mixer
   * with it. (TIDAL's seeks reach the session through Luna's intercept, which only sees TIDAL's own buttons: one
   * sent from a plugin goes past it, and the DJ then took TIDAL to be off the music and moved it back)
   */
  seekTo(time: number) {
    if (this.stopped) return;
    this.link.seek(time);
    void this.run(() => this.onSeek(time));
  }

  private async onSeek(time: number) {
    const cur = this.current;
    if (!cur || this.opening || this.stopped) return;
    log(`Seek to ${time.toFixed(1)}s (the mixer was at ${cur.deck.positionAt(this.mixer.now).toFixed(1)}s of ${cur.item.track.title})`);
    // A seek belongs to the track TIDAL shows: anything being mixed in is dropped and planned again
    setStatus({ transition: undefined });
    await this.dropPending();
    this.prep = undefined;
    this.sungFor = undefined;
    this.awaiting = undefined;
    this.bed = undefined;
    this.mashUntil = 0;
    clearTimeout(this.leaving);
    const loaded = cur.deck.loaded;
    const old = cur.deck;
    // (and whatever else is on with it: the other song of a mashup, the tail of the last mix)
    await this.silence(0.06);
    setTimeout(() => this.mixer.dispose(old), 300);
    const deck = this.mixer.createDeck(loaded);
    await this.mixer.startAlone(deck, Math.max(0, Math.min(time, loaded.duration - 0.5)), undefined, 0.03);
    this.current = { item: cur.item, deck };
    this.nextSeekAt = Date.now() + 3000;
  }

  private revivals = 0;
  private stoodFrom = 0;
  /** TIDAL plays and the mixer doesn't (the two went past each other, or its audio stopped by itself): it is told again */
  private keepPlaying() {
    const r = this.mixer.revived;
    if (r && r.count !== this.revivals) {
      this.revivals = r.count;
      log(`The audio had stopped by itself: ${r.how} (${r.count} so far)`);
    }
    if (this.mixer.running || !this.link.playing || this.pausedAt || this.opening || this.stopped || this.mixer.gone) return void (this.stoodFrom = 0);
    this.stoodFrom ||= Date.now();
    if (Date.now() - this.stoodFrom < 1200) return;
    this.stoodFrom = Date.now();
    log("TIDAL plays and the mixer stands still: started again");
    this.mixer.resume().catch(() => {});
  }

  private onPlaying(playing: boolean) {
    if (this.stopped) return;
    if (playing) {
      // (also with no song in the mixer yet: the one that comes next is started in it)
      this.pausedAt = 0;
      this.mixer.resume().catch(() => {});
      return;
    }
    if (this.opening) return;
    // TIDAL briefly reports "not playing" around track changes: only a pause that lasts is a pause
    const at = (this.pausedAt = Date.now());
    setTimeout(() => {
      if (this.pausedAt === at && !this.link.playing && !this.stopped) this.mixer.suspend().catch(() => {});
    }, 180);
  }

  // ------------------ DJ BUTTON / REQUESTS ------------------
  private busyCutting() {
    return this.mashing || this.mixer.now < this.mashUntil || (!!this.cutting && Date.now() - this.cutting < 20000);
  }

  // ------------------ MASHUP ------------------
  private dropExtra(id: string) {
    if (!this.inUse(id)) void this.mixer.unload(id);
  }

  /**
   * The DJ says something while a mashup is on its way: one of its stock lines of a kind, or a line of
   * its own. Only a voice that is quick is asked for a line it hasn't made before (the local one would
   * take the processor from the vocal separator, which needs all of it). Never over a line that is
   * still being spoken, and with `by` (on the mixer's clock) only if it is over by then. Returns
   * when the line ends, if it was said.
   */
  private async mashSay(line: GenericKind | { text: string }, by?: number): Promise<number | undefined> {
    // (only where the DJ talks about its sets at all: with "only a hello and a goodbye" it said what it had
    // found for a mashup all the same)
    if (!talksSets() || this.stopped) return undefined;
    try {
      const voice = await voiceState();
      if (!voice.usable) return undefined;
      const within = <T>(job: Promise<T>, ms: number) => Promise.race([job, new Promise<null>((r) => setTimeout(() => r(null), ms))]);
      let said: { text: string; clip: Clip } | null = null;
      if (typeof line === "string") {
        said = await stockLine(line);
        if (!said && voice.quick) {
          const own = stockLines(line, persona().tone);
          const text = own[Math.floor(Math.random() * own.length)];
          const clip = await within(speak(text, true), 6000);
          if (clip) said = { text, clip };
        }
      } else if (voice.quick) {
        const clip = await within(speak(line.text, true), 9000);
        if (clip) said = { text: line.text, clip };
      }
      if (!said) return undefined;
      const { text, clip } = said;
      return await this.run(async () => {
        const now = this.mixer.now;
        if (now < this.talkUntil + 0.5 || !maySay("mash")) return undefined;
        // (the music takes a second to make way before the first word)
        if (by !== undefined && now + clip.duration + 1.4 > by) return undefined;
        // (a line that has to be over by a given moment goes without the DJ's jingle before it)
        const t = await this.mixer.aside(clip, undefined, by === undefined);
        this.say(text, t.voiceStart, t.voiceEnd, "mash");
        log(`The DJ, about the mashup: "${text}"`);
        return t.voiceEnd;
      });
    } catch (err) {
      warn("Couldn't speak about the mashup", err);
      return undefined;
    }
  }

  /**
   * A mashup of the song that's on with another, which becomes the next track. Without `query` the DJ
   * finds the song: the same vibe, at a tempo it can be played at this one's from (up to 6% faster or
   * slower) and in a key its singer can be moved to this one's from (up to two semitones), and of those
   * one that is really in key and on the beat with this one where the two would meet, measured on the
   * audio (see mashVerdict), and that has a singer, or goes with this one's (see `hasLead`). With `query`
   * it is the song you named, taken further. A mashup is a build and a drop (see mashMatch and the
   * transition in mixer.page.js): for eight or sixteen bars one song's singer rides on the other song's
   * band, whichever way round has a singer in it (see `bed`, below; the other way round is a press of a
   * button away, see flipMashup), and then the other song lands, whole, on a line both were heading for:
   * its drop on this song's own drop, or the start of one of its sections, or a phrase line. So it starts
   * when that line comes up, which can be a minute and more after it was asked for. Voices are found and
   * taken out by a neural network (see audio/stems.js), a few seconds of sound at a time: this song's
   * from the moment a mashup is asked for, the other's once it is found, and the rest while it plays.
   * The DJ says what it is doing meanwhile.
   */
  /**
   * Mashup mode: one mashup after another. Each song gets one go, once it plays on its own (some seconds in, nothing
   * else under way): what it finds comes in as a mashup, and the song that came in that way gets its own go next.
   * Where nothing fits, the DJ carries on as usual and tries with the next song, without a word about it.
   */
  private autoMashFor?: string;
  private autoMash(now: number) {
    if (!settings.mashupMode || this.follow || this.stopped || this.opening) return;
    const cur = this.current;
    if (!cur || this.autoMashFor === cur.item.track.id) return;
    if (this.mashing || this.mashNext || this.pending || this.awaiting || this.busyCutting() || now < this.mashUntil) return;
    if (!cur.deck.loaded.analysed || cur.deck.positionAt(now) < 12) return;
    // (with TIDAL out of sight there may be a game in front of it, and a computer that has to work for a mashup has that
    // stutter: not one nobody asked for, then. It gets its go once the window is back)
    if (document.hidden && !quickCard()) return;
    // (a song that came in by a mashup plays at the other one's tempo for a while, and glides back to its own:
    // only then is it playing on its own, which a mashup of it needs)
    const last = cur.deck.map[cur.deck.map.length - 1];
    if (!last || last.rate !== 1 || last.t > now) return;
    this.autoMashFor = cur.item.track.id;
    log(`Mashup mode: looking for a mashup for ${cur.item.track.title}`);
    void this.mashup(undefined, true).catch((err) => warn("Mashup mode", err));
  }

  /** Voices taken out a piece at a time, kept in the mixer in sets whose names start with `tag` (every set made is added to `sets`) */
  private stemShop(tag: string, sets: string[]) {
    let jobs = 0;
    const make = async (s: Stems, i: number) => {
      const began = performance.now();
      const job = `${tag}j${jobs++}`;
      const start = s.base + i * STEM_PIECE;
      // (with what is around it, for the separator to hear: see STEM_MARGIN)
      const out = await this.mixer.stemOut(job, s.what, start - STEM_MARGIN, start + STEM_PIECE + STEM_MARGIN);
      const asked = performance.now();
      const { ms } = await separate(job);
      const back = performance.now();
      const made = await this.mixer.stemIn(job, s.name, s.what, out.from, { skip: start - out.from, keep: STEM_PIECE, index: i, band: s.band });
      s.level.set(i, made.level);
      // (the work itself: a piece that had to wait for the ones asked for before it took no longer for that)
      const took = (Math.min(ms, back - asked) + (asked - began) + (performance.now() - back)) / 1000;
      piecesTimed = Math.min(30, piecesTimed + 1);
      pieceSeconds += (took - pieceSeconds) / piecesTimed;
      s.voice.set(i, made.voice);
      return made.voice;
    };
    /** Makes piece `i` of `s` (unless it is there already, or on its way). Returns how much of each second of it is voice */
    const pieceOf = (s: Stems, i: number) => {
      const had = s.voice.get(i);
      if (had) return Promise.resolve(had);
      let job = s.making.get(i);
      if (!job) {
        job = make(s, i).finally(() => s.making.delete(i));
        s.making.set(i, job);
      }
      return job;
    };
    const stems = (name: string, what: Stems["what"], base: number, band: boolean): Stems => {
      sets.push(name);
      return { name, what, base, band, voice: new Map(), level: new Map(), making: new Map() };
    };
    return { stems, pieceOf };
  }

  async mashup(query?: string, auto = false) {
    if (this.follow || this.stopped) return;
    if (this.mashNext) return setStatus({ note: "The mashup comes with the next song: too little of this one is left" });
    if (this.busyCutting() || this.pending) return setStatus({ note: "One moment, still busy with the last thing" });
    this.mashing = true;
    setStatus({ busy: query ? "Finding that song" : "Looking for a song that goes with this one", note: undefined });
    let keep: string | undefined;
    // Candidates are loaded straight away, not in turn with the queue, and one ahead of the one being tried. In
    // TIDAL's "High" quality (320 kbps AAC, a third of a lossless file and as good to the ear): most of them are
    // only measured and let go, and every second spent fetching is a second less of the song for the mashup
    const loads = new Map<string, Promise<Loaded>>();
    const fetch = (c: Track) => {
      let job = loads.get(c.id);
      if (!job) {
        job = this.mixer.load(c.id, "HIGH", c.bpm, this.link.normalizes);
        job.catch(() => {});
        loads.set(c.id, job);
      }
      return job;
    };
    // The separator gets ready meanwhile (the first time, that is a download of about 40 MB)
    const engine = prepareSeparator().then((e) => (paceFrom(e), e));
    engine.catch(() => {});
    // (once it is up, what a mashup takes is known: on the graphics card that is no time at all, and what is planned goes by it)
    await Promise.race([engine.catch(() => {}), new Promise((r) => setTimeout(r, 5000))]);
    if (this.stopped) return void (this.mashing = false);
    // What the DJ says about it: that it is on it, that it is still on it (while nothing has been said
    // for a while and there is nothing to announce yet), what it found, and that it starts
    const chatty = talksSets();
    let lastWord = Date.now();
    let waiting = true;
    let nags = 0;
    const say = (line: GenericKind | { text: string }, by?: number) => {
      lastWord = Date.now();
      return this.mashSay(line, by).then((end) => {
        if (end !== undefined) lastWord = Date.now() + Math.max(0, end - this.mixer.now) * 1000;
        return end;
      });
    };
    const nag = setInterval(() => {
      // (mashup mode looks quietly: it only speaks up when it has something)
      if (auto || !waiting || !chatty || nags >= 2 || Date.now() - lastWord < 13000) return;
      nags++;
      void say("mashWait");
    }, 1000);
    /** Nothing came of it: the reason on the panel, and a word from the DJ */
    const sorry = (note: string) => {
      waiting = false;
      if (auto) return void log(`Mashup mode: nothing for this song (${note})`);
      setStatus({ note });
      if (chatty && !this.stopped) void say("mashFail");
    };
    // This song's voice is taken out ahead, from the moment a mashup is asked for (see below)
    let ahead = true;
    const sets: string[] = [];
    try {
      // The song has to be playing from the mixer, measured, and past any transition of its own
      const since = Date.now();
      const settled = () => {
        const cur = this.current;
        if (!cur || this.pending || this.awaiting || !cur.deck.loaded.analysed) return false;
        const last = cur.deck.map[cur.deck.map.length - 1];
        return !!last && last.rate === 1 && last.t <= this.mixer.now;
      };
      const until = async (ok: () => boolean, ms: number) => {
        const from = Date.now();
        while (!this.stopped && !ok() && Date.now() - from < ms) await new Promise((r) => setTimeout(r, 250));
      };
      await until(settled, 30000);
      // Too little of this song left (a mashup takes a while to get going, see mashLead, and a build of eight
      // bars with a line to land on at the least): then it is a mashup of the next one, as soon as that is playing on its own. (Asked for
      // near the end of a song, which is where a DJ that was just started for a mashup often is, it
      // used to say so and do nothing.)
      {
        const on = this.current;
        const an = on?.deck.analysis;
        const left = on && an ? an.lastSound - on.deck.positionAt(this.mixer.now) : 0;
        // (mashup mode tries again with the next song anyway)
        const barOn = 4 * (an?.grid?.period ?? 60 / (an?.bpm || 120));
        const short = left <= MASH_LEAD + mashLead(barOn) + 11 * barOn;
        if (auto && on && an && settled() && short) return;
        if (on && an && settled() && short) {
          log(`Mashup: only ${left.toFixed(0)}s of ${on.item.track.title} left, so it will be of the next song`);
          setStatus({ busy: "Too little of this song left: the mashup comes with the next one" });
          // (until then the DJ carries on as usual: it has a next song to find and to mix in)
          this.mashing = false;
          this.mashNext = true;
          try {
            await until(() => this.current !== on && settled(), (left + 60) * 1000);
          } finally {
            this.mashNext = false;
          }
          if (this.stopped) return;
          if (this.current === on || !settled() || this.busyCutting()) return void setStatus({ note: "The next song didn't come in time for a mashup. Try again" });
          this.mashing = true;
          setStatus({ busy: query ? "Finding that song" : "Looking for a song that goes with this one" });
        }
      }
      const cur = this.current;
      if (this.stopped) return;
      if (!cur || !settled()) return void setStatus({ note: "Nothing to mash up yet: wait until a song is playing on its own" });
      const track = cur.item.track;
      const a = cur.deck.analysis;
      const here = () => cur.deck.positionAt(this.mixer.now);
      // (where it was asked for: what a share code carries, so another DJ starts its own search from the same place)
      const askedAt = here();
      const gridA = mashGrid(a, here()) ?? (query ? anyGrid(a) : undefined);
      if (!gridA) {
        log(`Mashup: ${track.title} doesn't hold a beat from here on`);
        return void setStatus({ note: "This one has no steady beat to build a mashup on" });
      }
      // (up to where this song's beat holds: nothing of the mashup is planned past that)
      const endA = gridA.last;
      if (!a.steady) log(`Mashup: ${track.title} holds no single beat from start to end; from here to ${endA.toFixed(0)}s it does, at ${(60 / gridA.period).toFixed(2)} BPM`);
      const sr = 44100;
      const beat = gridA.period;
      const bar = 4 * beat;
      const pre = 4 * beat;
      const ease = 2 * beat;
      // (how far ahead it may land: a mashup you asked for is wanted soon; one the DJ plays of its own accord can wait for the better line)
      // (a mashup you asked for has its build start within about forty seconds of the soonest it can, and the
      // sooner the better: see `hurry` in mashMatch. It used to wait a minute and more for the playing song's own drop)
      const horizon = auto ? 110 : 40;
      const sideA = (from: number): MashSide => ({ period: gridA.period, bar0: gridA.bar0, phrase: gridA.phrase, body: a.introEnd, from, last: endA, sections: a.sections ?? [], kick: gridA.kick, stems: A.name, horizon, hurry: !auto });
      const still = () => !this.stopped && this.current === cur && !this.pending && !this.awaiting;
      // It takes a build of eight bars and a line two bars from the end to land on, and a while to get going: the
      // search (`search`: how long of it is still to come), and what comes after it (see mashLead)
      const enough = (search = MASH_LEAD) => endA - here() > search + mashLead(bar) + pre + 10 * bar;
      const tooLate = "Not enough of this song left for a mashup. Try it earlier in the next one";
      if (!enough()) {
        log(`Mashup: not enough of ${track.title} left`);
        return void setStatus({ note: tooLate });
      }
      const movedOn = () => {
        waiting = false;
        if (!this.stopped) setStatus({ note: "The song moved on before the mashup was ready" });
      };
      if (chatty) void say("mashStart");

      // Voices are taken out a piece at a time (see MASHUPS in mixer.page.js): piece i of a song is
      // STEM_PIECE samples from `base` + i pieces on
      const tag = `m${Date.now().toString(36)}`;
      const pieceS = STEM_PIECE / sr;
      const { stems, pieceOf } = this.stemShop(tag, sets);
      // The separator does one piece at a time, in the order they are asked for. The pieces of this
      // song that are made ahead give way while others are being waited for
      let waitedFor = 0;
      // This song's voice, from where the mashup could start at the soonest: the search for the other
      // song is mostly waiting (for TIDAL, for the download), and by the time it is found a good
      // half minute of this one is done. Only its voice is kept: its band is what is left of the song
      // when the voice is taken out of it as it plays (see the transition).
      const A = stems(`${tag}a`, { id: track.id }, Math.round((here() + 26) * sr), false);
      const lastA = Math.floor((endA * sr - A.base) / STEM_PIECE) - 1;
      this.piecing = true;
      void (async () => {
        await engine;
        // (two minutes of it at the most: more than any mashup is made of, and the song may be a long one)
        for (let i = 0; ahead && i <= Math.min(lastA, 24) && still(); ) {
          if (waitedFor) await new Promise((r) => setTimeout(r, 40));
          else await pieceOf(A, i++);
        }
      })().catch((err) => warn("Mashup: couldn't take this song's voice out ahead", err));
      /** This song's pieces for `bars` bars of mashup from `pos` of it */
      const rangeA = (pos: number, bars: number) => [Math.floor(((pos - Math.max(ease, HOOK_BEATS * beat) - 0.25) * sr - A.base) / STEM_PIECE), Math.ceil(((pos + bars * bar + 0.3) * sr - A.base) / STEM_PIECE)] as const;

      // Where the two meet, and that one of them sings there (see meet.ts): the other song is listened to where the
      // matcher would have it, a piece at a time, and what was heard of it is kept with it. (The voices themselves
      // aren't: it is moved to this song's tempo before it is taken apart to be played.)
      const voiceOfA: Heard = { base: A.base / sr, span: pieceS, pieces: A.voice };
      type Ears = Heard & { level: Map<number, number[]> };
      const ears = (): Ears => ({ base: 0, span: pieceS, pieces: new Map(), level: new Map() });
      let probes = 0;
      const place = async (partner: Track, b: Analysis, gridB: NonNullable<ReturnType<typeof mashGrid>>, heard: Ears, from: () => number, rounds: number, seconds: number, most?: number, whole?: boolean) => {
        const probe = stems(`${tag}p${probes++}`, { id: partner.id }, 0, false);
        const by = Date.now() + seconds * 1000;
        let start = from();
        const lastB = Math.floor((b.lastSound * sr) / STEM_PIECE) - 1;
        const hear = async (s: Stems, i: number) => {
          if (i < 0 || i > (s === A ? lastA : lastB)) return false;
          setStatus({ busy: `Listening for a singer in ${s === A ? track.title : partner.title}`, busyTrack: partner.id });
          waitedFor++;
          try {
            const voice = await pieceOf(s, i);
            if (s === probe) {
              heard.pieces.set(i, voice);
              heard.level.set(i, s.level.get(i) ?? []);
              void this.mixer.stemDrop(probe.name);
            }
            return true;
          } catch (err) {
            warn(`Mashup: couldn't listen to ${s === A ? track.title : partner.title}`, err);
            return false;
          } finally {
            waitedFor--;
          }
        };
        const found = await meet({
          match: () => ((start = from()), this.mixer.mashMatch(track.id, partner.id, { ...sideA(start), most }, { ...otherSide(b, gridB, beat), heard: everyHeard(heard), whole }, !!query)),
          a: voiceOfA,
          b: heard,
          hearA: (i) => hear(A, i),
          hearB: (i) => hear(probe, i),
          // (listening took a while, and the song played on: a place that is too close by now is looked for again. What
          // has been listened to needn't be again, so that much of the lead, and a little of its slack, can go)
          inTime: (fit) => fit.aPos >= from() - 3 - 2 * pieceSeconds,
          rounds,
          goOn: () => still() && Date.now() < by,
        });
        void this.mixer.stemDrop(probe.name);
        return { ...found, start };
      };

      let candidates: Track[];
      if (query) {
        // (a song given by its id: a shared mashup's other song, see playShared)
        const byId = /^id:(\d+)$/.exec(query);
        if (byId) await ensureTracks([byId[1]]).catch(() => {});
        const found = byId ? trackInfo(byId[1]) : await findTrack(query, track.id);
        if (!found) return void sorry(`Couldn't find "${query.trim()}"`);
        candidates = [found];
      } else {
        const keys = [keyOf(track), a.key.conf > 0.02 ? { tonic: a.key.tonic, mode: a.key.mode } : undefined].filter((k): k is NonNullable<typeof k> => !!k);
        // (by the song as it was picked: what is known of it in your listening is known by that one)
        candidates = await mashupCandidates(picked(cur.item), 60 / beat, keys);
        if (!candidates.length) return void sorry("Found nothing around this song that can be brought to its tempo and key");
      }

      // Each candidate is measured against the song on the audio itself. The ones that really go with
      // it are kept, best first. Three are on their way at a time (most of what a candidate costs is
      // waiting for TIDAL), and the search has a limit (see `patience`): every second spent looking is a second
      // less of the song for the mashup.
      // A mashup needs a singer, so each one that passes is listened to as well: two pieces of it
      // through the separator, from where the two would meet (six seconds of work). The search goes on
      // until there is a pair with a singer in it, this song's or the other's.
      type Pick = { track: Track; loaded: Loaded; quality: number; heard: Ears; /** one of the two sings where they would meet (undefined: not listened to) */ voiced?: boolean };
      let picks: Pick[] = [];
      let why: MashFit["why"];
      const rank = (p: Pick) => p.quality + (p.voiced ? 0.3 : 0);
      // (how long the search may go on for a pair with a singer in it: 22 seconds, and up to twice that
      // where the song has so much left that fifty bars of mashup would still follow)
      const patience = Math.max(22000, Math.min(45000, (endA - here() - MASH_LEAD - 50 * bar) * 1000));
      const searching = Date.now();
      let next = 0;
      /** Goes on down the list from where it was left, until there is something to try (into `picks`) */
      const look = async () => {
        const began = Date.now();
        picks = [];
        while (next < candidates.length) {
          const c = candidates[next];
          if (!still()) return;
          // (once there is one that will do, a little longer for a better one, no more)
          if (picks.some((p) => p.voiced) ? Date.now() - began > 9000 : Date.now() - searching > patience) break;
          if (!enough(10)) break;
          next++;
          setStatus({ busy: `Trying it with ${c.title}`, busyTrack: c.id });
          let loaded: Loaded;
          try {
            const job = fetch(c);
            for (const ahead of candidates.slice(next, next + 2)) void fetch(ahead);
            loaded = await job;
          } catch (err) {
            warn(`Mashup: couldn't load ${c.title}`, err);
            continue;
          }
          if (!still()) return;
          const b = loaded.analysis;
          const gridB = mashGrid(b) ?? (query ? anyGrid(b, beat) : undefined);
          if (!gridB) {
            log(`Mashup: ${c.title} has no steady beat`);
            why ??= "tempo";
            this.dropExtra(c.id);
            continue;
          }
          // (How well the two go together is judged on the stretch they would actually play together)
          const from = () => here() + 10 + mashLead(bar) + pre;
          const heard = ears();
          let fit = await this.mixer.mashMatch(track.id, c.id, sideA(from()), otherSide(b, gridB, beat), !!query);
          let verdict = fit.ok ? mashVerdict(fit) : undefined;
          const tell = (what: string) => log(`Mashup: ${track.title} × ${c.title}${what}: ${describeFit(fit)}${verdict ? `: ${verdict.ok ? "yes" : `no (${verdict.why})`}, quality ${verdict.quality.toFixed(2)}` : ""}`);
          tell("");
          let voiced: boolean | undefined;
          if (!query && verdict?.ok) {
            // (one that goes with this song is listened to; where nobody sings, another place or two in it are tried)
            try {
              await engine;
              const at = fit.ok ? fit.landB : 0;
              const placed = await place(c, b, gridB, heard, from, 3, 7);
              if (!still()) return;
              voiced = placed.sings;
              if (placed.fit.ok && Math.abs(placed.fit.landB - at) > 1) {
                fit = placed.fit;
                verdict = mashVerdict(fit);
                tell(", in another place");
              }
              log(`Mashup: ${voiced ? "there is a singer" : "nobody sings"} where ${track.title} and ${c.title} would meet (${placed.rounds} place${placed.rounds === 1 ? "" : "s"} looked at)`);
            } catch (err) {
              warn(`Mashup: couldn't listen to ${c.title}`, err);
            }
          }
          if (!still()) return;
          // (A song you named is taken as it comes; one the DJ picks has to be in key and on the beat)
          if (verdict && (query || verdict.ok)) {
            picks.push({ track: c, loaded, quality: verdict.quality, heard, voiced });
            picks.sort((x, y) => rank(y) - rank(x));
            for (const dropped of picks.splice(3)) this.dropExtra(dropped.track.id);
          } else {
            why ??= verdict?.why ?? fit.why;
            this.dropExtra(c.id);
          }
          if (picks[0] && picks[0].quality >= MASH_GREAT && (query || picks[0].voiced)) break;
        }
      };
      await look();
      if (!still()) return movedOn();
      if (picks.length) {
        setStatus({ busy: "Getting the vocal separator ready" });
        const poll = setInterval(async () => {
          const p = await separatorProgress().catch(() => undefined);
          if (p?.downloading !== undefined && !this.stopped) setStatus({ busy: `Getting the vocal separator (one-time download, ${p.downloading}%)` });
        }, 700);
        try {
          const started = await engine;
          log(`Vocal separator ready (${started.backend === "webgpu" ? "on the graphics card" : `${started.threads} processor threads`}, ${started.ms} ms)`);
        } catch (err) {
          warn("The vocal separator couldn't be started", err);
          return void sorry("Couldn't get the vocal separator going, so no mashup for now");
        } finally {
          clearInterval(poll);
        }
      }

      // The pieces a mashup still needs, in the order they are heard (`at`: seconds after its start,
      // which is `pre` before the two meet), and how long it can be kept supplied with them: each has
      // to be in place READY seconds before it is heard, made one after the other from now on. With
      // two voices to take out the work is about as fast as the playing, so a long mashup lives off
      // the start it has: this song's pieces made so far, and the wait until the phrase it starts on.
      // (Should the work fall behind after all, the mixer ends the mashup early: see `wrapUp` there.)
      //
      // A song that isn't singing has no voice that needs taking out: where only the other one sings,
      // this song's pieces are made when there is time to spare (`spare`: should it start singing
      // further on, that is how it is found out), and the work is twice as fast as the playing.
      const READY = 6;
      type Need = { s: Stems; i: number; at: number; spare?: boolean };
      const needsFor = (aPos: number, bars: number, way: MashWay, singsA: boolean, B?: Stems): Need[] => {
        const need: Need[] = [];
        const countB = Math.ceil(((pre + bars * bar + 1) * sr) / STEM_PIECE);
        if (way === "voice") for (let i = 0; i < countB; i++) if (!B?.voice.has(i)) need.push({ s: B ?? A, i, at: Math.max(i * pieceS, pre - ease) });
        if (way !== "layer") {
          const [i0, i1] = rangeA(aPos, bars);
          for (let i = i0; i < i1; i++) if (!A.voice.has(i)) need.push({ s: A, i, at: Math.max((A.base + i * STEM_PIECE) / sr - (aPos - pre), pre - ease), spare: !singsA });
        }
        return need.sort((x, y) => x.at - y.at);
      };
      /** Of `bars` bars, how many the pieces will be there for, if it starts `lead` seconds from now (`busy`: seconds until the work on them can start) */
      const affordable = (need: Need[], lead: number, bars: number, busy = 0) => {
        const step = pieceSeconds * PIECE_SLACK;
        const must = need.filter((n) => !n.spare);
        for (const [j, n] of must.entries()) if (busy + (j + 1) * step + READY > lead + n.at) return Math.max(0, Math.floor((n.at - pre) / bar / 8) * 8);
        return bars;
      };
      /** Whether this song sings, going by what has been taken out of it so far (it is taken to, until enough is known) */
      const seemsToSing = () => {
        const known = [...A.voice.values()].flat();
        return known.length < 10 || sung(known);
      };
      const reach = (pos: number) => cur.deck.timeAt(pos - pre) - this.mixer.now;

      // The best of the songs that fit is the one (the next best, if it turns out there is no room for
      // it). One the DJ picked itself should have a singer in one of the two; where none of those that were found
      // comes to anything, the search goes on down the list (it used to give up there, with most of the list
      // never tried), and only at the end of that is the best of them taken with whatever voice there is (`plain`).
      // (`most`: tried again with a shorter build, the voices for the longer one not being there in time)
      // (`whole`: the other song is moved into key as it is, not its singer alone: nobody sings, and the two bands play together)
      const tries: { pick: Pick; plain: boolean; most?: number; whole?: boolean }[] = picks.map((pick) => ({ pick, plain: !!query }));
      const failed = new Set<Pick>();
      let fallback = picks[0] as Pick | undefined;
      let ended = !!query;
      for (let n = 0; ; n++) {
        if (n >= tries.length) {
          if (ended || !still()) break;
          await look();
          if (!still()) return movedOn();
          fallback ??= picks[0];
          if (picks.length) tries.push(...picks.map((pick) => ({ pick, plain: false })));
          else {
            ended = true;
            if (fallback) tries.push({ pick: fallback, plain: true });
          }
          if (n >= tries.length) break;
        }
        const { pick, plain, whole: asWhole } = tries[n];
        // (a separator slower than the music has a head start for sixteen bars, see mashLead: nothing longer is planned with it,
        // only to be found too long half a minute later)
        const most = tries[n].most ?? (behindMusic() ? 16 : undefined);
        if (failed.has(pick)) continue;
        if (!still()) return movedOn();
        // (the search is over: what is left to come is what comes after it)
        if (!enough(0)) break;
        const partner = pick.track;
        const b = pick.loaded.analysis;
        // (nobody was heard singing where the two would meet: only if there is nothing better)
        if (pick.voiced === false && !plain) continue;
        setStatus({ busy: `Putting it together with ${partner.title}`, busyTrack: partner.id });
        // Where: on the best line to land on (see mashMatch in mixer.page.js), from as soon as what has to
        // be there by then can be: the other song at this one's tempo, two pieces of its voice to hear
        // whether it sings (some seven seconds), and the pieces of both that the build is made of (see
        // mashLead). On a processor that is most of a minute of work, and the build starts that much later.
        const lead = mashLead(bar);
        const gridB = mashGrid(b) ?? (query ? anyGrid(b, beat) : undefined);
        if (!gridB) continue;
        // (a song you named is looked through for as long as it takes to find its singer, within reason)
        const placed = await place(partner, b, gridB, pick.heard, () => here() + lead + pre, asWhole ? 1 : query ? 10 : 4, query ? 14 : 7, most, asWhole);
        if (!still()) return movedOn();
        const fit = placed.fit.ok ? await this.mixer.mashMatch(track.id, partner.id, { ...sideA(placed.start), most }, { ...otherSide(b, gridB, beat), heard: everyHeard(pick.heard), whole: asWhole }, !!query, true) : placed.fit;
        if (query && fit.ok) log(`Mashup: ${track.title} × ${partner.title}, where it would play: ${describeFit(fit)}: ${placed.sings ? "there is a singer there" : "nobody sings there"} (${placed.rounds} place${placed.rounds === 1 ? "" : "s"} looked at)`);
        if (!fit.ok) {
          why = fit.why;
          continue;
        }
        // (the stretch it would really play, now that that is known, has to go together as well)
        const sure = mashVerdict(fit, true);
        if (!query && !sure.ok) {
          log(`Mashup: ${track.title} × ${partner.title}, where it would play: ${describeFit(fit)}: no (${sure.why})`);
          why = sure.why;
          failed.add(pick);
          continue;
        }
        // (the build, and the bars this song's singer may ride on for over the other's drop)
        const whole = fit.bars1 + fit.bars2;
        const hold = pre + whole * bar;
        const build0 = fit.bars1 * bar;
        const x0 = Math.round((fit.bPos - pre * fit.speed) * sr);
        const moved = Math.abs(fit.speed - 1) > 2e-5 || Math.abs(fit.pitch - 1) > 2e-5;
        let stretchKey: string | undefined;
        if (moved) {
          // (A track moved in pitch finds its way back to its own slowly, so it isn't heard doing so)
          const glide = Math.abs(fit.speed - 1) > 0.02 || Math.abs(fit.joins) > 0.01 ? 28 : 16;
          stretchKey = await this.mixer.stretch(partner.id, x0, fit.speed, Math.round(hold * sr), Math.round(glide * sr), fit.pitch);
        }
        if (!still()) return movedOn();
        // The other song from where it starts (unheard, a bar early) to just past where this one has
        // gone: at this song's tempo already, so its voice comes out ready to be sung over it
        const B = stems(`${tag}b${n}`, stretchKey ? { key: stretchKey } : { id: partner.id }, stretchKey ? 0 : x0, true);
        const allB = Math.ceil(((hold + 1) * sr) / STEM_PIECE);
        // The singer that rides on the other song's band is moved into that band's key, alone (see the ways
        // in mashMatch): the other song's by that much, this song's as far the other way
        const cents = fit.voice || 0;
        void this.mixer.stemShift(A.name, -cents);
        void this.mixer.stemShift(B.name, cents);

        // Who sings in the build decides which way round it is, and what has to be taken out at all.
        // The other song: its first two pieces, and if nobody sings in those, one from further on
        // (they are pieces the mashup needs anyway, if it sings)
        // (where it has been listened to already, while the place was looked for, that is what it goes by)
        const b0 = fit.landB - build0 * fit.speed;
        const heardOnce = known(pick.heard, b0, fit.landB);
        const heardB = heardOnce ? heardIn(pick.heard, b0, fit.landB) : [];
        const loudB = heardOnce ? heardIn(pick.heard, b0, fit.landB, pick.heard.level) : [];
        if (!heardOnce) setStatus({ busy: `Listening for a singer in ${partner.title}`, busyTrack: partner.id });
        const heardA: number[] = [];
        // (nothing is made ahead meanwhile: these are waited for)
        waitedFor++;
        try {
          for (const i of heardOnce ? [] : new Set([0, Math.min(1, allB - 1), Math.max(1, Math.min(allB - 1, Math.floor(allB * 0.4)))])) {
            if (i > 1 && sung(heardB)) break;
            const voice = await pieceOf(B, i);
            const from = i === 0 ? Math.floor(pre) : 0;
            heardB.push(...voice.slice(from));
            loudB.push(...(B.level.get(i) ?? []).slice(from));
            if (!still()) return movedOn();
          }
          // ...and this one: what has been taken out of it so far, of the stretch the two share
          const [i0, i1] = rangeA(fit.aPos, fit.bars1);
          const known = [...A.voice.keys()].filter((i) => i >= i0 && i < i1).sort((x, y) => x - y);
          for (const i of known.length >= 2 ? known : [i0, i0 + 1]) heardA.push(...(await pieceOf(A, i)));
        } catch (err) {
          warn("Couldn't listen for a singer", err);
        } finally {
          waitedFor--;
        }
        if (!still()) return movedOn();
        const singsB = sung(heardB);
        // (how loud the voice is where it sings: the middle one of those seconds)
        const sungB = loudB.filter((_, k) => heardB[k] >= SUNG).sort((x, y) => x - y);
        const voiceLevel = sungB.length ? sungB[sungB.length >> 1] : 0;
        const singsA = sung(heardA);
        // Which way round the build is: this song's singer over the other song's band (`bed` b), which
        // is the one a DJ reaches for (the song you were listening to sings on, the ground changes under
        // it, and then the other song's drop lands); or the other song's singer over this song's band
        // (a), which is what it is where this song isn't singing there and the other is. It takes a
        // real singer (see `hasLead`). With one in each it is this song's, unless the other's sits
        // clearly better on this song's bass (the two halves of the fit) and sings more of the time.
        // It stays that way round for the build, unless you turn it round. With no real singer in
        // either, a song the DJ picked is no mashup of voices at all: the next best is tried, and
        // failing that the other song's build goes on top of this one. (A song you named is taken with
        // whatever voice it has.)
        const leadB = hasLead(heardB);
        const leadA = hasLead(heardA);
        const { way, bed: round, theirs, ours } = wayRound(fit, heardA, heardB, plain);
        // (it starts with the one who sings first: from then on the two take turns where one rests, see the transition)
        const first = (s: Stems, from: number) => {
          const heard = [...s.voice].flatMap(([i, v]) => v.filter((_, k) => { const t = (s.base + i * STEM_PIECE) / sr + k; return t >= from - 0.5 && t < from + 8 * bar - 1; })); // prettier-ignore
          return heard.length >= 4 ? sung(heard) : undefined;
        };
        const firstA = first(A, fit.aPos);
        const firstOfB = heardIn(pick.heard, b0, b0 + 8 * bar * fit.speed);
        const firstB = first(B, B.base / sr + pre) ?? (firstOfB.length >= 4 ? sung(firstOfB) : undefined);
        const bed = way !== "voice" ? round : round === "b" && firstA === false && firstB ? "a" : round === "a" && firstB === false && firstA ? "b" : round;
        log(
          `Mashup: ${partner.title} ${leadB ? "has a singer" : singsB ? "has a voice in it, no singer to speak of" : "doesn't sing"} in its build (voice in each second sampled, in tenths: ${tenths(heardB)}), ${track.title} ${leadA ? "has one" : singsA ? "has a voice in it, no singer" : "doesn't sing"} in its own (${tenths(heardA)})${
            way === "layer" ? "" : `: ${bed === "a" ? `${partner.title}'s voice over ${track.title}'s band` : `${track.title}'s voice over ${partner.title}'s band`}${leadA && leadB ? ` (${(bed === "a" ? theirs : ours).toFixed(2)} against ${(bed === "a" ? ours : theirs).toFixed(2)} the other way round)` : ""}`
          }`,
        );
        const leave = () => {
          void this.mixer.stemDrop(B.name);
          if (stretchKey) void this.mixer.dropStretch(stretchKey);
        };
        if (way !== "voice") void this.mixer.stemDrop(B.name);
        // (...and two bands on top of each other have to be in one key as they are)
        if (way === "layer" && (!plain || cents)) {
          log(`Mashup: not ${partner.title}: nobody sings where the two would meet${cents ? ", and the two bands aren't in one key as they are" : ""}`);
          why = "voice";
          leave();
          // (a song you named is mashed up all the same: moved into key as a whole, then)
          if (plain && cents && !asWhole) tries.splice(n + 1, 0, { pick, plain, most, whole: true });
          continue;
        }

        // How long it is: the build, and the bars this song's singer may ride on for over the other's drop, whichever
        // of the two sang the build (whether it does, and for how long, is decided as it goes, by whether it is
        // singing there: see the transition). The pieces have to be there for all of it; if they can only be for a
        // part of it, it is that part.
        const aPos = fit.aPos;
        const build = fit.bars1;
        let ride = way === "layer" || (bed === "a" && !singsA) ? 0 : fit.bars2;
        if (reach(aPos) < 1.5) {
          leave();
          why = "ending";
          continue;
        }
        let need = needsFor(aPos, build + ride, way, singsA, B);
        while (ride && affordable(need, reach(aPos), build + ride) < build + ride) {
          ride -= 8;
          need = needsFor(aPos, build + ride, way, singsA, B);
        }
        const inTime = affordable(need, reach(aPos), build);
        if (inTime < build) {
          // (a shorter one then, next)
          if (inTime >= 8 || (plain && build > 8)) tries.splice(n + 1, 0, { pick, plain, most: Math.max(8, inTime), whole: asWhole });
          log(`Mashup: the voices of ${track.title} × ${partner.title} can't be taken out in time for where it would land (${pieceSeconds.toFixed(1)}s a piece)`);
          leave();
          why = "ending";
          continue;
        }
        const total = build + ride;
        const [i0, i1] = rangeA(aPos, total);
        const countB = Math.ceil(((pre + total * bar + 1) * sr) / STEM_PIECE);

        const moves = `${cents ? `, the singer moved ${cents > 0 ? "+" : ""}${(cents / 100).toFixed(2)} semitones into key` : ""}, tempo ${((fit.speed - 1) * 100).toFixed(2)}%${fit.joins ? ` (${(fit.joins * 100).toFixed(1)}% of it by joins)` : ""}`;
        const lands = `${partner.title} lands on ${fit.at.a === "drop" ? `${track.title}'s own drop` : fit.at.a === "section" ? `the line ${track.title}'s next section starts on` : `one of ${track.title}'s phrase lines`}, ${
          fit.at.b === "drop" ? `with its drop (its bass comes up ${fit.at.lift} dB there)` : fit.at.b === "body" ? "where its intro ends" : "where one of its sections starts"
        }`;
        const how =
          (way === "voice"
            ? bed === "a"
              ? `${build} bars of ${partner.title}'s voice over ${track.title}'s band`
              : `${build} bars of ${track.title}'s voice over ${partner.title}'s band`
            : way === "carry"
              ? `${build} bars of ${track.title}'s voice over ${partner.title} (which has no singer there)`
              : `no singer in either: ${build} bars of ${partner.title}'s build on top of ${track.title}`) +
          `, then ${lands}` +
          (ride ? `; ${track.title}'s singer rides on over it for ${ride} bars more if it is still singing` : "") +
          moves;
        const plan: Plan = {
          kind: "mashup",
          aStart: aPos - pre,
          duration: pre + total * bar,
          bStart: x0 / sr,
          bAt: 0,
          swapAt: pre,
          beats: total * 4,
          period: beat,
          speed: fit.speed,
          way,
          bed,
          voiceCents: cents,
          sings: { a: singsA, b: singsB },
          voiceLevel,
          pre,
          bars1: build,
          bars2: ride,
          // (where the other song's bass was there all along before the line it lands on, it is held back until then)
          hold: way !== "layer" && fit.at.lift < 6,
          hook: way !== "layer",
          stemsA: A.name,
          stemsB: B.name,
          stems: { seg: STEM_PIECE, a: { base: A.base, from: i0, to: i1 }, b: { base: B.base, from: 0, to: countB } },
          note: how,
        };
        const set = await this.run(() => {
          if (!still() || cur.deck.timeAt(plan.aStart) < this.mixer.now + 0.6) return false;
          const segment: Segment = { kind: "more", key: "mashup", title: `Mashup: ${track.title} × ${partner.title}`, tracks: [partner], facts: {} };
          const item: Item = { track: partner, segment, first: false, ready: pick.loaded };
          // It goes in front of whatever was coming, and counts as the set after the one playing
          this.items = [item, ...this.items.filter((i) => i.track.id !== partner.id)];
          this.known.set(partner.id, item);
          const at = this.planned.indexOf(cur.item.segment);
          this.planned.splice(at >= 0 ? at + 1 : this.planned.length, 0, segment);
          this.prep = { forId: partner.id, fromId: track.id, plan, stretchKey, mash: { speed: fit.speed, semitones: fit.semitones, voice: cents, fit: fit.fit, notes: fit.notes, rhythm: fit.rhythm, shift: fit.shift } };
          this.immediate = false;
          this.lateVoice = undefined;
          this.syncQueue();
          this.shareMash = { a: track.id, at: askedAt, b: partner.id, flipped: false };
          return true;
        });
        if (!set) {
          leave();
          return void (still() && sorry("Missed the moment for that mashup. Try again"));
        }
        keep = partner.id;
        waiting = false;
        // (from here on this song's pieces are made in the order the mashup needs them, with the other's)
        ahead = false;
        const heardAt = cur.deck.timeAt(aPos) - ease;
        const wait = Math.max(0, heardAt - this.mixer.now);
        let over = cur.deck.timeAt(plan.aStart) + plan.duration;
        setStatus({ busy: `Mashup with ${partner.title} in ${Math.round(wait)}s`, busyTrack: partner.id });
        log(`Mashup set: ${track.title} × ${partner.artists[0]?.name} - ${partner.title} in ${wait.toFixed(1)}s, ${((Date.now() - since) / 1000).toFixed(0)}s after it was asked for (${how}; ${need.filter((n) => !n.spare).length} pieces still to make at ${pieceSeconds.toFixed(1)}s each, ${A.voice.size} of ${track.title} made ahead; ${describeFit(fit)})`);
        setTimeout(() => !this.stopped && this.prep?.plan === plan && setStatus({ busy: `Mashup with ${partner.title} coming up`, busyTrack: partner.id }), Math.max(0, wait - 5) * 1000);
        // The DJ says what it found, and, if there is still a while to go after that, that it starts
        if (chatty) {
          void (async () => {
            const end = await say({ text: mashupLine(track, partner, wait, persona().tone) }, heardAt - 0.4);
            // (so that it ends as the mashup begins: its two seconds, and the second the music takes to make way)
            const at = heardAt - 3.6;
            if (at < Math.max(this.mixer.now, end ?? 0) + 1.5) return;
            await new Promise((r) => setTimeout(r, (at - this.mixer.now) * 1000));
            if (!this.stopped && this.prep?.plan === plan) void say("mashHere", heardAt + 0.6);
          })();
        }

        // The rest of the pieces, in the order they are heard, while the song plays on and into the
        // mashup itself (for as long as it is still on its way or playing)
        let gone = 0;
        const wanted = () => {
          if (this.stopped || this.mixer.now > over) return false;
          const on = this.prep?.plan === plan || this.pending?.item.track.id === partner.id || this.current?.item.track.id === partner.id;
          if (on) gone = 0;
          else gone ||= Date.now();
          return on || Date.now() - gone < 4000;
        };
        /** Whether the mixer has had to end it early (the pieces fell behind): then that is when it is over */
        let cut = 0;
        const cutShort = async () => {
          if (cut) return true;
          const fed = await this.mixer.feedState().catch(() => undefined);
          // (what the mixer has to say is about the last mashup it was given, which until this one is scheduled, a few
          // seconds before it starts, is the one before it: one that was stopped or cut short had this one's pieces
          // no longer made from the moment it was set)
          if (!fed?.plan || Math.abs(fed.plan.from - (cur.deck.timeAt(plan.aStart) + pre)) > 1) return false;
          // (it has landed without this song's singer riding on: it is over that much sooner)
          if (!fed.cut && fed.plan.end < over - 0.5 && this.mixer.now > fed.plan.end - 0.5) {
            over = fed.plan.end;
            this.mashUntil = Math.min(this.mashUntil, over);
          }
          cut = fed.cut ?? 0;
          if (!cut) return false;
          over = cut;
          this.mashUntil = Math.min(this.mashUntil, cut);
          // (stopped as asked, it was said so then: see stopMashup)
          if (!fed?.stopped) log(`Mashup: ended ${Math.max(0, cut - this.mixer.now).toFixed(0)}s from now, before its time: the voices weren't being made fast enough (${pieceSeconds.toFixed(1)}s a piece)`);
          // (the two songs are shown together until then, no longer)
          setTimeout(() => !this.stopped && getStatus().transition?.kind === "mashup" && getStatus().transition?.toId === partner.id && setStatus({ transition: undefined }), Math.max(0, cut - this.mixer.now) * 1000);
          return true;
        };
        // (a piece that is only wished for is made while the next one that is needed can wait for it,
        // and not at all once its moment has passed)
        let made = 0;
        const t0 = cur.deck.timeAt(plan.aStart);
        const must = need.filter((n) => !n.spare);
        const wished = need.filter((n) => n.spare);
        while (must.length || wished.length) {
          if (!wanted() || (await cutShort())) break;
          const step = pieceSeconds * PIECE_SLACK;
          const now = this.mixer.now;
          while (wished.length && t0 + wished[0].at < now + step + 1) wished.shift();
          const room = must.length ? t0 + must[0].at - READY - now - step : Infinity;
          const n = wished.length && room > step ? wished.shift() : must.shift();
          if (!n) continue;
          try {
            await pieceOf(n.s, n.i);
            made++;
          } catch (err) {
            warn("Mashup: a piece of the voice couldn't be made", err);
            break;
          }
        }
        this.piecing = false;
        const arrived = await this.mixer.feedState().catch(() => undefined);
        const counts = arrived?.feeds.map((f) => `${f.name === A.name ? track.title : partner.title}: ${f.played} of ${f.wanted} in place, ${f.late} late, ${f.missed} done without, the closest ${f.spare ?? "?"}s ahead of being heard`).join("; ");
        log(`Mashup: ${made} of ${need.length} pieces made after it was set (${need.filter((n) => n.spare).length} of them only if there was time), ${pieceSeconds.toFixed(1)}s a piece${counts ? ` (${counts})` : ""}`);
        // (how it went is known once it is over: its blocks are decided as they come up)
        while (!this.stopped && this.mixer.now < over && wanted()) {
          await new Promise((r) => setTimeout(r, 1000));
          await cutShort();
        }
        const went = (await this.mixer.feedState().catch(() => undefined))?.arrangement;
        if (went?.length) log(`Mashup as it went (A: ${track.title}, B: ${partner.title}): ${went.join("; ")}; then B on its own`);
        // It is over: the screens go back to the song, not a mashup of it, for the rest of it (the Mashup button and
        // the song box in the panel come back), once the cover has landed on the new one (see describe)
        const done = getStatus().transition;
        if (!this.stopped && done?.kind === "mashup" && done.toId === partner.id) {
          const seq = done.seq;
          setTimeout(() => !this.stopped && getStatus().transition?.seq === seq && setStatus({ transition: undefined }), Math.max(0, over + 1.7 - this.mixer.now) * 1000);
        }
        return;
      }
      if (!still()) return movedOn();

      // Nothing came of it: say why
      const name = candidates[0].title;
      sorry(
        why === "ending" || !enough(0)
          ? tooLate
          : !query
            ? why === "drums"
              ? "Nothing that is in key with this one sits on its beat cleanly enough. Try another song, or name one"
              : why === "voice"
                ? "Nothing that goes with this one has a singer where the two would meet. Try another song, or name one"
              : "Nothing around this one is in key with it cleanly enough for a mashup. Try another song, or name one"
            : why === "tempo"
              ? `${name} is too far from this one in tempo to mash up`
              : why === "room"
                ? `No stretch of ${name} is long enough to go with what is left of this song`
                : why === "tuning"
                  ? `${name} can't be brought in tune with this one`
                  : why === "voice"
                    ? `Nobody sings where ${name} and this one would meet, and a mashup needs a singer. Try it at another point in the song`
                    : `${name} couldn't be mashed up with this one`,
      );
    } catch (err) {
      warn("Mashup failed", err);
      sorry("That mashup didn't work out. Try again in a moment");
    } finally {
      clearInterval(nag);
      ahead = false;
      this.mashing = false;
      this.piecing = false;
      // Everything that was loaded for it and isn't the one goes again (also what was still on its way),
      // and so do the voices taken out for a mashup that didn't come about (one that did has the mixer
      // let go of them as they are played)
      for (const [id, job] of loads) void job.then(() => id !== keep && this.dropExtra(id)).catch(() => {});
      if (!keep) for (const name of sets) void this.mixer.stemDrop(name);
      if (!this.stopped && !this.alt) setTimeout(() => this.prepareAlt(), 6000);
      if (!this.stopped && this.forMashup) {
        this.forMashup = false;
        if (settings.commentary !== "off") void voiceState().then((v) => v.usable && !this.stopped && prepareStock());
      }
      if (!this.stopped && !this.prep?.plan?.pre) setStatus({ busy: undefined });
    }
  }

  /**
   * The other version of the mashup that is playing: the band that plays makes way for the other song's,
   * and the singer for the other song's singer, from the next bar line on (see `flip` in mixer.page.js).
   * Only where both songs have a singer, and only in the build, up to where it is wound up into the landing.
   */
  async flipMashup() {
    if (this.stopped) return;
    const tr = getStatus().transition;
    if (tr?.kind !== "mashup" || this.mixer.now > tr.end) return void setStatus({ note: "No mashup is playing" });
    if (tr.detail?.way !== "voice") return void setStatus({ note: tr.detail?.way === "layer" ? "Neither of these two has a singer: there is no other version" : "Only one of these two has a voice to take out: there is no other version" });
    const r = await this.mixer.mashFlip().catch(() => ({ ok: false }) as Awaited<ReturnType<Mixer["mashFlip"]>>);
    if (!r.ok) {
      log(`Mashup: not turned round (${r.why ?? "the mixer didn't answer"})`);
      return void setStatus({ note: r.why === "one" ? "Only one of these two has a singer: there is no other version" : r.why === "early" ? "It hasn't started yet" : r.why === "busy" ? "It is turning round already" : r.why === "late" ? "Too late to turn it round: it is about to land" : "No mashup is playing" });
    }
    if (this.shareMash) this.shareMash.flipped = !this.shareMash.flipped;
    const names = tr.songs ? (r.bed === "a" ? `${tr.songs.b}'s voice over ${tr.songs.a}'s band` : `${tr.songs.a}'s voice over ${tr.songs.b}'s band`) : "the other version";
    log(`Mashup turned round ${Math.max(0, (r.at ?? this.mixer.now) - this.mixer.now).toFixed(1)}s from now: ${names}`);
    setStatus({ note: `The other version: ${names}` });
  }

  /**
   * Stops the mashup that is playing, as asked, on its next bar line (see `stop` in mixer.page.js). "b" goes on with the
   * other song, whole, the way the mashup would have ended. "a" stays on the song that was playing, as if there had been
   * no mashup: the other song leaves, TIDAL is put back on this one where it is, and what was to come after the other
   * song comes after this one (the other song isn't kept for later: staying was choosing this one over it).
   */
  stopMashup(keep: "a" | "b") {
    return this.run(async () => {
      if (this.stopped || this.follow) return;
      const tr = getStatus().transition;
      if (tr?.kind !== "mashup" || this.mixer.now > tr.end) return void setStatus({ note: "No mashup is playing" });
      // (it ends on a bar line, which a paused song doesn't reach, and putting TIDAL back on a song starts it playing)
      if (!this.link.playing) return void setStatus({ note: "Press play first: a mashup ends on a bar line" });
      const nameA = tr.songs?.a ?? "this song";
      const nameB = tr.songs?.b ?? "the other song";
      // Which song is which here now: the other one takes over (becomes the current one) as the mashup begins
      const early = this.pending && sameTrack(this.pending.item.track.id, tr.toId) ? this.pending : undefined;
      const back = this.outgoing;
      if (keep === "a" && !early && !(back && !back.deck.disposed && sameTrack(back.item.track.id, tr.fromId) && this.current && sameTrack(this.current.item.track.id, tr.toId))) {
        log("Mashup: not stopped (the song that was playing isn't there to stay on)");
        return void setStatus({ note: `Couldn't go back to ${nameA}` });
      }
      const r = await this.mixer.mashStop(keep).catch(() => ({ ok: false }) as Awaited<ReturnType<Mixer["mashStop"]>>);
      if (!r.ok || r.at === undefined) {
        log(`Mashup: not stopped (${r.why ?? "the mixer didn't answer"})`);
        return void setStatus({ note: r.why === "early" ? "It hasn't started yet" : r.why === "late" || r.why === "over" ? "It's ending already" : "No mashup is playing" });
      }
      const wait = Math.max(0, r.at - this.mixer.now);
      this.mashUntil = Math.min(this.mashUntil, r.at);
      if (keep === "b") {
        log(`Mashup stopped as asked, ${wait.toFixed(1)}s from now: ${nameB} on its own from there`);
        setStatus({ note: `On to ${nameB}` });
        // (the two songs are shown together until then, no longer)
        setTimeout(() => !this.stopped && getStatus().transition?.seq === tr.seq && setStatus({ transition: undefined }), wait * 1000 + 100);
        return true;
      }
      log(`Mashup stopped as asked, ${wait.toFixed(1)}s from now: staying on ${nameA}`);
      if (early) {
        // (the other song hadn't taken over yet, and now never will: it leaves, and so does its place in the queue)
        this.pending = undefined;
        this.outgoing = early;
        this.items = this.items.filter((i) => i !== early.item);
      } else {
        this.outgoing = this.current;
        this.current = back;
        // TIDAL was moved on to the other song as the mashup began: it is put back on this one (the mixer has been
        // on it all along, and TIDAL is lined up with it at once: see reconcile)
        try {
          await this.link.startQueue([back!.item.track.id]);
        } catch (err) {
          warn("Couldn't put TIDAL back on the song", err);
        }
        this.lastTid = this.link.currentId();
        this.justMoved = true;
        this.nextSeekAt = Date.now() + 1200;
        // (a transition out of the other song that was set up already isn't one any more)
        if (this.pending) await this.dropPending();
      }
      this.prep = undefined;
      this.awaiting = undefined;
      // (mashup mode doesn't go looking for another one for this song: staying on it was the answer)
      if (this.current) this.autoMashFor = this.current.item.track.id;
      setStatus({ transition: undefined, segment: this.current?.item.segment.title, note: `Staying on ${nameA}` });
      this.syncQueue();
      return true;
    });
  }

  /** Replaces what's coming with `segment`, has the DJ introduce it over the current track, and stays with its sound */
  private async cutTo(segment: Segment, talk: Talk | undefined, stock: "switch" | "request", alreadyAnswered = false) {
    if (this.follow) return;
    this.cutting = Date.now();
    let clip: Clip | null = null;
    let text = "";
    if (maySay(stock) && !(alreadyAnswered && !talk?.ready)) {
      // The line written for this set if it's ready, else a stock one, so there's never a wait
      clip = talk?.ready ?? null;
      text = talk?.text ?? "";
      if (!clip) {
        const s = await stockLine(stock);
        if (s) {
          clip = s.clip;
          text = s.text;
        }
      }
    }
    await this.run(async () => {
      await this.dropPending();
      this.prep = undefined;
      this.alt = undefined;
      this.discard(this.items);
      this.items = [];
      // Sets that were queued but never played don't count as history
      const playing = this.current?.item.segment;
      const at = playing ? this.planned.indexOf(playing) : -1;
      if (at >= 0) this.planned.length = at + 1;
      this.anchor = anchorFromSegment(segment);
      this.greeted = true;
      this.queueSegment(segment, false);
      this.ensureLoading(this.items[0]);
      this.lateVoice = undefined;
      const cur = this.current;
      if (cur && cur.deck.stopAt === Infinity && !this.awaiting) {
        // The current track keeps playing with the DJ speaking over it, and the new one is mixed in on
        // the beat as soon as it has loaded: a real transition, not a fade to a bed
        this.immediate = true;
        this.immediateTries = 0;
        if (clip) {
          const t = await this.mixer.aside(clip);
          this.say(text, t.voiceStart, t.voiceEnd);
        } else await this.mixer.stopVoice(0.08);
      } else if (clip) {
        // Nothing playing to mix out of (a track was already on its way out): the voice over what is left
        // of it, then the new track
        await this.talkBetween(clip, text, stock);
      } else {
        await this.mixer.stopVoice(0.08);
        this.awaiting = {};
      }
      setStatus({ note: undefined, segment: segment.title });
      log(`Cut to "${segment.title}"${clip ? `: "${text}"` : ""}`);
    });
  }

  /** The DJ button: something different, now */
  async switchUp() {
    if (this.follow || this.stopped || this.opening || this.busyCutting()) return;
    this.cutting = Date.now();
    setStatus({ busy: "Switching it up" });
    try {
      let alt = this.alt;
      if (!alt || alt.building) {
        const playing = this.current?.item.segment;
        alt = { segment: await nextSegment(this.planned, playing?.kind) };
      }
      await this.cutTo(alt.segment, alt.talk, "switch");
    } catch (err) {
      this.cutting = 0;
      warn("Couldn't switch it up", err);
      setStatus({ note: "Couldn't find something different right now" });
    } finally {
      if (!this.stopped) setStatus({ busy: this.immediate ? "Mixing it in" : undefined });
    }
  }

  /** A typed request */
  async ask(text: string) {
    if (this.follow || this.stopped || this.opening) return;
    if (/^switch it up$/i.test(text.trim())) return this.switchUp();
    if (this.busyCutting()) return setStatus({ note: "One moment, still getting the last thing ready" });
    setStatus({ busy: "Finding that", note: undefined });
    try {
      const result = await brainRequest(text, this.current && picked(this.current.item), (stage) => !this.stopped && setStatus({ busy: stage }));
      if (this.stopped) return;
      if (!result) return setStatus({ note: `Couldn't find anything for "${text.trim()}". Try an artist, a genre or a mood` });
      if ("command" in result) {
        if (result.command === "stop") return void stopSession("you asked");
        if (result.command === "skip") return void this.skip();
        settings.commentary = result.command === "quiet" ? "less" : "full";
        return setStatus({ note: result.command === "quiet" ? "Okay, less talking" : "Okay, I'll talk more" });
      }
      // (the best versions of its songs are looked for while the DJ's answer is made)
      if (playsBest(this.follow)) lookAhead(result.tracks.map((t) => t.id));
      // The DJ's answer is made for this request (what TIDAL's AI came back with, and what plays first).
      // It takes a few seconds to generate; if the voice can't manage it in time the music just starts
      let talk: Talk | undefined;
      if (maySay("request") && (await voiceState()).usable) {
        setStatus({ busy: "Preparing what to say" });
        talk = makeTalk({ type: "request", segment: result }, this.link, true);
        await Promise.race([talk.clip, new Promise((r) => setTimeout(r, 25000))]);
      }
      if (this.stopped) return;
      setStatus({ busy: "Starting it" });
      await this.cutTo(result, talk, "request", true);
    } catch (err) {
      this.cutting = 0;
      warn("Request failed", err);
      setStatus({ note: "That didn't work. Try again in a moment" });
    } finally {
      if (!this.stopped) setStatus({ busy: this.immediate ? "Mixing it in" : undefined });
    }
  }

  skip() {
    return this.run(async () => {
      if (this.follow) return;
      const next = this.items[0];
      if (!next) return;
      // Pressed while the DJ introduces the song that is coming (over the song before it, or with the song waiting
      // for the line, or coming in under it): that song comes straight in, without the line. Jumping to it the usual
      // way only began the same line again from the start (the song is still first in line until it plays), which
      // was all a skip did then
      const introducing = this.mixer.now < this.talkUntil && !!next.talk && this.saying === next.talk.text;
      await this.jump(next, introducing);
    });
  }

  voiceLevel() {
    return this.mixer.voice;
  }

  /**
   * The transition that is planned, until it is scheduled: as it is expected to go, with the next track where it is
   * expected to play (it has no deck yet)
   */
  private plannedStage(now: number): Stage["planned"] {
    const cur = this.current;
    const next = this.items[0];
    const prep = this.prep;
    const plan = prep?.plan;
    if (!cur || !next?.ready || !prep || !plan || this.pending || this.awaiting || prep.forId !== next.track.id || prep.fromId !== cur.item.track.id || cur.deck.stopAt !== Infinity) return undefined;
    const t0 = cur.deck.timeAt(plan.aStart);
    if (!Number.isFinite(t0) || t0 < now + 0.3) return undefined;
    const end = t0 + plan.duration;
    // (where the bass changes hands in a blend is found in the two tracks' sound when it is scheduled: until then
    // only about where is known, and nothing of how the drums are lined up)
    const transition: CoverTransition = {
      seq: 0,
      ...this.describe(
        cur,
        next,
        plan,
        t0,
        {
          swap: t0 + plan.swapAt,
          end,
          bStart: t0 + plan.bAt,
          first: plan.kind === "mashup" ? t0 + (plan.pre ?? 0) : undefined,
          move: plan.move,
        },
        prep.mash,
      ),
    };
    const a = next.ready.analysis;
    const speed = plan.speed ?? 1;
    const from = t0 + plan.bAt;
    return {
      transition,
      deck: {
        id: next.track.id,
        track: next.track,
        set: next.segment.title,
        deck: "",
        started: false,
        pos: 0,
        rate: speed,
        // (at the tempo it is matched to while the two play together, at its own after)
        map:
          speed !== 1 && end > from
            ? [
                { t: from, pos: plan.bStart, rate: speed },
                { t: end, pos: plan.bStart + (end - from) * speed, rate: 1 },
              ]
            : [{ t: from, pos: plan.bStart, rate: 1 }],
        swap: transition.swap,
        duration: next.ready.duration,
        analysed: next.ready.analysed,
        bpm: a.grid?.bpm ?? a.bpm,
        period: a.grid?.period ?? (a.bpm ? 60 / a.bpm : 0.5),
        phase: a.grid?.phase ?? a.firstBeat ?? 0,
        bars: a.bars,
        barEnergy: a.barEnergy,
        introEnd: a.introEnd,
        outroStart: a.outroStart,
        key: a.key?.conf ? a.key : undefined,
        gain: 1,
      },
    };
  }

  private askedFor?: string;
  private idle(): Stage["idle"] {
    if (this.current || this.pending) return undefined;
    const id = status.busyTrack ?? (this.follow ? this.link.currentTrackId() : undefined);
    if (!id) return undefined;
    const track = trackInfo(id);
    if (!track && this.askedFor !== id) {
      this.askedFor = id;
      void ensureTracks([id]).catch(() => {});
    }
    return { id, track, playing: this.link.playing };
  }

  /** What is playing, coming in and coming up, as the full-screen view shows it (see stage.ts) */
  stage(): Stage {
    const now = this.mixer.now - this.mixer.latency;
    const deckOf = (p: Playing | undefined, swap?: number): StageDeck | undefined => {
      if (!p) return undefined;
      const { deck, item } = p;
      const a = deck.analysis;
      const last = deck.map[deck.map.length - 1];
      return {
        id: item.track.id,
        track: item.track,
        set: item.segment.title,
        deck: deck.ref,
        started: deck.started,
        pos: deck.started ? deck.positionAt(now) : 0,
        rate: last?.rate ?? 1,
        map: deck.map,
        startsAt: deck.started ? deck.map[0].t : undefined,
        swap,
        duration: deck.loaded.duration,
        analysed: deck.loaded.analysed,
        bpm: a.grid?.bpm ?? a.bpm,
        period: a.grid?.period ?? (a.bpm ? 60 / a.bpm : 0.5),
        phase: a.grid?.phase ?? a.firstBeat ?? 0,
        bars: a.bars,
        barEnergy: a.barEnergy,
        introEnd: a.introEnd,
        outroStart: a.outroStart,
        key: a.key?.conf ? a.key : undefined,
        gain: deck.gain,
      };
    };
    const out = this.outgoing;
    const heard = out && !out.deck.disposed && out.deck.started && Math.min(out.deck.stopAt, out.deck.endTime) > now;
    if (out && !heard) this.outgoing = undefined;
    return {
      now,
      follow: this.follow,
      current: deckOf(this.current),
      outgoing: heard ? deckOf(out) : undefined,
      incoming: deckOf(this.pending, this.pending?.swap),
      planned: this.plannedStage(now),
      upcoming: this.items.slice(0, 8).map((i) => ({ track: i.track, set: i.segment.title, first: i.first, ready: !!i.ready })),
      idle: this.idle(),
      mashUntil: this.mashUntil,
      mashing: this.mashing,
    };
  }

  // ------------------ STOP ------------------
  async stop(reason: string, opts: { quick?: boolean } = {}) {
    if (this.stopped) return;
    this.stopped = true;
    clearInterval(this.timer);
    clearTimeout(this.captionTimer);
    clearTimeout(this.leaving);
    // (a session that ends is not one to pick up again)
    this.carried = "";
    this.mixer.carry("");
    log(`Session ended (${reason})`);
    setStatus({ phase: "stopping", busy: undefined, transition: undefined });
    const mixer = this.mixer;
    try {
      if (!mixer.gone) {
        if (!opts.quick && !this.follow && settings.commentary !== "off" && mixer.running) {
          // A word of goodbye over the music, then the music carries on in TIDAL itself
          const bye = await stockLine("signoff").catch(() => null);
          if (bye) {
            const t = await mixer.talk(bye.clip, { t0: await mixer.duckAll() });
            setStatus({ talking: true, caption: bye.text, captionSpan: { start: t.voiceStart, end: t.voiceEnd } });
            await new Promise((r) => setTimeout(r, Math.max(0, t.voiceEnd - mixer.now) * 1000 + 100));
          }
        }
        // Hand over to TIDAL's own player, which has been playing the same track silently all along.
        // Line it up with the mixer first so the music carries on from the same spot
        if (this.current && !this.opening && sameTrack(this.link.currentId(), this.current.item.track.id) && this.link.playing) {
          await mixer.status().catch(() => {});
          const pos = this.current.deck.positionAt(mixer.now);
          if (pos < this.current.deck.loaded.duration - 3 && Math.abs(this.link.position() - pos) > 0.35) {
            this.link.seek(pos + 0.4);
            await new Promise((r) => setTimeout(r, 400));
          }
        }
        const fade = opts.quick ? 0.08 : 0.35;
        await mixer.killAll(fade);
        await new Promise((r) => setTimeout(r, fade * 600));
      }
    } catch (err) {
      warn("Stopping wasn't clean", err);
    }
    this.link.release();
    this.link.restoreModes();
    // What the DJ put in TIDAL's queue and didn't get to goes with it: after the song that's on, TIDAL goes on with
    // your own queue, as you had it. (Left there, it was played before your queue, by TIDAL or by transitions only)
    if (!this.follow) {
      const left = dropOwnUpcoming();
      if (left) log(`Took the DJ's ${left} remaining track${left === 1 ? "" : "s"} out of TIDAL's queue`);
    }
    // Closing the mixer's process hands back every byte of audio it held, and makes sure nothing can
    // keep sounding under TIDAL's own player
    await mixer.close();
    // Exclusive mode back on, now that nothing else is playing out of the device (unless another session has taken over)
    if (!session || session === this) await this.link.restoreDevice();
    // (Unless another session has taken over meanwhile: then the status is its to set)
    if (!session || session === this) setStatus({ phase: "off", mode: undefined, talking: false, caption: undefined, segment: undefined, busy: undefined });
  }
}

// ------------------ ONE SESSION AT A TIME ------------------
let session: Session | undefined;
let starting = false;
/** A session on its way out (its goodbye, the hand-back to TIDAL, closing its mixer): nothing starts until that's done */
let stopping: Promise<unknown> | undefined;
let unloaded = false;
export const markUnloaded = () => (unloaded = true);

export const isActive = () => !!session || starting;

/** Starts the full DJ, or (mode "follow") transitions only. The DJ takes the place of a transitions-only session */
export const startSession = async (mode: "dj" | "follow" = "dj", forMashup = false) => {
  // (you pressed the button: after a "Block" in Luna's box, Luna is asked again)
  if (mode === "dj") void nativeReady(true).catch(() => {});
  while (stopping) await stopping;
  if (starting || unloaded) return;
  if (session) {
    if (!(session.follow && mode === "dj")) return;
    const old = session;
    session = undefined;
    starting = true;
    await old.stop("making way for the DJ", { quick: true }).catch(() => {});
    starting = false;
    if (unloaded) return;
  }
  starting = true;
  const s = new Session(mode === "follow");
  s.forMashup = forMashup;
  session = s;
  try {
    await s.start();
  } catch (err) {
    warn(mode === "follow" ? "Couldn't start transitions only" : "Couldn't start the DJ", err);
    if (mode === "dj") notify(`DJ couldn't start: ${(err as Error)?.message ?? err}`);
    await s.stop("failed to start", { quick: true });
    if (session === s) session = undefined;
  } finally {
    starting = false;
  }
};

/**
 * Called when the plugin loads: if the page before this one left its mixer playing (TIDAL's page died or
 * was reloaded while the music played, see CARRIED OVER in mixer.native.ts), the session is picked up
 * again where it was. Returns whether it was; if not, nothing of that mixer is left.
 */
export const resumeCarried = async (): Promise<boolean> => {
  if (unloaded || session || starting) return false;
  starting = true;
  let s: Session | undefined;
  try {
    const found = await Mixer.carried();
    if (!found) return false;
    let c: Carry | undefined;
    try {
      c = JSON.parse(found.snapshot);
    } catch {}
    if (!c || c.v !== 1 || !c.current || (c.mode === "follow" && !settings.transitionOnly)) throw new Error("what was left of the session can't be read");
    s = new Session(c.mode === "follow");
    session = s;
    if (await s.adopt(c, found.alone)) return true;
    throw new Error("the song had ended, or TIDAL couldn't be put back on it");
  } catch (err) {
    warn("Couldn't pick the music back up", err);
    if (s) {
      await s.stop("couldn't pick the music back up", { quick: true }).catch(() => {});
      if (session === s) session = undefined;
    }
    await closeAnyMixer();
    return false;
  } finally {
    starting = false;
  }
};

export const stopSession = async (reason = "stopped", quick = false) => {
  const s = session;
  if (!s) return;
  session = undefined;
  const job = s.stop(reason, { quick }).catch((err) => warn("Stopping failed", err));
  const mine: Promise<unknown> = (stopping = job.finally(() => {
    if (stopping === mine) stopping = undefined;
  }));
  await mine;
  // With transitions only switched on, that's what's left when the DJ stops
  if (!s.follow) {
    followRetryAt = 0;
    later(applyTransitionOnly, 400);
  }
};

/**
 * Makes what's running match the "transitions only" setting: on, and nothing running, starts it; off,
 * and it's running, stops it. Called when the plugin loads (so it comes back after a restart), when the
 * setting changes, and every few seconds.
 */
let followRetryAt = 0;
export const applyTransitionOnly = () => {
  if (unloaded || starting || stopping) return;
  if (!settings.transitionOnly) {
    if (session?.follow) void stopSession("transitions only switched off", true);
    return;
  }
  if (session || Date.now() < followRetryAt) return;
  // (Not in a loop, should it keep failing)
  followRetryAt = Date.now() + 20000;
  void startSession("follow");
};
export const setTransitionOnly = (on: boolean) => {
  settings.transitionOnly = on;
  followRetryAt = 0;
  applyTransitionOnly();
};

/** Mashes the playing song up with another: one you name, or one the DJ finds. Starts the DJ if it isn't on */
export const mashup = async (query?: string) => {
  if (query && parseShare(query)) return playShared(query);
  if (!session || session.follow) await startSession("dj", true);
  await session?.mashup(query?.trim() || undefined);
};
export const switchUp = () => session?.switchUp();
/** A seek from the full screen: the DJ's session follows it (see Session.seekTo); false: no session to follow it */
export const seekTo = (time: number) => {
  if (!session || session.stopped) return false;
  session.seekTo(time);
  return true;
};

// ------------------ SHARED MASHUPS ------------------
// A mashup can be handed to someone else with the DJ as a short code: the song, where in it the mashup was asked
// for, the other song, and whether it was turned round ("DJ-MASHUP:<song>.<other>.<seconds>[.f]"). Their DJ puts the
// song on at that point and makes the mashup with that other song. What the DJ decides about a mashup comes from the
// two songs' sound, so it comes out the same, give or take where it starts by a beat or two.
const SHARE_RE = /DJ-MASHUP:(\d+)\.(\d+)\.(\d+)(\.f)?/i;
export const parseShare = (text: string) => {
  const m = SHARE_RE.exec(text.trim());
  return m ? { a: m[1], b: m[2], at: Number(m[3]), flipped: !!m[4] } : undefined;
};
/** The code for the mashup that is playing, or was last put together and is still on its way or playing; undefined: none */
export const shareCode = () => {
  const m = session && !session.stopped ? session.shareMash : undefined;
  if (!m) return undefined;
  const st = getStage();
  const on = [st?.current?.id, st?.incoming?.id, st?.planned?.deck?.id].filter(Boolean);
  if (!on.includes(m.a) && !on.includes(m.b)) return undefined;
  return `DJ-MASHUP:${m.a}.${m.b}.${Math.round(m.at)}${m.flipped ? ".f" : ""}`;
};
let sharing = false;
/** Plays a shared mashup (see parseShare): the song on at its place, the DJ on, the mashup made with the other song */
export const playShared = async (code: string) => {
  const m = parseShare(code);
  if (!m || sharing) return;
  sharing = true;
  try {
    setStatus({ busy: "Putting the shared mashup on", note: undefined });
    await ensureTracks([m.a, m.b]).catch(() => {});
    const a = trackInfo(m.a);
    const b = trackInfo(m.b);
    if (!a || !b) return void setStatus({ busy: undefined, note: "Couldn't find the songs of that mashup (not on TIDAL where you are?)" });
    log(`Shared mashup: ${a.artists[0]?.name} - ${a.title} from ${m.at}s, with ${b.artists[0]?.name} - ${b.title}${m.flipped ? ", the other version" : ""}`);
    // The song, at a moment before where it was asked for (the DJ needs it playing on its own first)
    if (session && !session.stopped) await stopSession("making way for a shared mashup", true);
    if (!(await playTrackAt(m.a, Math.max(0, m.at - 3)))) return void setStatus({ busy: undefined, note: "Couldn't put the first song of that mashup on" });
    await startSession("dj", true);
    const s = session as Session | undefined;
    if (!s || s.stopped) return;
    // (not waited for: it only returns once the mashup is over, and a turn round has to come in its build)
    const job = s.mashup(`id:${m.b}`).catch((err) => warn("Couldn't play the shared mashup", err));
    if (m.flipped) {
      // Turned round, the way it was shared: as soon as its build is playing
      for (let i = 0; i < 600 && !s.stopped; i++) {
        await new Promise((r) => setTimeout(r, 500));
        const tr = getStatus().transition;
        if (tr?.kind === "mashup" && tr.toId === m.b && s.mixer.now >= tr.swap + 0.3) {
          await s.flipMashup();
          break;
        }
      }
    }
    await job;
  } catch (err) {
    warn("Couldn't play the shared mashup", err);
    setStatus({ busy: undefined, note: "Couldn't play that mashup" });
  } finally {
    sharing = false;
  }
};
export const ask = (text: string) => session?.ask(text);
export const skip = () => session?.skip();
/** 0-1, how loud the DJ's voice is right now */
export const voiceLevel = () => session?.voiceLevel() ?? 0;
/** The voice volume setting changed */
export const applyVoiceVolume = () => void session?.applyVoiceVolume();
/**
 * How loud the singer and the rest of the playing song are, percent, and of the rest its drums, its bass and what
 * else there is (the full screen's small sliders). Back at 100 with every start of TIDAL
 */
export const getBalance = () => ({ ...balance });
export const setBalance = (part: BalanceName, percent: number) => {
  if (balanceUnable && part !== "vocals" && part !== "music") return;
  balance[part] = Math.max(0, Math.min(100, Math.round(percent)));
  session?.applyBalance();
};
/** The instrument sliders are open and under the mouse: the playing song is taken apart from now, so that they answer at once */
/** False once it is known that a song can't be taken apart on this computer (the vocals and the music still can) */
export const balanceInstruments = () => !balanceUnable;
export const warmBalance = () => {
  if (balanceUnable) return;
  const was = balanceWarm();
  balanceWarmUntil = Date.now() + 45_000;
  if (!was) session?.applyBalance();
};
/** What the full-screen view shows (see stage.ts): nothing while the DJ is off */
export const getStage = () => (session && !session.stopped ? session.stage() : undefined);
/** The other version of the mashup that is playing (see Session.flipMashup) */
export const flipMashup = async () => {
  await session?.flipMashup();
};
/** Stops the mashup that is playing (see Session.stopMashup): "a" stays on the song that was playing, "b" goes on with the other one. Whether it did */
export const stopMashup = async (keep: "a" | "b") => !!(await session?.stopMashup(keep));

/** A mashup under way, block by block as the mixer decides it, and how the taking out of the voices keeps up */
export const getMash = () => (session && !session.stopped && !session.mixer.gone && getStatus().transition?.kind === "mashup" ? session.mixer.feedState() : Promise.resolve(undefined));
/** A track's waveform for the full-screen view, once it is loaded in the mixer */
export const getWaveform = (id: string) => (session && !session.stopped && !session.mixer.gone ? session.mixer.waveform(id) : Promise.resolve(undefined));

/** The mixer's clock at what is being heard right now, seconds (it stands still while paused) */
export const mixerClock = () => (session ? session.mixer.now - session.mixer.latency : 0);

