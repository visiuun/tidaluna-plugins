// Decides how one track hands over to the next, the way a DJ would: where to leave the outgoing track,
// where to bring the incoming one in, and which kind of transition the two tracks allow.
import type { Analysis, Grid } from "./analysis";

export type PlanKind = "blend" | "drop" | "fade" | "cut" | "mashup";
export type MashWay = "voice" | "carry" | "layer";
/**
 * The DJ's tools. How the outgoing track leaves before a drop (what each sounds like: see the drop in mixer.page.js):
 *   sweep: filtered up and away            muffle: filtered down, as if a door closed on it
 *   brake: slowed to a stop like a record  spin: spun backwards
 *   roll: its last beat repeated, in halves, then quarters, then eighths
 *   gate: chopped on and off in time       echo: cut on the line, its last beat ringing on over the new track
 *   wash: into a reverb that rings on      stutter: echoed out a beat early, and the new track's first hit taps its way in
 *   hook: its singer's word struck on the beat, then the line it starts sung with no band under it, and the new track lands on
 *         the end of that line. Takes the voice taken out of the track (see planHook): never picked by the planner itself
 */
export type Move = "sweep" | "brake" | "muffle" | "roll" | "echo" | "spin" | "wash" | "gate" | "stutter" | "hook";
export const MOVES: Move[] = ["sweep", "brake", "muffle", "roll", "echo", "spin", "wash", "gate", "stutter", "hook"];
/**
 * How the two tracks of a blend cross. swap: the bass changes hands in the middle. filter: also thins the outgoing
 * track from below afterwards (two dense songs). muffle: the incoming track comes in muffled and opens up, and the
 * outgoing one closes down the same way after the bass has changed hands. echo: the outgoing track is cut on the
 * line where the incoming one's main section arrives, its last beat ringing on. roll: the same, after a bar of its
 * last beat repeated faster and faster.
 * And how a fade's outgoing track leaves: as it is (plain), into a reverb (wash), or closing down (muffle)
 */
export type Style = "swap" | "filter" | "muffle" | "echo" | "roll" | "wash" | "plain";
/** What the last transitions used, newest first: the next one of a kind takes another tool where the two tracks allow it */
export type Recent = { moves?: Move[]; blends?: Style[]; fades?: Style[] };
/** A tool asked for by name: taken where the two tracks allow it, whatever was used last */
export type Want = { move?: Move; style?: Style };
export type Plan = {
  kind: PlanKind;
  /** Position in the outgoing track (s) where the transition starts */
  aStart: number;
  /** Seconds from the start until the outgoing track is silent */
  duration: number;
  /** Position in the incoming track that starts playing */
  bStart: number;
  /** Seconds after the start when the incoming track starts (0 for blends and fades; the bar line for drops) */
  bAt: number;
  /** Seconds after the start when the incoming track counts as "now playing" */
  swapAt: number;
  // Beatmatched blends
  beats?: number;
  period?: number; // seconds per beat of the outgoing track
  speed?: number; // incoming track's tempo change during the overlap (input seconds per output second)
  glide?: number; // seconds over which the incoming track returns to its own tempo
  bassSwap?: number; // seconds after the start when the bass changes hands
  /** How the two cross (a blend) or how the outgoing one leaves (a fade): see Style */
  style?: Style;
  fadeIn?: number; // seconds over which the incoming track comes up
  fadeOutFrom?: number; // seconds after the start when the outgoing track starts to leave
  // Drops
  move?: Move;
  /** The incoming track's own beat (s), for a move made of its beats (stutter) */
  periodB?: number;
  // Mashups (see mixer.page.js). The two tracks meet `pre` seconds after the start; for `bars1` bars (the
  // build) one is heard over the other, and on the line that ends on the incoming one lands, whole. The
  // outgoing track's singer may ride on over it for `bars2` bars more. What has been taken out of the two
  // says what the build can be (`way`):
  //   voice: both tracks' voices. One's singer over the other's band (`bed`: whose band), until the
  //          listener turns it round
  //   carry: only the outgoing track's voice (the incoming one has no singer): it goes over the incoming
  //          track, which plays as it is
  //   layer: nothing (nobody sings). The incoming track's build plays on top of the outgoing one
  way?: MashWay;
  /** For a voice mashup: whose band plays (a: the outgoing track's, under the incoming one's singer; b: the other way round) */
  bed?: "a" | "b";
  /** ...and how far the incoming track's singer is moved in pitch, on its own, to be in the outgoing track's key (cents; the outgoing track's singer, over the incoming band, as far the other way) */
  voiceCents?: number;
  /** For a mashup: whether each song was heard singing where they meet, before it was set (a: the playing one, b: the other) */
  sings?: { a?: boolean; b?: boolean };
  pre?: number;
  bars1?: number;
  bars2?: number;
  /** A mashup: the incoming track's own bass is held back through the build and arrives with the landing (where it was there all along otherwise) */
  hold?: boolean;
  /** How loud the incoming track's voice is where it sings (RMS, as in the file): a faint one is brought up */
  voiceLevel?: number;
  /** The two tracks' separated parts, by the names the mixer keeps them under */
  stemsA?: string;
  stemsB?: string;
  /** ...which come in pieces of `seg` samples: piece i of a track is from its sample base + i * seg, and pieces from..to are the ones the mashup plays */
  /** A mashup: its singer is played with, as DJs do (a word struck on the beat before the line, the singer alone up to it, the hook over the drop): see HOOKS in mixer.page.js */
  hook?: boolean;
  stems?: { seg: number; a?: { base: number; from: number; to: number }; b?: { base: number; from: number; to: number } };
  note: string;
};

export type Mixing = "auto" | "crossfade" | "none";
export type Key = { tonic: number; mode: "major" | "minor" } | undefined;

const MATCH_LIMIT = 0.08;
const usable = (g: Grid | null | undefined): g is Grid => !!g && g.resid < 0.03 && g.inlierShare > 0.5 && g.contrast > 1.25 && g.count >= 12;
const snap = (g: Grid, t: number) => g.phase + Math.round((t - g.phase) / g.period) * g.period;

/** Camelot wheel position: neighbours (and relative major/minor) mix harmonically */
const camelot = (k: NonNullable<Key>) => {
  // Number: fifths from C major (8B) / A minor (8A)
  const n = k.mode === "major" ? ((k.tonic * 7) % 12) + 8 : (((k.tonic + 3) * 7) % 12) + 8;
  return { n: ((n - 1) % 12) + 1, major: k.mode === "major" };
};
export const keysClash = (a: Key, b: Key) => {
  if (!a || !b) return false;
  const ca = camelot(a);
  const cb = camelot(b);
  const d = Math.min((ca.n - cb.n + 12) % 12, (cb.n - ca.n + 12) % 12);
  if (ca.major === cb.major) return d > 1;
  return d > 0;
};

/** Bar line at or before t (bars from the analysis; extended on the grid outside them) */
const barAtOrBefore = (a: Analysis, g: Grid, t: number) => {
  let best: number | undefined;
  for (const b of a.bars) {
    if (b <= t + 0.02) best = b;
    else break;
  }
  if (best === undefined) {
    const first = a.bars[0] ?? a.firstBeat;
    const barLen = 4 * g.period;
    best = first - Math.ceil((first - t) / barLen - 1e-6) * barLen;
  }
  return snap(g, best);
};

/**
 * Whether bar `i` starts a four-bar phrase: four bars, or eight, or twelve, on from where the section it is in
 * started (a drop, a break, the drums coming in: see dsp.js). Songs keep count from there, not from their first
 * bar: a section of fourteen bars, or one bar of nothing before a drop, and every phrase after it is somewhere
 * else than one count through the whole track has it. Where the track has no such changes, the one count is all
 * there is.
 */
const startsPhrase = (a: Analysis, i: number) => {
  let from: number | undefined;
  for (const s of a.sections ?? []) if (s.bar >= 0 && s.bar <= i) from = s.bar;
  return from !== undefined ? (i - from) % 4 === 0 : (((i - a.phrasePhase) % 4) + 4) % 4 === 0;
};

/** The line where a four-bar phrase starts, at or before t: where arrangements change, and where a DJ comes in */
const phraseAtOrBefore = (a: Analysis, g: Grid, t: number) => {
  let best: number | undefined;
  a.bars.forEach((bar, i) => {
    if (bar <= t + 0.02 && startsPhrase(a, i)) best = bar;
  });
  const plain = barAtOrBefore(a, g, t);
  // Only when a phrase line is close by: otherwise the nearest bar line keeps the blend its intended length
  return best !== undefined && plain - best <= 8 * g.period + 0.05 ? snap(g, best) : plain;
};

/** Where the incoming track is brought in: the bar line where its sound starts */
const mixInPoint = (b: Analysis, g: Grid) => {
  const barLen = 4 * g.period;
  let t = snap(g, b.firstBeat);
  // Sound that starts before the first full bar (a pickup): take the bar before, if the track has it
  if (b.firstSound < t - 0.15) {
    if (t - barLen >= -0.01) t -= barLen;
    else while (t - g.period >= Math.max(0, b.firstSound - g.period)) t -= g.period;
  }
  return Math.max(0, t);
};

type Options = {
  mixing: Mixing;
  /** Earliest position in the outgoing track the transition may start (now + a little) */
  earliest: number;
  keyA?: Key;
  keyB?: Key;
  /** What the last transitions used: not the same tool again while another fits */
  recent?: Recent;
  want?: Want;
};

/** The first of `fitting` (best first) that isn't among the last ones used; if all of them are, the one used longest ago */
const fresh = <T>(fitting: T[], used: T[] | undefined): T | undefined => {
  const last = (used ?? []).slice(0, 3);
  return fitting.find((m) => !last.includes(m)) ?? [...fitting].sort((x, y) => last.indexOf(y) - last.indexOf(x))[0];
};

/** How loud bar `i` of a track is against the track at full level (dB, 0 and up: all of it is playing) */
const barLevel = (a: Analysis, i: number) => (i >= 0 && i < a.barEnergy.length ? a.barEnergy[i] - a.fullLevel : -99);
/** The bar that position t is in (-1: before the first) */
const barIndex = (a: Analysis, t: number) => {
  let i = -1;
  for (let k = 0; k < a.bars.length && a.bars[k] <= t + 0.05; k++) i = k;
  return i;
};
/** Whether the track is in full swing in the bar that ends at t (drums and all: something to repeat, chop or spin) */
const hotBefore = (a: Analysis, t: number) => barLevel(a, barIndex(a, t - 0.3)) >= -5;
/** ...and in the bar that starts at t (something that lands) */
const hotFrom = (a: Analysis, t: number) => barLevel(a, barIndex(a, t + 0.3)) >= -5;

/** A crossfade between tracks that hold no beat takes turns in how the outgoing one leaves: into a reverb, closing down, as it is */
const FADES: Style[] = ["wash", "muffle", "plain"];
const fadeStyle = (recent: Recent | undefined, want?: Want) => (want?.style && FADES.includes(want.style) ? want.style : (fresh(FADES, recent?.fades?.slice(0, 2)) ?? "plain"));
const FADE_HOW: Record<string, string> = { wash: ", the old one into a reverb", muffle: ", the old one closing down", plain: "" };

const fade = (a: Analysis, b: Analysis, earliest: number, seconds: number, note: string, style?: Style): Plan => {
  const end = a.lastSound;
  let d = Math.max(0.3, Math.min(seconds, end - earliest));
  let aStart = Math.max(earliest, end - d);
  // A track that fades itself out: come in while it's still audible rather than after it has gone
  if (a.fadeOut && a.outroStart > earliest && a.outroStart < end - 2) {
    aStart = Math.max(aStart - 2, Math.min(aStart, a.outroStart + 2));
    d = Math.min(d, end - aStart);
  }
  return { kind: "fade", aStart, duration: d, bStart: b.firstSound, bAt: 0, swapAt: d / 2, style, note: note + (FADE_HOW[style ?? "plain"] ?? "") };
};

const cut = (a: Analysis, b: Analysis, earliest: number, note: string): Plan => {
  const aStart = Math.max(earliest, a.lastSound - 0.06);
  return { kind: "cut", aStart, duration: 0.06, bStart: b.firstSound, bAt: 0.03, swapAt: 0.03, note };
};

/**
 * Tempos too far apart to blend: the two tracks never play together. The outgoing one leaves over the beats
 * before a bar line, and the incoming one lands on that line with its own first beat. How it leaves is one of
 * the DJ's moves (see Move), the one that suits the two tracks best that wasn't used the last few times:
 * a track in full swing can be repeated, chopped or spun back, one that has thinned out goes into a reverb or
 * an echo; a move that builds up (a roll, a gate, a stutter) wants a new track that lands with something; the
 * tempo going up is a release (filtered thinner, rolled), going down a stop (braked, spun back, muffled).
 *   aCut: the bar line; room: seconds available before it; longest: the most beats a move may take
 */
type DropAt = {
  aCut: number;
  room: number;
  longest: number;
  pA: number;
  /** The incoming track's own beat */
  pB: number;
  bStart: number;
  recent?: Recent;
  want?: Want;
  where: string;
  /** The outgoing track is in full swing up to the line, and its grid is on its kick */
  hotA: boolean;
  kickA: boolean;
  /** The incoming track starts in full swing, on a kick */
  hotB: boolean;
  kickB: boolean;
};
const drop = ({ aCut, room, longest, pA, pB, bStart, recent, want, where, hotA, kickA, hotB, kickB }: DropAt): Plan | undefined => {
  // The long moves take two bars (one when two would run past five seconds, or there's no room)
  let long = 0;
  for (const n of [8, 4]) {
    if (!long && n <= longest && n * pA <= 5 && n * pA <= room) long = n;
  }
  // A brake takes about as long as a record does to stop, and so does spinning one back
  const short = pA < 0.6 ? 2 : 1;
  const fits = (beats: number) => (beats * pA <= room ? beats : 0);
  // (a stutter: the outgoing track is echoed out a beat or two before the line, and the new one's first beat fills the last of them)
  const before = pB <= pA * 1.05 ? 1 : 2;
  const length: Record<Move, number> = {
    sweep: long,
    muffle: long,
    wash: long,
    roll: hotA && kickA ? long : 0,
    gate: hotA && long ? 4 : 0,
    brake: fits(short),
    spin: hotA ? fits(short) : 0,
    echo: fits(1),
    stutter: hotB && kickB && pB <= 0.75 ? fits(before + 1) : 0,
    hook: 0,
  };
  const up = pB < pA;
  let order: Move[];
  if (hotA && hotB) order = up ? ["roll", "echo", "gate", "spin", "sweep", "stutter", "muffle", "brake", "wash"] : ["spin", "echo", "brake", "roll", "muffle", "stutter", "gate", "sweep", "wash"];
  else if (hotA) order = up ? ["echo", "wash", "sweep", "spin", "muffle", "brake"] : ["echo", "brake", "wash", "muffle", "spin", "sweep"];
  else if (hotB) order = up ? ["sweep", "echo", "stutter", "wash", "muffle", "brake"] : ["muffle", "echo", "stutter", "brake", "wash", "sweep"];
  else order = up ? ["wash", "echo", "sweep", "muffle", "brake"] : ["wash", "echo", "muffle", "brake", "sweep"];
  const move =
    want?.move && length[want.move] > 0
      ? want.move
      : fresh(
          order.filter((m) => length[m] > 0),
          recent?.moves,
        );
  if (!move) return undefined;
  const beats = length[move];
  const L = beats * pA;
  const over = `over ${beats} beat${beats > 1 ? "s" : ""}`;
  const how: Record<Move, string> = {
    sweep: `filtered away ${over}`,
    muffle: `muffled ${over}`,
    wash: `into a reverb ${over}`,
    roll: `its last beat repeated faster and faster ${over}`,
    gate: `chopped in time ${over}`,
    brake: `record brake ${over}`,
    spin: `spun back ${over}`,
    echo: "cut with an echo",
    stutter: `echoed out ${before} beat${before > 1 ? "s" : ""} early, the new track tapping its way in`,
    hook: "",
  };
  return { kind: "drop", move, aStart: aCut - L, duration: L, bStart, bAt: L, swapAt: L, beats, period: pA, periodB: pB, note: `${how[move]}, new track lands on ${where}, ${(60 / pA).toFixed(1)} → ${(60 / pB).toFixed(1)} BPM` };
};

const barAtOrAfter = (a: Analysis, g: Grid, t: number) => {
  const bar = barAtOrBefore(a, g, t);
  return bar >= t - 0.02 ? bar : bar + 4 * g.period;
};

/** The next four-bar phrase line from t on, if one is coming within two bars; else the next bar line */
const phraseAtOrAfter = (a: Analysis, g: Grid, t: number) => {
  const bar = barAtOrAfter(a, g, t);
  const i = a.bars.findIndex((x, k) => x >= t - 0.02 && startsPhrase(a, k));
  return i >= 0 && a.bars[i] - bar <= 8 * g.period + 0.05 ? Math.max(bar, snap(g, a.bars[i])) : bar;
};

type NowOptions = {
  mixing: Mixing;
  /** Position in the outgoing track from which the move may start */
  from: number;
  keyA?: Key;
  keyB?: Key;
  /** What the last transitions used: not the same tool again while another fits */
  recent?: Recent;
  want?: Want;
};

/**
 * How a blend's two tracks cross (see Style). Where the incoming track's main section arrives on the line the bass
 * changes hands on, and comes up by 3 dB or more there, that line is a landing: the outgoing track can be cut on it
 * (with an echo, or after a roll if it is still in full swing with its grid on its kick). Otherwise the bass swap
 * as it always was (filtered for two dense songs) takes turns with the muffled one.
 *   swapBeat: the beat of the window the bass changes hands on; bodyAt: the beat the incoming track's main section starts on
 */
const blendStyle = (a: Analysis, b: Analysis, gA: Grid, aStart: number, bStart: number, pA: number, pB: number, beats: number, swapBeat: number, bodyAt: number, dense: boolean, recent: Recent | undefined, want?: Want): Style => {
  const fitting: Style[] = [];
  const line = aStart + swapBeat * pA;
  const landing = bodyAt === swapBeat && swapBeat >= 8 && swapBeat <= beats - 4;
  if (landing) {
    const at = barIndex(b, bStart + bodyAt * pB + 0.3);
    const lift = barLevel(b, at) - barLevel(b, at - 1);
    if (lift >= 3 && barLevel(b, at) >= -5) {
      // (a roll is a build: what it builds up to has to be as loud as what it is made of, each against its own track's loudness)
      const before = barIndex(a, line - 0.3);
      const pays = before >= 0 && b.barEnergy[at] - b.loud >= a.barEnergy[before] - a.loud - 2;
      if (pays && gA.onKick && hotBefore(a, line)) fitting.push(lift >= 6 ? "roll" : "echo", lift >= 6 ? "echo" : "roll");
      else fitting.push("echo");
    }
  }
  fitting.push(dense ? "filter" : "swap", "muffle");
  if (want?.style && fitting.includes(want.style)) return want.style;
  return fresh(fitting, recent?.blends?.slice(0, landing ? 2 : 1)) ?? "swap";
};
/** A blend that ends on the line its style cuts the outgoing track on (echo, roll): the window is only as long as that */
const cutOnLine = (plan: Plan, pA: number, swapBeat: number): Plan => {
  if (plan.style !== "echo" && plan.style !== "roll") return plan;
  const d = swapBeat * pA;
  return { ...plan, duration: d, beats: swapBeat, swapAt: d, bassSwap: d, fadeIn: d, fadeOutFrom: d, note: `${plan.note}; the old one ${plan.style === "roll" ? "rolls into" : "is cut with an echo on"} beat ${swapBeat}, where the new one's main section lands` };
};

/**
 * A move to the next track right away (the DJ button, a request) instead of at the outgoing track's own
 * mix-out point. It is still a DJ's move: the incoming track comes in on the next phrase or bar line,
 * locked to the beat, over eight bars (four if the keys clash) with the outgoing one filtered thin, since
 * it is in full swing. Tempos too far apart to match get a drop on the next bar line (see drop).
 */
export const planNow = (a: Analysis, b: Analysis, opts: NowOptions): Plan => {
  const { from } = opts;
  const remaining = a.lastSound - from;
  if (opts.mixing === "none" || remaining < 1.2) return { kind: "cut", aStart: Math.min(from, a.lastSound - 0.06), duration: 0.06, bStart: b.firstSound, bAt: 0.03, swapAt: 0.03, note: opts.mixing === "none" ? "mixing off" : "no time left" };
  const fadeNow = (seconds: number, note: string, style?: Style): Plan => {
    const d = Math.max(0.3, Math.min(seconds, remaining));
    return { kind: "fade", aStart: from, duration: d, bStart: b.firstSound, bAt: 0, swapAt: d / 2, style, note: note + (FADE_HOW[style ?? "plain"] ?? "") };
  };
  if (opts.mixing === "crossfade") return fadeNow(4, "crossfade only");

  // In the middle of a track the grid fitted to all of it is the one to go by; near the end, the tail's
  const whole = usable(a.grid) ? a.grid : null;
  const tail = usable(a.tail) ? a.tail : null;
  const gA = from > a.lastSound - 60 ? (tail ?? whole) : (whole ?? tail);
  const gB = usable(b.head) ? b.head : usable(b.grid) ? b.grid : null;
  if (!gA || !gB) return fadeNow(5, "no steady beat", fadeStyle(opts.recent, opts.want));

  const pA = gA.period;
  let mult = 1;
  let speed = gB.period / pA;
  for (const m of [2, 0.5]) {
    const v = (gB.period * m) / pA;
    if (Math.abs(Math.log(v)) < Math.abs(Math.log(speed))) {
      speed = v;
      mult = m;
    }
  }
  const pB = gB.period * mult;
  const bIn = mixInPoint(b, gB);
  const introBeats = Math.max(0, Math.round((b.introEnd - bIn) / pB));

  if (Math.abs(speed - 1) <= MATCH_LIMIT) {
    const bar = barAtOrAfter(a, gA, from);
    const phrase = phraseAtOrAfter(a, gA, from);
    for (const beats of keysClash(opts.keyA, opts.keyB) ? [16, 8] : [32, 16, 8]) {
      for (const aStart of phrase > bar + 0.05 ? [phrase, bar] : [bar]) {
        if (aStart + beats * pA > a.lastSound + 0.5 * pA) continue;
        const duration = beats * pA;
        // A long lead-in is skipped so that the incoming track's main section arrives as the window ends
        let bStart = bIn;
        if (introBeats > beats) bStart = bIn + Math.min(Math.floor(60 / pB / 4) * 4, Math.floor((introBeats - beats) / 4) * 4) * pB;
        const bodyAt = Math.round((b.introEnd - bStart) / pB / 4) * 4;
        const middle = Math.round(beats / 2 / 8) * 8 || Math.round(beats / 2 / 4) * 4;
        const swapBeat = bodyAt >= beats * 0.3 && bodyAt < middle ? bodyAt : middle;
        const stretched = Math.abs(speed - 1) > 2e-5;
        // (the outgoing track is in full swing: thinned out after the handover, or one of the other ways)
        const style = blendStyle(a, b, gA, aStart, bStart, pA, pB, beats, swapBeat, bodyAt, beats >= 16, opts.recent, opts.want);
        return cutOnLine(
          {
            kind: "blend",
            aStart,
            duration,
            bStart,
            bAt: 0,
            swapAt: swapBeat * pA,
            beats,
            period: pA,
            speed,
            glide: stretched ? Math.min(32 * pA, 16) : 0,
            bassSwap: swapBeat * pA,
            fadeIn: swapBeat * pA * 0.85,
            fadeOutFrom: swapBeat * pA,
            style,
            note: `${style === "muffle" ? "muffled " : ""}${beats}-beat (${Math.round(beats / 4)}-bar) blend right away at ${(60 / pA).toFixed(1)} BPM, bass swap on beat ${swapBeat}, incoming ${speed >= 1 ? "+" : ""}${((speed - 1) * 100).toFixed(1)}%${mult !== 1 ? ` (${mult}x time)` : ""}, intro ${introBeats} beats`,
          },
          pA,
          swapBeat,
        );
      }
    }
  }

  // Tempos too far apart (or no room left): the outgoing track leaves over the next beats, and the new one
  // lands on the bar line after them. Kept short, since this was asked for right now.
  const aCut = barAtOrAfter(a, gA, from + pA);
  if (aCut > a.lastSound - 0.1) return fadeNow(3, "too close to the end");
  let bStart = bIn;
  if (introBeats > 16) bStart = bIn + Math.floor((introBeats - 16) / 4) * 4 * pB;
  const at = (line: number) =>
    drop({ aCut: line, room: line - from, longest: 4, pA, pB: gB.period, bStart, recent: opts.recent, want: opts.want, where: "the next bar", hotA: hotBefore(a, line), kickA: !!gA.onKick, hotB: hotFrom(b, bStart), kickB: !!gB.onKick });
  let plan = at(aCut);
  // (A bar further on, if that's what it takes not to leave the way the last two did: there is room for more of the moves there)
  const later = aCut + 4 * pA;
  const lately = opts.recent?.moves?.slice(0, 2) ?? [];
  if (plan?.move && lately.includes(plan.move) && later <= a.lastSound - 0.1) {
    const other = at(later);
    if (other?.move && !lately.includes(other.move)) plan = other;
  }
  return plan ?? fadeNow(3, "no room for a move");
};

export const planTransition = (a: Analysis, b: Analysis, opts: Options): Plan => {
  const { earliest } = opts;
  const remaining = a.lastSound - earliest;
  if (opts.mixing === "none" || remaining < 1.2) return cut(a, b, earliest, opts.mixing === "none" ? "mixing off" : "no time left");
  if (opts.mixing === "crossfade") return fade(a, b, earliest, 6, "crossfade only");

  const gA = usable(a.tail) ? a.tail : usable(a.grid) ? a.grid : null;
  const gB = usable(b.head) ? b.head : usable(b.grid) ? b.grid : null;
  // Tracks without a steady grid (ambient, classical, rubato, a tempo that moves): a plain crossfade suits them best
  if (!gA || !gB) return fade(a, b, earliest, 7, "no steady beat", fadeStyle(opts.recent, opts.want));

  const pA = gA.period;
  // The incoming tempo may relate as double or half time
  let mult = 1;
  let speed = gB.period / pA;
  for (const m of [2, 0.5]) {
    const s = (gB.period * m) / pA;
    if (Math.abs(Math.log(s)) < Math.abs(Math.log(speed))) {
      speed = s;
      mult = m;
    }
  }
  const pB = gB.period * mult; // incoming seconds per outgoing beat, at its own tempo
  // Up to 8% apart the incoming track can be brought to the same tempo and still sound like itself
  const matchable = Math.abs(speed - 1) <= MATCH_LIMIT;

  const bIn = mixInPoint(b, gB);
  const introBeats = Math.max(0, Math.round((b.introEnd - bIn) / pB));
  const lastBar = barAtOrBefore(a, gA, a.lastSound - 0.25 * pA);
  const outro = snap(gA, Math.min(a.outroStart, lastBar));
  const outroBeats = Math.max(0, Math.round((a.lastSound - outro) / pA));

  if (matchable) {
    // A DJ's blend, the way Spotify's mixes do it: sixteen bars where both tracks play locked to one
    // beat. The window ends where the outgoing track runs out of song, and (when the incoming track has
    // the intro for it) where the incoming track's own main section starts, so that section lands just as
    // the old track leaves. Volumes move gradually across the whole window; the bass changes hands on a
    // bar line so there are never two basslines.
    const tail = Math.floor(Math.min(outroBeats, 16) / 4) * 4;
    let blendEnd = outro + tail * pA;
    const hardEnd = Math.min(a.lastSound + 0.5 * pA, lastBar + 4 * pA);
    while (blendEnd > hardEnd + 1e-3) blendEnd -= 4 * pA;
    // Not before the outgoing track has had its own main section for a while
    const notBefore = Math.max(earliest + 0.5, Math.min(a.introEnd + 16 * pA, blendEnd - 16 * pA));

    // Two songs in full swing with no intro or outro between them: sixteen bars of both is too much.
    // Those get eight bars at most, with the outgoing one filtered thin from the start so the incoming
    // one's vocals have room.
    const dense = introBeats < 16 && outroBeats < 16;
    for (let n = dense ? 32 : 64; n >= 16; n /= 2) {
      if (n * pA > 36) continue;
      if (n > 32 && keysClash(opts.keyA, opts.keyB)) continue;
      const aStart = phraseAtOrBefore(a, gA, blendEnd - n * pA + 0.02);
      const beats = Math.round((blendEnd - aStart) / pA);
      if (aStart < notBefore || beats < n - 4 || beats > n + 8) continue;
      const duration = beats * pA;
      // The incoming window ends where its main section starts, when its intro is long enough for that
      let bStart = bIn;
      // (A long lead-in is skipped so its end meets the end of the window, up to a minute of it)
      if (introBeats > beats) bStart = bIn + Math.min(Math.floor(60 / pB / 4) * 4, Math.floor((introBeats - beats) / 4) * 4) * pB;
      const bodyAt = Math.round(((b.introEnd - bStart) / pB) / 4) * 4;
      // The bass (and with it the kick) changes hands on the phrase line in the middle: the first half
      // is the old track with the new one's percussion over it, the second half the new track's low end
      // with the old one thinning out above it. If the incoming main section arrives a little earlier
      // than that, the swap happens there.
      const middle = Math.round(beats / 2 / 8) * 8 || Math.round(beats / 2 / 4) * 4;
      const swapBeat = bodyAt >= beats * 0.3 && bodyAt < middle ? bodyAt : middle;
      const stretched = Math.abs(speed - 1) > 2e-5;
      const style = blendStyle(a, b, gA, aStart, bStart, pA, pB, beats, swapBeat, bodyAt, dense, opts.recent, opts.want);
      return cutOnLine(
        {
          kind: "blend",
          aStart,
          duration,
          bStart,
          bAt: 0,
          swapAt: swapBeat * pA,
          beats,
          period: pA,
          speed,
          glide: stretched ? Math.min(32 * pA, 16) : 0,
          bassSwap: swapBeat * pA,
          fadeIn: swapBeat * pA * 0.85,
          fadeOutFrom: swapBeat * pA,
          style,
          note: `${style === "filter" ? "filtered " : style === "muffle" ? "muffled " : ""}${beats}-beat (${Math.round(beats / 4)}-bar) blend at ${(60 / pA).toFixed(1)} BPM, bass swap on beat ${swapBeat}, incoming ${speed >= 1 ? "+" : ""}${((speed - 1) * 100).toFixed(1)}%${mult !== 1 ? ` (${mult}x time)` : ""}, intro ${introBeats} / outro ${outroBeats} beats`,
        },
        pA,
        swapBeat,
      );
    }
    // No room for a long one: an eight-beat blend on the last bars
    {
      const aStart = barAtOrBefore(a, gA, blendEnd - 8 * pA + 0.02);
      if (aStart >= earliest + 0.5) {
        const stretched = Math.abs(speed - 1) > 2e-5;
        const duration = Math.round((blendEnd - aStart) / pA) * pA;
        return {
          kind: "blend",
          aStart,
          duration,
          bStart: bIn,
          bAt: 0,
          swapAt: duration / 2,
          beats: Math.round(duration / pA),
          period: pA,
          speed,
          glide: stretched ? Math.min(32 * pA, 16) : 0,
          bassSwap: Math.round(duration / pA / 2) * pA,
          fadeIn: duration * 0.5,
          fadeOutFrom: duration * 0.4,
          note: `short ${Math.round(duration / pA)}-beat blend at ${(60 / pA).toFixed(1)} BPM, incoming ${speed >= 1 ? "+" : ""}${((speed - 1) * 100).toFixed(1)}%`,
        };
      }
    }
    // Too close to the end for a real blend: a quick beatmatched four-beat handover
    {
      const aStart = barAtOrBefore(a, gA, Math.min(blendEnd, hardEnd) - 4 * pA + 0.02);
      if (aStart >= earliest + 0.5 && aStart + 4 * pA <= a.lastSound + 0.75 * pA) {
        const stretched = Math.abs(speed - 1) > 2e-5;
        return {
          kind: "blend",
          aStart,
          duration: 4 * pA,
          bStart: bIn,
          bAt: 0,
          swapAt: 2 * pA,
          beats: 4,
          period: pA,
          speed,
          glide: stretched ? Math.min(32 * pA, 16) : 0,
          bassSwap: 2 * pA,
          note: `quick 4-beat handover at ${(60 / pA).toFixed(1)} BPM, incoming ${speed >= 1 ? "+" : ""}${((speed - 1) * 100).toFixed(1)}%`,
        };
      }
    }
  }

  // Tempos too far apart to match: the outgoing track leaves ahead of a bar line, and the next one lands on it
  let aCut: number;
  if (outroBeats >= 8) aCut = outro + 8 * pA;
  else if (outroBeats >= 4) aCut = outro + 4 * pA;
  else aCut = lastBar;
  if (aCut > a.lastSound - 0.1) aCut = lastBar;
  if (aCut - pA < earliest + 0.3) return fade(a, b, earliest, 5, "past the mix-out point");
  let bStart = bIn;
  // Don't follow a hard cut with a long sparse intro
  if (introBeats > 16) bStart = bIn + Math.floor((introBeats - 16) / 4) * 4 * pB;
  return (
    drop({ aCut, room: aCut - earliest - 0.3, longest: 8, pA, pB: gB.period, bStart, recent: opts.recent, want: opts.want, where: "the bar", hotA: hotBefore(a, aCut), kickA: !!gA.onKick, hotB: hotFrom(b, bStart), kickB: !!gB.onKick }) ??
    fade(a, b, earliest, 5, "past the mix-out point")
  );
};

// ------------------ OUT BY THE SINGER ------------------
/** How long before its line the singer's way out may begin: a word up to six beats before it, struck four times, and a little in hand */
export const HOOK_BEATS = 11;
/**
 * The lines of the outgoing track its singer could leave it on (see the move "hook"), between `from` and where the track has
 * wound down: where its four-bar phrases start. Which of them a singer really sings up to is for the mixer to find out
 * (see hookAt in mixer.page.js). Undefined: one of the two has no beat to do it on.
 */
export const hookLines = (a: Analysis, b: Analysis, from: number): { lines: number[]; beat: number } | undefined => {
  const gA = usable(a.grid) ? a.grid : usable(a.tail) ? a.tail : null;
  const gB = usable(b.head) ? b.head : usable(b.grid) ? b.grid : null;
  if (!gA || !gB) return undefined;
  const last = Math.min(a.lastSound - 0.2, a.outroStart + 8 * gA.period);
  const lines: number[] = [];
  a.bars.forEach((bar, i) => {
    if (bar >= from + HOOK_BEATS * gA.period && bar <= last && startsPhrase(a, i)) lines.push(snap(gA, bar));
  });
  return { lines, beat: gA.period };
};
/** Where a track is landed on out of nothing: a line near its start that it comes up on. Not more than `until` seconds into it */
const landingOf = (b: Analysis, g: Grid, until: number) => {
  const body = barAtOrBefore(b, g, b.introEnd + 0.05);
  const start = mixInPoint(b, g);
  const places = [start, body, ...(b.sections ?? []).map((s) => barAtOrBefore(b, g, s.t + 0.05))].filter((t) => t >= start - 0.05 && t <= until).sort((x, y) => x - y);
  // (a line the track comes up on, best with everything in; and the sooner the better, a decibel for every twelve seconds of it)
  const worth = (t: number) => {
    const i = barIndex(b, t + 0.3);
    const rise = Math.max(0, Math.min(10, barLevel(b, i) - Math.max(-20, barLevel(b, i - 1))));
    const section = (b.sections ?? []).find((s) => Math.abs(s.t - t) < g.period);
    return Math.max(-12, barLevel(b, i)) + 0.5 * Math.max(i > 0 ? rise : 0, Math.min(10, section?.rise ?? 0)) - t / 12;
  };
  return [...places].sort((x, y) => worth(y) - worth(x))[0] ?? start;
};
/** The outgoing track left on the line at `aCut` by its singer (the move "hook"); `stems`: its voice, taken out */
export const planHook = (a: Analysis, b: Analysis, aCut: number, stemsA: string, stems: NonNullable<Plan["stems"]>): Plan | undefined => {
  const gA = usable(a.grid) ? a.grid : usable(a.tail) ? a.tail : null;
  const gB = usable(b.head) ? b.head : usable(b.grid) ? b.grid : null;
  if (!gA || !gB) return undefined;
  const L = HOOK_BEATS * gA.period;
  if (aCut - L < 0) return undefined;
  const bStart = landingOf(b, gB, Math.min(60, 0.3 * b.lastSound));
  return { kind: "drop", move: "hook", aStart: aCut - L, duration: L, bStart, bAt: L, swapAt: L, beats: HOOK_BEATS, period: gA.period, periodB: gB.period, stemsA, stems, note: `left by its singer on the line at ${aCut.toFixed(1)}s, new track lands at ${bStart.toFixed(1)}s of it, ${(60 / gA.period).toFixed(1)} → ${(60 / gB.period).toFixed(1)} BPM` };
};
