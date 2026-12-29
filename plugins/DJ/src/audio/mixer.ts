// TIDAL's side of the mixer. The mixer itself (mixer.page.js) runs in a process of its own; this drives
// it and mirrors what the session needs to know without asking: the audio clock and where each deck is.
import dspSource from "file://./dsp.js";
import pageSource from "file://./mixer.page.js";
import { cachedAnalysis, storeAnalysis, type Analysis, type Section } from "./analysis";
import { mixerAdopt, mixerCall, mixerCarried, mixerCarry, mixerClose, mixerOpen, mixerTrackUrl } from "../native";
import type { Move, Plan, Style } from "./plan";
import { jingleStyle } from "../config";
import { log } from "../log";
import { normGain, trackStream } from "./source";

type Spoken = { voiceStart: number; voiceEnd: number; start?: number; voice: number; music: number; under: number; /** when the jingle before the line starts, if it has one */ jingle?: number };

export type Loaded = { id: string; duration: number; analysis: Analysis; /** False while a placeholder stands in for the real analysis */ analysed: boolean };
/** A spoken line: 16-bit mono PCM (base64), levelled and trimmed */
export type Clip = { key: string; pcm: string; rate: number; duration: number };

/** How long a song that is waited for may take to arrive before a smaller file of it is asked for instead (ms) */
const LOSSLESS_WAIT = 8000;

type MapPoint = { t: number; pos: number; rate: number };

/** One track's side of a mashup: its beat, a bar line, which of every four bars starts a phrase, and the stretch of it that may be used (seconds) */
export type MashSide = {
  period: number;
  bar0: number;
  phrase: number;
  body: number;
  from: number;
  last: number;
  /** Where the track changes (see dsp.js): a mashup lands on these */
  sections?: Section[];
  /** Its grid is on its kick drum, to the millisecond */
  kick?: boolean;
  /** The other song: moved into key as it is, not its singer alone */
  whole?: boolean;
  /** The playing song: the name its voice is kept under as far as it has been taken out, and how far ahead the mashup may land (seconds) */
  stems?: string;
  horizon?: number;
  /** The other song: how much of it is voice, second by second, as far as it has been listened to: [second, share] (see meet.ts) */
  heard?: [number, number][];
  /** ...and whether it was asked for (and is being waited for): then the sooner its build starts the better, by a lot */
  hurry?: boolean;
  /** ...and the longest build there is time to make (bars; none: as long as it goes) */
  most?: number;
  /** ...or whether it is a transition, the other song being the next one: then the later in the playing song the better */
  leave?: boolean;
  /** The other song: the latest place in it to land on (seconds) */
  until?: number;
  /** (a track read at double or half time) */
  every?: number;
};
/** How two tracks go together (see mashMatch in mixer.page.js) */
export type MashFit = {
  ok: boolean;
  /** Why not: the tempos are too far apart, there's no room left in the track, or (said by the session, see mashVerdict) the notes or the drums don't go together */
  why?: "tempo" | "tuning" | "room" | "ending" | "notes" | "drums" | "voice";
  /** How well one track's bass fits the other's notes, bar by bar (-1 to 1), and for each of the two parts */
  fit: number;
  halves: [number, number];
  /** The same for the other eleven keys the second track could have been in: the middle one, and how many score lower */
  median: number;
  beaten: number;
  /** How alike the notes the two are made of are where they meet (-1 to 1: the same key or its relative is 0.8 in the middle), over the build alone, and the most any other key would have made of them */
  notes: number;
  notesBuild: number;
  notesElsewhere: number;
  /** ...and over the eight bars after the landing, where the playing song's singer may ride on */
  rideNotes: number;
  /** What it lands on in each song (a: the playing one's own drop, the start of one of its sections, a phrase line or half of one; b: the other's drop, section, or where its intro ends), how far the other's bass rises there (dB), and how much of the playing song's build is sung (where its voice has been taken out) */
  at: { a: "drop" | "section" | "phrase" | "half"; b: "drop" | "section" | "body" | "phrase"; lift: number; sung?: number };
  /** Where it lands in each song (seconds into it) */
  landA: number;
  landB: number;
  /** Both tracks' grids are on their kicks: nothing was read off the drums */
  onKicks: boolean;
  /** How much of each song's notes fall outside the other song's scale there (0-1): the second track's, then the first's */
  outside: [number, number];
  /** In how many of the places looked at the two songs' drums could be read against each other */
  locked: [number, number];
  bars: number;
  /** How well each track's own bass and top agree (what a perfect fit would score) */
  self: [number, number];
  rhythm: number;
  semitones: number;
  pitch: number;
  joins: number;
  speed: number;
  off: number;
  /** How far its singer is moved on its own to be in key, the song itself staying where it is (cents; 0: not) */
  voice: number;
  /** The build, and how many bars the playing song's singer may ride on for after the landing (0: none) */
  bars1: number;
  bars2: number;
  aPos: number;
  bPos: number;
  shift: number;
  lags: number[];
  tempo: [number, number];
  tuning: [number, number];
  clarity: [number, number];
  /** Milliseconds spent reading the two tracks' notes, and on the matching itself */
  ms?: [number, number];
  ways?: { k: number; joins: number; fit: number; notes: number }[];
  pattern?: number[];
};

const placeholder = (duration: number): Analysis => ({
  v: 0,
  duration,
  firstSound: 0,
  lastSound: duration,
  loud: -12,
  bpm: 120,
  steady: false,
  pulse: 0,
  grid: null,
  head: null,
  tail: null,
  barPhase: 0,
  barConf: 0,
  phrasePhase: 0,
  bars: [],
  barEnergy: [],
  sections: [],
  fullLevel: 0,
  firstBeat: 0,
  introEnd: 0,
  outroStart: duration,
  introBars: 0,
  outroBars: 0,
  fadeOut: false,
  key: { tonic: 0, mode: "major", conf: 0 },
  tuning: 0,
});

const NOTES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
// How clear a key has to be (the lead of the best fit over the next) for the jingle to say major or minor: under this
// the runner-up can be the same key note in the other mode, and the wrong third is the one thing that would clash
const JINGLE_SURE = 0.03;
let nextDeck = 0;
/** A deck in the mixer, with a local copy of its timeline */
/** A part of a song that is taken out of it for the full screen's sliders: its voice, drums or bass */
export type BalPart = "v" | "d" | "b";
export class Deck {
  readonly ref: string;
  map: MapPoint[] = [];
  stopAt = Infinity;
  gain = 1;
  disposed = false;
  /** `ref`: the name of a deck that is already in the mixer (one picked up again, see Mixer.adopt) */
  constructor(
    readonly loaded: Loaded,
    ref?: string,
  ) {
    this.ref = ref ?? `d${nextDeck++}`;
    // (new decks are numbered on from the ones that are there)
    const n = ref ? Number(ref.slice(1)) : NaN;
    if (Number.isFinite(n)) nextDeck = Math.max(nextDeck, n + 1);
  }
  get id() {
    return this.loaded.id;
  }
  get analysis() {
    return this.loaded.analysis;
  }
  get started() {
    return this.map.length > 0;
  }
  /** Track position (s) at mixer time t */
  positionAt(t: number) {
    if (!this.map.length) return 0;
    let p = this.map[0];
    for (const m of this.map) if (m.t <= t) p = m;
    return p.pos + Math.max(0, t - p.t) * p.rate;
  }
  /** Mixer time at which the track reaches `pos` */
  timeAt(pos: number) {
    if (!this.map.length) return Infinity;
    let p = this.map[0];
    for (const m of this.map) if (m.pos <= pos) p = m;
    return p.t + (pos - p.pos) / p.rate;
  }
  get endTime() {
    return this.timeAt(this.loaded.duration);
  }
}

/** One stretch of a mashup as the mixer decided it (on its clock): how loud each song's two halves are (a voice
 * mashup: `top` its voice, `low` its band; a layered one: `top` all but its bass, `low` its bass), and who sang there */
export type MashBlock = { from: number; to: number; a: { top: number; low: number }; b: { top: number; low: number }; what: string; sings?: { a: boolean; b: boolean }; cut?: boolean; /** it starts where the listener turned the mashup round */ turned?: boolean };
/** `bed`: whose band plays (a: the song that was playing, with the other's singer over it; b: the other way round); `flippable`: it can be turned round right now */
export type MashArrangement = { halves: "voice" | "bass"; from: number; end: number; /** the line the other song lands on (the end of the build) */ land?: number; planned: number; per?: number; bar?: number; bed?: "a" | "b"; flippable?: boolean; blocks: MashBlock[] };
/** How loud a track is, `rate` times a second: its peaks and its average, 0-255 */
export type Wave = { rate: number; peak: number[]; rms: number[] };

type Reply = { ok: boolean; latency?: number; result?: any; error?: string; gone?: boolean; now: number; running: boolean; decks?: Record<string, { map: MapPoint[]; stopAt: number | null; gain: number }>; level?: number; voice?: number; revived?: { count: number; how: string } };

export class Mixer {
  /** How often the mixer had to start its audio again by itself, and what it took (see KEPT GOING in mixer.page.js) */
  revived?: { count: number; how: string };
  private baseNow = 0;
  private basePerf = 0;
  running = false;
  /** Seconds between the mixer's clock and what's actually heard */
  latency = 0;
  level = 0;
  voice = 0;
  /** The mixer's process died or was closed */
  gone = false;
  readonly decks = new Set<Deck>();
  private clips = new Set<string>();
  private nextToken = 0;

  /** The mixer's audio clock, mirrored here (it only advances while playing) */
  get now() {
    return this.running ? this.baseNow + (performance.now() - this.basePerf) / 1000 : this.baseNow;
  }

  private async call<T = any>(method: string, args: Record<string, unknown> = {}): Promise<T> {
    const sent = performance.now();
    if (this.hostId === undefined) throw new Error("The DJ's mixer isn't open");
    const reply = JSON.parse(await mixerCall(method, JSON.stringify(args), this.hostId)) as Reply;
    const received = performance.now();
    if (reply.gone) this.gone = true;
    if (typeof reply.now === "number" && !reply.gone) {
      // The reply was stamped somewhere between sending and receiving: assume the middle
      this.baseNow = reply.now;
      this.basePerf = (sent + received) / 2 + (received - sent) / 4;
      this.running = reply.running;
    }
    if (reply.revived) this.revived = reply.revived;
    if (reply.level !== undefined) this.level = reply.level;
    if (typeof reply.latency === "number") this.latency = Math.min(0.5, Math.max(0, reply.latency));
    if (reply.voice !== undefined) this.voice = reply.voice;
    if (reply.decks) {
      for (const d of this.decks) {
        const info = reply.decks[d.ref];
        if (!info) continue;
        d.map = info.map;
        d.stopAt = info.stopAt ?? Infinity;
        d.gain = info.gain;
      }
    }
    if (!reply.ok) throw new Error(reply.error ?? "mixer error");
    return reply.result as T;
  }

  /** The id of this mixer's page in the host (see mixer.native.ts) */
  private hostId?: number;
  async open() {
    this.hostId = await mixerOpen(pageSource);
    await this.call("init", { dsp: dspSource });
  }
  async close() {
    this.gone = true;
    // Only ever its own: never the mixer of a session that started meanwhile
    if (this.hostId !== undefined) await mixerClose(this.hostId).catch(() => {});
  }

  // ------------------ CARRIED OVER ------------------
  // The mixer plays on when TIDAL's page dies or is reloaded, and is picked up again by the DJ in the page
  // that comes back (see CARRIED OVER in mixer.native.ts)
  /** A mixer the page before this one left playing, if there is one: what its session knew, and for how long it has been on its own (ms) */
  static carried() {
    return mixerCarried(pageSource);
  }
  /** What a session would need to pick this mixer up again if the page went now ("": nothing) */
  carry(snapshot: string) {
    if (this.hostId !== undefined && !this.gone) mixerCarry(snapshot, this.hostId).catch(() => {});
  }
  /**
   * Takes the carried mixer over. Returns its decks (as they are in it right now: where each is in its
   * track, and when it stops), the tracks loaded in it, and the volume it is set to (percent).
   */
  async adopt() {
    this.hostId = await mixerAdopt();
    const inv = await this.call<{ volume?: number; decks: { ref: string; track: string }[]; tracks: { id: string; duration: number }[] }>("inventory");
    const durations = new Map(inv.tracks.map((t) => [t.id, t.duration]));
    const decks: Deck[] = [];
    for (const d of inv.decks) {
      const duration = durations.get(d.track);
      if (duration === undefined) {
        // (its track has been unloaded: it was on its way out)
        this.call("dispose", { deck: d.ref }).catch(() => {});
        continue;
      }
      const known = await cachedAnalysis(d.track);
      const loaded: Loaded = { id: d.track, duration, analysis: known ?? placeholder(duration), analysed: !!known };
      if (!known)
        this.call<{ analysis: unknown }>("analyse", { id: d.track })
          .then(async (a) => {
            loaded.analysis = await storeAnalysis(d.track, a.analysis);
            loaded.analysed = true;
          })
          .catch(() => {});
      const deck = new Deck(loaded, d.ref);
      this.decks.add(deck);
      decks.push(deck);
    }
    await this.status();
    return { decks, tracks: inv.tracks.map((t) => t.id), volume: Math.round(Math.max(0, Math.min(1, Number(inv.volume) || 0)) * 100) };
  }
  /** Refreshes the clock and levels */
  status() {
    return this.call("status");
  }
  /** A loaded track's waveform (see waveform in mixer.page.js) */
  waveform(id: string, rate = 20) {
    return this.call<Wave>("waveform", { id, rate });
  }
  setVolume(percent: number, muted: boolean) {
    return this.call("setVolume", { percent, muted });
  }
  /** How loud the DJ's voice is (percent of its usual level) */
  setVoiceVolume(percent: number) {
    return this.call("setVoiceVolume", { percent });
  }
  /** Plays out of the output device of that name (undefined: the system's default); see setOutput in mixer.page.js */
  setOutput(name: string | undefined, reopen = false) {
    return this.call<{ sink: string; changed?: boolean }>("setOutput", { name, reopen });
  }
  suspend() {
    return this.call("suspend");
  }
  resume() {
    return this.call("resume");
  }

  // ------------------ TRACKS ------------------
  /**
   * Loads a track into the mixer: fetched, decoded and (the first time) analysed there. `playFirst`: it is waited for
   * right now, so a lossless file that would take longer than LOSSLESS_WAIT to arrive is left for the one a third its size
   */
  async load(id: string, quality: "LOSSLESS" | "HIGH", hintBpm: number | undefined, tidalNormalizes: boolean, playFirst = false): Promise<Loaded> {
    if (!playFirst || quality !== "LOSSLESS") return this.loadAs(id, quality, hintBpm, tidalNormalizes, playFirst);
    try {
      return await this.loadAs(id, quality, hintBpm, tidalNormalizes, true, LOSSLESS_WAIT);
    } catch (err) {
      if (!/too slow a connection/.test(String((err as Error)?.message ?? err))) throw err;
      log(`The lossless file of ${id} would take too long on this connection: playing it in High (320 kbps) instead`);
      return this.loadAs(id, "HIGH", hintBpm, tidalNormalizes, true);
    }
  }
  private async loadAs(id: string, quality: "LOSSLESS" | "HIGH", hintBpm: number | undefined, tidalNormalizes: boolean, playFirst: boolean, within?: number): Promise<Loaded> {
    const t0 = performance.now();
    const stream = await trackStream(id, quality);
    const tInfo = performance.now() - t0;
    const known = await cachedAnalysis(id);
    const url = await mixerTrackUrl(`t${this.nextToken++}-${id}`, { urls: stream.urls, encryptionType: stream.encryptionType, keyId: stream.keyId, cacheKey: `${id}-${stream.quality}`, within });
    const r = await this.call<{ duration: number; analysis?: unknown; ms?: { fetch: number; decode: number; analyse: number } }>("load", { id, url, gain: normGain(stream, tidalNormalizes), hintBpm, analyse: !known && !playFirst });
    if (!known && playFirst) {
      // The track has to start now: a stand-in until the real analysis arrives a few seconds later
      const loaded: Loaded = { id, duration: r.duration, analysis: placeholder(r.duration), analysed: false };
      this.call<{ analysis: unknown }>("analyse", { id, hintBpm })
        .then(async (a) => {
          loaded.analysis = await storeAnalysis(id, a.analysis);
          loaded.analysed = true;
        })
        .catch(() => {});
      log(`Loaded ${id} in ${Math.round(performance.now() - t0)}ms to play right away (fetch ${r.ms?.fetch}, decode ${r.ms?.decode}), analysing meanwhile`);
      return loaded;
    }
    const analysis = known ?? (await storeAnalysis(id, r.analysis));
    log(`Loaded ${id} in ${Math.round(performance.now() - t0)}ms (stream info ${Math.round(tInfo)}, fetch ${r.ms?.fetch}, decode ${r.ms?.decode}, analysis ${known ? "cached" : r.ms?.analyse})`);
    return { id, duration: r.duration, analysis, analysed: true };
  }
  unload(id: string) {
    return this.call("unload", { id }).catch(() => {});
  }
  /** `pitch`: how much of the speed is plain resampling (the part that moves the pitch); left out, as much of it as sounds untouched */
  async stretch(id: string, x0: number, speed: number, holdOut: number, glideOut: number, pitch?: number) {
    const key = `${id}:${x0}:${speed.toFixed(6)}:${holdOut}:${glideOut}${pitch ? `:${pitch.toFixed(6)}` : ""}`;
    const r = await this.call<{ joins?: number; bassJoins?: number; cached?: boolean }>("stretch", { key, id, x0, speed, holdOut, glideOut, pitch });
    if (!r.cached)
      log(
        `Tempo of ${id} moved ${((speed - 1) * 100).toFixed(2)}%${pitch ? `, pitch ${(1200 * Math.log2(pitch)).toFixed(0)} cents` : ""}: ${r.joins ? `varispeed plus ${r.joins} joins${r.bassJoins ? ` (${r.bassJoins} in the bass)` : ""}` : "varispeed only, nothing cut"}`,
      );
    return key;
  }
  /** Leaves a stretch of a track (or, by its key, of a tempo-shifted lead-in) where the vocal separator picks it up under `job` */
  stemOut(job: string, what: { id?: string; key?: string }, from: number, to: number) {
    return this.call<{ from: number; samples: number }>("stemOut", { job, ...what, from, to });
  }
  /**
   * Picks the voice up again and keeps it as piece `index` of the set `name` (its voice, and with `band`
   * the rest): of what was handed over, from sample `from`, the `keep` samples after the first `skip`.
   * `voice`: how much of each second of the piece is voice (0-1)
   */
  stemIn(job: string, name: string, what: { id?: string; key?: string }, from: number, piece: { skip: number; keep: number; index: number; band: boolean }) {
    return this.call<{ seconds: number; voice: number[]; /** how loud the voice is in each second (RMS) */ level: number[] }>("stemIn", { job, name, ...what, from, ...piece });
  }
  /** The voices of the set `name` are wanted `cents` higher as well (lower, below zero; 0: no longer): a singer brought into the other song's key */
  stemShift(name: string, cents: number) {
    return this.call("stemShift", { name, cents }).catch(() => {});
  }
  stemDrop(name: string) {
    return this.call("stemDrop", { name }).catch(() => {});
  }
  /**
   * How loud a song's singer, drums, bass and the rest of it are, 0-1 (all 1: as it is), and which parts ("v" voice,
   * "d" drums, "b" bass) are kept ready whatever the levels. See VOCALS AND MUSIC in mixer.page.js
   */
  setBalance(levels: { vocals: number; drums: number; bass: number; other: number }, warm: BalPart[] = []) {
    return this.call("setBalance", { ...levels, warm }).catch(() => {});
  }
  /** The piece of a playing song of which parts are wanted next for that (samples from..to of track `id`: `count` pieces), if any */
  balWant() {
    return this.call<{ want: { id: string; index: number; from: number; to: number; parts: BalPart[]; count: number } | null }>("balWant");
  }
  /** Picks up parts of `count` pieces from piece `index` on: each is under `job`.<part>, the first piece starting `skip` samples in */
  balGive(job: string, id: string, index: number, count: number, skip: number, parts: BalPart[]) {
    return this.call("balGive", { job, id, index, count, skip, parts });
  }
  /** How the pieces of a mashup under way have been arriving */
  feedState() {
    return this.call<{
      /** what each block of the last mashup was, in the order they were played */ arrangement?: string[];
      /** when the mixer ended the last mashup early, if it did (on its clock; 0: it didn't) */ cut?: number;
      /** ...because it was stopped (see mashStop), and which song was left: then `cut` is where */ stopped?: "a" | "b";
      /** the last mashup, block by block as it is decided */ plan?: MashArrangement;
      feeds: { name: string; wanted: number; played: number; late: number; missed: number; /** the least time a piece arrived before it was heard, seconds */ spare: number | null }[];
    }>("feedState", {});
  }
  /** How track `b` would best go on top of track `a` (both loaded), and how good a mashup that makes */
  mashMatch(a: string, b: string, A: MashSide, B: MashSide, free: boolean, exact = false) {
    return this.call<MashFit>("mashMatch", { a, b, A, B, free, exact });
  }
  /**
   * Of the lines at `lines` (seconds into a track whose voice is kept under `name`), the ones its singer can leave it on (see the
   * move "hook" in plan.ts), best first. `beat` in seconds
   */
  hookAt(name: string, lines: number[], beat: number) {
    return this.call<{ at: number; score: number; how: string }[]>("hookAt", { name, lines, beat });
  }
  /** Turns the mashup that is playing round (the other song's band, the other singer), from the next bar line */
  mashFlip() {
    return this.call<{ ok: boolean; bed?: "a" | "b"; at?: number; /** why not: only one version (one), not started (early), about to land (late), still turning from the last time (busy), no mashup (none) */ why?: "one" | "early" | "late" | "busy" | "none" }>("mashFlip", {});
  }
  /**
   * Ends the mashup that is playing on its next bar line two beats away or more, with one of its songs left whole: "a"
   * the song that was playing (it plays on to its own end), "b" the other one (as at the mashup's own end)
   */
  mashStop(keep: "a" | "b") {
    return this.call<{ ok: boolean; keep?: "a" | "b"; /** the bar line it ends on (on the mixer's clock) */ at?: number; /** why not: not started yet (early), in its last bar (late), ended already (over), no mashup (none) */ why?: "early" | "late" | "over" | "none" }>("mashStop", { keep });
  }
  dropStretch(key: string) {
    return this.call("dropStretch", { key }).catch(() => {});
  }
  private async ensureClip(clip: Clip) {
    if (this.clips.has(clip.key)) return;
    await this.call("clip", { key: clip.key, pcm: clip.pcm, rate: clip.rate });
    this.clips.add(clip.key);
    if (this.clips.size > 30) this.clips.delete(this.clips.values().next().value!);
  }

  // ------------------ DECKS ------------------
  createDeck(loaded: Loaded) {
    const d = new Deck(loaded);
    this.decks.add(d);
    // (the jingle in this song's key, made ahead of the line that may come over it)
    const sting = this.jingle(d);
    if (sting.jingle && sting.tonic !== undefined) this.call("jinglePrep", sting).catch(() => {});
    return d;
  }
  async startAlone(deck: Deck, pos: number, when?: number, fade?: number) {
    return (await this.call<{ start: number }>("startAlone", { deck: deck.ref, track: deck.id, pos, when, fade })).start;
  }
  transition(a: Deck, b: Deck, plan: Plan, t0: number, stretchKey?: string) {
    return this.call<{ swap: number; end: number; bStart: number; nudgeMs?: number; beatShift?: number; bassBeat?: number; move?: Move; style?: Style; first?: number; mid?: number; lift?: number; levels?: { voice: number; band: number }; /** how the singer left (the move "hook") */ said?: string }>("transition", { a: a.ref, b: b.ref, track: b.id, plan, t0, stretchKey });
  }
  /** The DJ speaks, optionally over a deck that fades away and/or into a deck that starts under the line */
  async talk(clip: Clip, opts: { a?: Deck; t0?: number; b?: Deck; pos?: number; intro?: number }) {
    await this.ensureClip(clip);
    const sting = this.jingle(opts.a, opts.b);
    return this.spoke(await this.call<Spoken>("talk", { clip: clip.key, a: opts.a?.ref, t0: opts.t0, b: opts.b?.ref, track: opts.b?.id, pos: opts.pos, intro: opts.intro, ...sting }), sting);
  }
  /**
   * The DJ's jingle, if one comes before its lines (its style), and what it takes from the song it comes
   * over (the one going out, the one playing, or the one about to come in): its key note (C if there is no
   * song), whether it is minor, whether the key is clear enough to say so (`sure`: the jingle's chord is
   * left open otherwise), and how far the song is from concert pitch (`cents`)
   */
  private jingle(a?: Deck, b?: Deck) {
    const now = this.now;
    const playing = [...this.decks].filter((d) => !d.disposed && d.started && d.stopAt > now);
    const deck = a ?? playing[playing.length - 1] ?? b;
    const analysis = deck?.loaded.analysed ? deck.analysis : undefined;
    const key = analysis?.key;
    const style = jingleStyle();
    return { jingle: style === "off" ? undefined : style, tonic: key?.tonic, minor: key?.mode === "minor", sure: (key?.conf ?? 0) >= JINGLE_SURE, cents: analysis?.tuning ?? 0 };
  }
  /** Notes how a line sits against the music, and the key its jingle was in */
  private spoke(r: Spoken, sting?: { tonic?: number; minor?: boolean; sure?: boolean; cents?: number }) {
    const db = (v: number) => (20 * Math.log10(Math.max(v, 1e-6))).toFixed(1);
    if (r.jingle !== undefined) {
      const cents = Math.round((sting?.cents ?? 0) / 5) * 5;
      const key = sting?.tonic === undefined ? "C (no song to take a key from)" : `${NOTES[sting.tonic]}${sting.sure ? (sting.minor ? " minor" : " major") : " (major or minor unclear: its chord left open)"}${cents ? `, ${cents > 0 ? "+" : ""}${cents} cents` : ""}`;
      log(`Jingle in ${key}, ${(r.voiceStart - r.jingle).toFixed(2)}s before the line`);
    }
    log(`Voice level: speaking at ${db(r.voice)} dBFS, the music at full ${db(r.music)} dBFS and ${db(r.music * r.under)} under the voice: the words are ${db(r.voice / (r.music * r.under))} dB above it`);
    return r;
  }
  async bringIn(b: Deck, pos: number, intro: number, voiceStart: number, voiceEnd: number) {
    return (await this.call<{ start: number }>("bringIn", { b: b.ref, track: b.id, pos, intro, voiceStart, voiceEnd })).start;
  }
  kill(deck: Deck, fade = 0.1) {
    return this.call("kill", { deck: deck.ref, fade }).catch(() => {});
  }
  dispose(deck: Deck) {
    if (deck.disposed) return;
    deck.disposed = true;
    this.decks.delete(deck);
    this.call("dispose", { deck: deck.ref }).catch(() => {});
  }
  stopVoice(fade = 0.12) {
    return this.call("stopVoice", { fade }).catch(() => {});
  }
  /** A line over the music, now or at `at`: the music eases down under it, the line starts a moment into that, and the music comes back after it. `withJingle`: false for a line that goes without the DJ's jingle before it */
  async aside(clip: Clip, at?: number, withJingle = true) {
    await this.ensureClip(clip);
    const jingle = withJingle ? this.jingle() : {};
    const dip = await this.call<{ voiceAt: number }>("dipMusic", { seconds: clip.duration + 0.2, at, ...jingle });
    return this.spoke(await this.call<Spoken>("talk", { clip: clip.key, t0: dip.voiceAt, ...jingle }), jingle);
  }
  /** Everything eases down under the voice from now on. Returns when the line should start (on the mixer's clock) */
  async duckAll() {
    return (await this.call<{ voiceAt: number }>("duckAll", this.jingle()).catch(() => undefined))?.voiceAt;
  }
  killAll(fade = 0.12) {
    return this.call("killAll", { fade }).catch(() => {});
  }
}

export const closeAnyMixer = () => mixerClose().catch(() => {});
