// THE STAGE: the DJ full screen, in TIDAL's own look (its fonts, colours and controls, from TIDAL's design tokens where
// the page has them), with everything the DJ does shown as it happens:
//   - the cover of what's playing, as big as there is room for (it makes room when the DJ talks, or a mix is shown)
//   - a mix coming up: the cover moves aside and the next one comes out of "Up next" beside it, two decks, with what
//     the DJ worked out for the two between them (their tempos and how far one is moved to meet the other, their keys,
//     the kind of mix and its length, how the drums were lined up); just before the mix they come together in the
//     middle and merge into one cover, on which the mix is played out the way the cover in TIDAL's player plays it
//     (see cover.ts: the same transition, drawn by the same worker, on the mixer's clock); after it, one cover again
//   - a mashup: the same, with both songs shown for as long as the two play together
//   - the breakdown underneath: both tracks on one timeline as the mixer plays them, each split into its top and its
//     bass (or, in a mashup, its voice and its band), each half lit for as long as it is heard; the tempo each is
//     heard at (slowed down or sped up to meet the other, and back); every move marked where it happens: the mix in,
//     the filter, the bass swap, the drop, the glide back, the way out; their beats ticked off against each other
//   - picking music: records flick past over the cover; a new set: its name comes up, its tracks land in "Up next"
//   - what the DJ says, the way TIDAL shows lyrics
//   - a track's name carries TIDAL's marks for it (explicit, made with AI, an upload, Dolby Atmos)
//   - on top: TrueTaste's thumbs for what is playing (when that plugin is there), the DJ's buttons, and its panel
//     (requests, the voice, how much it talks); they go out of sight while the mouse is still
// It never changes TIDAL's window: no full screen of the browser's own (TIDAL uses that for its now-playing view, and
// leaving it from here took TIDAL out of that view half-way). It covers the window, and is gone again when closed.
import type { LunaUnload } from "@luna/core";
import type { MashArrangement, MashBlock, Wave } from "./audio/mixer";
import { copyText } from "./clipboard";
import { lightenPage, restorePage } from "./lighten";
import { lookingForMusic, type CoverTransition, type Stage, type StageDeck, type Status } from "./session";

/** What has a small slider of its own by the volume: the singer and the music, and of the music its drums, its bass and the rest */
export type BalancePart = "vocals" | "music" | "drums" | "bass" | "other";
export type StageSource = {
  status: () => Status;
  onStatus: (fn: (s: Status) => void) => () => void;
  stage: () => Stage | undefined;
  /** A loaded track's waveform */
  waveform: (id: string) => Promise<Wave | undefined>;
  /** A mashup under way: block by block as the mixer decides it, and how far ahead the taking out of the voices is */
  mash: () => Promise<Mash | undefined>;
  /** The DJ's name ("Bella") */
  persona: () => string;
  cover: (trackId: string) => Promise<string | undefined>;
  /** Where the cover transitions are to be drawn while the stage is open (see coverFxStage in cover.ts); undefined: closed */
  fxSurface: (img: HTMLImageElement | undefined) => void;
  start: () => void;
  startFollow: () => void;
  switchUp: () => void;
  /** A mashup of what's playing with a song the DJ picks for it */
  mashup: () => void;
  /** The other version of the mashup that is playing: the other song's band, and the other singer */
  flipMashup: () => void;
  /** Ends the mashup that is playing on its next bar line: "a" stays on the song that was playing, "b" goes on with the other one */
  stopMashup: (keep: "a" | "b") => void;
  /** The code that hands the mashup that is on to someone else with the DJ (see playShared in session.ts); undefined: none */
  shareMashup: () => string | undefined;
  /** How TIDAL marks a track: explicit, made with AI, an upload, in Dolby Atmos */
  marks: (trackId: string) => Promise<Marks | undefined>;
  /**
   * TrueTaste's thumbs on what is playing: which is pressed (0: neither; undefined: TrueTaste isn't there, or nothing
   * is playing), and pressing one (again takes it back; a thumbs down also skips the song, as TrueTaste has it)
   */
  feedback: { state: () => 1 | -1 | 0 | undefined; give: (v: 1 | -1) => void };
  /** The DJ's panel (requests, the voice, how much it talks, transitions only): opened under `anchor`, or closed if it is open there */
  panel: { toggle: (anchor: HTMLElement) => void; isOpen: () => boolean; close: () => void };
  skip: () => void;
  /** TIDAL's own controls: play/pause, back and next, where in the track, the volume */
  player: {
    playing: () => boolean;
    toggle: () => void;
    previous: () => void;
    /** The next song, whatever the DJ is doing (the full DJ's own next; with transitions only or the DJ off, TIDAL's) */
    next: () => void;
    seek: (seconds: number) => void;
    volume: () => { percent: number; muted: boolean };
    setVolume: (percent: number) => void;
  };
  /** The singer and the rest of the playing song, each at a level of its own (percent of what it is). `usable`: the DJ's mixer is what plays (it is the one that can) */
  balance: { now: () => Record<BalancePart, number>; set: (part: BalancePart, percent: number) => void; usable: () => boolean; /** the instrument sliders are open and under the mouse */ warm: () => void; /** false where this computer can't take a song apart: no arrow then */ instruments: () => boolean };
  stop: () => void;
  /** What the full screen takes from other plugins, when they are there (see THROUGH): their backdrop, TIDAL's lyrics, 3D Cover's depth on the cover */
  guests: () => { backdrop: boolean; lyrics: boolean; cover3d: boolean };
  setLyrics: (on: boolean) => void;
  /** Has TIDAL's own now-playing view up underneath: for a backdrop drawn in it ("bg"), or on its lyrics ("lyr"); "" puts it back as it was */
  under: (want: "" | "bg" | "lyr") => void;
};

export type Marks = { explicit?: boolean; ai?: boolean; upload?: boolean; atmos?: boolean };
export type Mash = { plan?: MashArrangement; cut?: number; /** ended where it was stopped, with that song left (then `cut` is where) */ stopped?: "a" | "b"; feeds: { wanted: number; played: number; late: number; missed: number; spare: number | null }[] };

const R = "visiuun-dj-stage";
// TIDAL's design tokens, with their values as fallbacks
const T = {
  display: `"Square Sans Display VF", "Square Sans Display", Helvetica, Arial, sans-serif`,
  text: `"Square Sans Text VF", "Square Sans Text", Helvetica, Arial, sans-serif`,
  secondary: "var(--wave-color-solid-contrast-darker, #afafb6)",
  tertiary: "var(--wave-color-solid-contrast-darkest, #787887)",
  accent: "var(--wave-color-solid-accent-fill, #3fe)",
  ultraThin: "var(--wave-color-opacity-contrast-fill-ultra-thin, #ffffff1a)",
  material: "var(--wave-color-material-dark, #25252580)",
};
type RGB = [number, number, number];
const WHITE: RGB = [255, 255, 255];
const ACCENT: RGB = [51, 255, 238];
const clamp = (v: number, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, v));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const smooth = (t: number) => t * t * (3 - 2 * t);
const ease = (dt: number, speed: number) => 1 - Math.exp(-dt * speed);
const GLIDE = "cubic-bezier(.2, .8, .2, 1)";
/**
 * How long before a mix the two decks show (s), and how long the two covers take to come together (s). A mix that
 * comes up with less than SPLIT_MIN to go (one asked for right now: a switch-up, a request) isn't worth moving the
 * covers apart for, only to bring them back together at once: the next cover goes under the playing one instead.
 */
/** How far past the top of the page what is moved up to it goes (px): see where the backdrop is moved up */
const OVER = 2;
const LEAD = 20;
const TRAVEL = 2.6;
const SPLIT_MIN = 7;

// What stays in sight of TIDAL's page while the full screen shows through to it (see THROUGH)
const LYRICS = '[data-test="now-playing-lyrics"]';
const BACKDROPS = ".now-playing-background-container, .global-background-container";
/** Marks what lies on the page beside TIDAL's own while the full screen is see-through (see showThrough) */
const UNDER = "data-visiuun-dj-under";
/** On the lyrics' panel while the full screen is see-through; "lyr" while the line being sung is shown */
const SHOWN = "data-visiuun-dj-shown";
const KEPT = `.now-playing-background-container, .now-playing-background-container *, .global-background-container, .global-background-container *, .visiuun-dj-stage-under, .visiuun-dj-stage-under *, ${LYRICS}, ${LYRICS} *`;

const css = `
  .${R} { position: fixed; inset: 0; z-index: 2147483000; background: #000; color: #fff; overflow: hidden; display: none; font-family: ${T.text}; font-size: 14px; line-height: 20px; font-weight: 500; -webkit-font-smoothing: antialiased; user-select: none; }
  .${R}.open { display: block; animation: ${R}-in .3s ease both; }
  @keyframes ${R}-in { from { opacity: 0; } to { opacity: 1; } }
  .${R} * { box-sizing: border-box; }
  .${R} .bg, .${R}-under .bg { position: absolute; inset: -120px; }
  /* (a small picture that is blurred as it is drawn, once, see blurInto. A blur in the style is worked out again for
     every frame on which anything over it moves: the whole screen's worth, which is a lot for a laptop's graphics) */
  .${R} .bg canvas, .${R}-under .bg canvas { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; opacity: 0; transition: opacity 2s ease; }
  .${R} .bg canvas.on, .${R}-under .bg canvas.on { opacity: .7; }
  .${R} .shade, .${R}-under .shade { position: absolute; inset: 0; background: linear-gradient(180deg, rgba(0,0,0,.3) 0%, rgba(0,0,0,.5) 55%, rgba(0,0,0,.85) 100%); }

  /* THROUGH. What other plugins draw in TIDAL's own now-playing view (Radiant Lyrics: its backdrop, and the lyrics) is not
     drawn again here: the full screen is see-through there, and everything else of TIDAL's page is out of sight meanwhile.
     The backdrop is behind all of it. Of the lyrics there is one line, the one being sung, under the song's name: the
     panel they are in is made a line or two tall and put there (where and how big: see sizeUnder), its other lines
     unseen, the line in the middle. It is still that panel, and still its line, moving as it is sung. */
  /* TIDAL's page is out of sight for as long as the full screen is open, not only while it is see-through. It used to
     be the class for "see-through" that hid it, and a class put on or taken off the body for a rule about everything
     under it has the browser work out the style of every element of the page again: 6046 of them, 89 ms in one go,
     measured in TIDAL on 2026-12-22, whenever a song's lyrics came or went. Opening and closing still cost that,
     once; turning see-through now only touches the few things that show. */
  body.${R}-on #wimp, body.${R}-on #wimp *:not(${KEPT}) { visibility: hidden !important; }
  /* (...and what lies on the page beside it while it is see-through: the DJ's own caption by the player bar, other
     plugins' floating things. Not the DJ's panel, which opens over the full screen. Each is marked by showThrough) */
  [${UNDER}], [${UNDER}] * { visibility: hidden !important; }
  body.${R}-through.${R}-bg #wimp .now-playing-background-container, body.${R}-through.${R}-bg #wimp .global-background-container { visibility: visible !important; }
  body.${R}-on #wimp ${LYRICS} { opacity: 0 !important; pointer-events: none !important; transition: opacity .45s ease, transform .35s ease !important; transform-origin: 0 0 !important; }
  /* (the panel is marked itself when it is to show, by showThrough: a rule that went by the body's class would be
     looked up again on everything of TIDAL's that has a data-test name, some 900 things) */
  body.${R}-on #wimp ${LYRICS}[${SHOWN}] { visibility: visible !important; }
  body.${R}-on #wimp ${LYRICS}[${SHOWN}="lyr"] { opacity: 1 !important; }
  /* (How the lyrics are set out goes by whether the full screen is open, not by whether it is see-through, for the
     reason above: rules for a button, for anything named with data-test, or for a class with "_footer_" in it are
     looked up again on every element that could be one, which is nearly all of TIDAL's page. They do no harm while
     the lyrics are out of sight.) */
  /* (what the panel is in cuts off whatever leaves its place) */
  body.${R}-on #wimp [data-test="new-now-playing"] :is([class*="_panelWrapper_"], [class*="_contentInner_"]) { overflow: visible !important; }
  body.${R}-on #wimp ${LYRICS} :is(.rl-wbw-line, [data-test="lyrics-line"]) { text-align: center !important; transform-origin: 50% 50% !important; padding-left: 20px !important; padding-right: 20px !important; }
  body.${R}-on #wimp ${LYRICS} .rl-wbw-line { transition: opacity .35s ease, scale .7s, filter .4s !important; }
  body.${R}-on #wimp ${LYRICS} .rl-wbw-line:not(.rl-wbw-line-active) { opacity: 0 !important; }
  /* (TIDAL's own lines, where no plugin draws them: the one being sung is the one it marks; its dots before the first line stay) */
  body.${R}-on #wimp ${LYRICS} [data-test="lyrics-line"] { transition: opacity .35s ease !important; }
  body.${R}-on #wimp ${LYRICS} [data-test="lyrics-line"]:not([data-current]) { opacity: 0 !important; }
  body.${R}-on #wimp ${LYRICS} [data-test="lyrics-intro"]:not([class*="_active_"]) { opacity: 0 !important; }
  body.${R}-on #wimp ${LYRICS} [class*="_footer_"] { display: none !important; }
  body.${R}-on #wimp ${LYRICS} :is(.rl-wbw-bg-container, .rl-wbw-translation) { text-align: center !important; transform-origin: 50% 50% !important; }
  /* (Radiant Lyrics' three dots for a stretch nobody sings in: in the middle too. They are in a row of their own
     between two lines, as wide as a line, and it is that row which has them at one end) */
  body.${R}-on #wimp ${LYRICS} .rl-kf-break { justify-content: center !important; }
  body.${R}-on #wimp ${LYRICS} button { display: none !important; }
  /* STILL. TIDAL's page goes on under the full screen as if it were looked at: its spinners turn, its dots pulse, the
     DJ's own button in the player bar turns its colours. Nothing of that can be seen, and an animation that runs has
     the browser put the whole window together again for every frame the screen shows (180 a second on a fast one,
     where the full screen itself asks for 60: measured in TIDAL on 2026-12-22, 151 a second). So while the full
     screen is open, what is under it and doesn't show through stands still, and carries on where it was afterwards.
     (Not the lyrics or a plugin's backdrop, which do show; nor what moves by script, like TIDAL's progress bar,
     which costs nothing of the kind.) */
  body.${R}-on #wimp *:not(${KEPT}), body.${R}-on #wimp *:not(${KEPT})::before, body.${R}-on #wimp *:not(${KEPT})::after { animation-play-state: paused !important; }
  .${R} { transition: background-color .6s ease; }
  .${R} .bg { transition: opacity .6s ease; }
  .${R}.through { background: transparent; }
  .${R}.through.guest-bg .bg { opacity: 0; }
  .${R}.through.guest-bg .shade { background: linear-gradient(180deg, transparent 0, transparent calc(var(--my, 60%) + 90px), rgba(0,0,0,.55) 100%); }
  /* (with no backdrop of another plugin's, the full screen's own is put under the lyrics, in TIDAL's view, the way
     a plugin puts its backdrop there: see placeBg) */
  .${R}-under { position: absolute; left: 0; right: 0; bottom: 0; top: 0; z-index: 0; overflow: hidden; pointer-events: none; background: #000; }
  body.${R}-through #wimp .${R}-under { visibility: visible !important; }
  .${R} .icon.toggle { width: 36px; height: 36px; }
  .${R} .icon.toggle.on { background: #fff; color: #000; }
  .${R} .icon.toggle.on:hover { background: var(--wave-color-solid-contrast-dark, #e4e4e7); }

  /* (one column, the width of the window: a long queue in "Up next" is cut off at its edge, it never widens the page) */
  .${R} .frame { position: absolute; inset: 0; display: grid; grid-template-columns: minmax(0, 1fr); grid-template-rows: 64px 1fr 0px 120px 72px; padding: 0 56px 20px; }
  .${R} .frame > * { min-width: 0; }
  .${R} .top { position: relative; display: flex; align-items: center; gap: 12px; min-width: 0; }
  .${R} .top .sp { flex: 1; }
  .${R} .icon { width: 40px; height: 40px; border-radius: 1000px; border: 0; background: transparent; color: #fff; display: grid; place-items: center; cursor: pointer; padding: 0; flex: none; }
  .${R} .icon:hover { background: ${T.ultraThin}; }
  .${R} .icon svg { width: 22px; height: 22px; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
  .${R} .icon.thumb svg { width: 20px; height: 20px; }
  .${R} .icon.thumb.down svg { transform: rotate(180deg); }
  .${R} .icon.thumb.on svg { fill: currentColor; }
  .${R} .icon.thumb + .icon.thumb { margin-left: -8px; }
  .${R} .icon[disabled] { opacity: .35; cursor: default; }
  /* The buttons go out of sight (and the pointer with them) once the mouse has been still for a while */
  .${R} .top .btn, .${R} .top .icon { transition: opacity .4s ease, background-color .15s ease; }
  .${R}.resting { cursor: none; }
  .${R}.resting .top .btn, .${R}.resting .top .icon { opacity: 0; pointer-events: none; }
  .${R} .who { display: flex; align-items: baseline; gap: 10px; color: ${T.secondary}; white-space: nowrap; min-width: 0; overflow: hidden; transition: opacity .4s ease; }
  .${R} .who strong { color: #fff; font-weight: 600; }
  .${R} .who span { overflow: hidden; text-overflow: ellipsis; }
  .${R} .banner { position: absolute; left: 0; top: 50%; display: flex; align-items: baseline; gap: 14px; pointer-events: none; white-space: nowrap; opacity: 0; transform: translateY(-50%); }
  .${R} .banner small { font-size: 14px; color: ${T.accent}; font-weight: 600; }
  .${R} .banner strong { font-family: ${T.display}; font-size: 28px; line-height: 32px; font-weight: 700; }
  .${R} .top.announcing .who { opacity: 0; }
  .${R} .btn { height: 36px; padding: 0 18px; border-radius: 1000px; border: 0; background: ${T.ultraThin}; color: #fff; font: inherit; font-size: 14px; font-weight: 600; cursor: pointer; flex: none; }
  .${R} .btn:hover { background: var(--wave-color-opacity-contrast-fill-thin, #fff3); }
  .${R} .btn.primary { background: #fff; color: #000; }
  .${R} .btn.primary:hover { background: var(--wave-color-solid-contrast-dark, #e4e4e7); }
  /* What Stop mashup asks: stay on the song that was playing, or go on with the other one */
  .${R} .choice { position: absolute; top: calc(100% - 6px); z-index: 6; display: none; flex-direction: column; align-items: stretch; gap: 6px; padding: 10px; min-width: 220px; max-width: min(360px, 90vw); border-radius: 18px; background: rgba(24, 24, 27, .97); box-shadow: 0 16px 48px rgba(0, 0, 0, .5); }
  .${R} .choice.on { display: flex; }
  .${R} .choice small { color: ${T.secondary}; font-size: 12px; line-height: 16px; padding: 2px 8px 4px; }
  .${R} .choice .btn { text-align: left; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

  .${R} .main { position: relative; min-height: 0; }
  .${R} .cv { position: absolute; left: 0; top: 0; transform-origin: 50% 50%; will-change: transform, opacity; }
  /* (what tilts to the mouse, with the light on it: see TILT. Named as TIDAL names its own, so that what follows TIDAL's cover follows this one) */
  .${R} .cv .tilt { position: relative; width: 100%; height: 100%; border-radius: 4px; background: #18181b; box-shadow: 0 24px 64px rgba(0,0,0,.5); transform-style: preserve-3d; will-change: transform; }
  .${R} .cv img { width: 100%; height: 100%; object-fit: cover; display: block; border-radius: 4px; }
  .${R} .cv .glare { position: absolute; inset: 0; border-radius: 4px; pointer-events: none; z-index: 1; opacity: 0; }
  /* a cover that can't be had: the track's name on a plain plate */
  .${R} .cv, .${R} .dig .rec, .${R} .card .ph { container-type: inline-size; }
  .${R} .blank { position: absolute; inset: 0; display: grid; place-items: center; padding: 8cqw; text-align: center; overflow: hidden; border-radius: 4px; background: linear-gradient(145deg, #2c2c33, #18181b); color: ${T.secondary}; font-family: ${T.display}; font-weight: 700; font-size: clamp(8px, 9cqw, 52px); line-height: 1.1; overflow-wrap: anywhere; }
  .${R} .card .ph { position: relative; }
  .${R} .card .ph .blank { font-size: 0; }
  .${R} .cv b { position: absolute; z-index: 2; left: 10px; bottom: 10px; font-size: 12px; line-height: 16px; font-weight: 600; padding: 4px 10px; border-radius: 1000px; background: rgba(0,0,0,.72); opacity: 0; transition: opacity .3s ease; }
  .${R} .cv.tagged b { opacity: 1; }
  /* where the two covers merge: the transition is drawn here, over them (see cover.ts) */
  .${R} .fx { position: absolute; left: 0; top: 0; z-index: 5; pointer-events: none; opacity: 0; transition: opacity .25s ease; }
  .${R} .fx.on { opacity: 1; }
  .${R} .fx > img { width: 100%; height: 100%; display: block; opacity: 0; }
  .${R} .main.digging .cv { filter: brightness(.35); }
  .${R} .main .cv { transition: filter .5s ease; }
  .${R} .dig { position: absolute; left: 0; top: 0; z-index: 6; pointer-events: none; opacity: 0; transition: opacity .4s ease; }
  .${R} .dig.on { opacity: 1; }
  .${R} .dig .stack { position: absolute; left: 24%; top: 16%; width: 52%; height: 52%; }
  .${R} .dig .rec { position: absolute; inset: 0; border-radius: 4px; overflow: hidden; background: #303036; box-shadow: 0 12px 32px rgba(0,0,0,.5); }
  .${R} .dig .rec img { width: 100%; height: 100%; object-fit: cover; display: block; }
  .${R} .dig p { position: absolute; left: 6%; right: 6%; bottom: 7%; margin: 0; text-align: center; font-size: 15px; line-height: 20px; font-weight: 600; text-shadow: 0 1px 8px rgba(0,0,0,.8); }
  .${R} .dig p i { font-style: normal; display: inline-block; width: 1.2em; text-align: left; }

  /* what the DJ worked out for the two, between the two decks */
  .${R} .match { position: absolute; left: 0; top: 0; display: flex; flex-direction: column; justify-content: center; gap: 10px; pointer-events: none; z-index: 4; }
  .${R} .match .m { border-radius: 12px; background: rgba(37, 37, 37, .6); padding: 10px 12px; text-align: center; opacity: 0; transform: translateY(10px) scale(.96); transition: opacity .45s ease, transform .55s ${GLIDE}; }
  .${R} .match.on .m { opacity: 1; transform: none; }
  .${R} .match .m strong { display: flex; align-items: center; justify-content: center; gap: 8px; font-family: ${T.display}; font-size: 17px; line-height: 22px; font-weight: 700; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .${R} .match .m strong i { font-style: normal; color: ${T.accent}; }
  .${R} .match .m span { display: block; margin-top: 2px; color: ${T.secondary}; font-size: 12px; line-height: 16px; }
  .${R} .match .m.good span { color: ${T.accent}; }

  .${R} .ttl { position: absolute; left: 0; top: 0; text-align: center; will-change: transform, opacity; }
  .${R} .ttl .label { color: ${T.secondary}; font-size: 13px; margin-bottom: 4px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .${R} .ttl .label.accent { color: ${T.accent}; font-weight: 600; }
  .${R} .ttl h1 { margin: 0; font-family: ${T.display}; font-weight: 700; line-height: 1.1; letter-spacing: -.01em; white-space: nowrap; display: flex; align-items: center; justify-content: center; gap: .22em; }
  .${R} .ttl h1 .t { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
  .${R} .ttl h1 .x2 { color: ${T.secondary}; font-weight: 500; }
  /* TIDAL's marks on a track (explicit, made with AI, an upload, Dolby Atmos), after its name as TIDAL has them */
  /* (TIDAL's drawings take their white and black from these two of its colours: given here as what they are, so a
     badge is never drawn in nothing) */
  .${R} .ttl h1 .marks { flex: none; display: inline-flex; align-items: center; gap: max(4px, .07em); --market-core-fill-white-color: #fff; --market-core-fill-black-color: #000; }
  .${R} .ttl h1 .marks:empty { display: none; }
  /* (TIDAL's are 16px beside its 16px names: here they grow with the name) */
  .${R} .ttl h1 .marks i { flex: none; display: inline-flex; height: max(16px, .36em); }
  .${R} .ttl h1 .marks svg { width: 100%; height: 100%; display: block; overflow: visible; }
  .${R} .ttl .by { margin-top: 4px; color: ${T.secondary}; line-height: 1.3; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .${R} .tags { display: flex; justify-content: center; flex-wrap: wrap; gap: 8px; margin-top: 10px; min-height: 28px; }
  .${R} .tags span { display: inline-flex; align-items: center; gap: 8px; height: 28px; padding: 0 12px; border-radius: 1000px; background: ${T.ultraThin}; font-size: 13px; font-weight: 600; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .${R} .tags .beat { width: 6px; height: 6px; border-radius: 50%; background: #fff; opacity: .25; }

  .${R} .said { align-self: center; justify-self: center; text-align: center; max-width: 1000px; font-family: ${T.display}; font-weight: 700; font-size: clamp(18px, 1.6vw, 26px); line-height: 1.3; max-height: 2.6em; overflow: hidden; scroll-behavior: smooth; opacity: 0; transition: opacity .3s ease; }
  .${R} .said.on { opacity: 1; }
  .${R} .said .w { color: rgba(255,255,255,.35); transition: color .25s ease; }
  .${R} .said .w.done { color: #fff; }

  /* TIDAL's controls, at the middle of the screen on either side: back, play/pause and next on the left, the volume on the right */
  .${R} .tlrow { display: grid; grid-template-columns: minmax(0, 1fr); min-height: 0; }
  .${R} .timeline { position: relative; min-height: 0; cursor: grab; touch-action: none; }
  .${R} .timeline.grabbing { cursor: grabbing; }
  .${R} .timeline.locked { cursor: default; }
  .${R} .timeline canvas { position: absolute; inset: 0; width: 100%; height: 100%; }
  .${R} .ctl { position: absolute; left: 56px; top: 50%; transform: translateY(-50%); z-index: 3; display: flex; flex-direction: column; align-items: center; gap: 10px; transition: opacity .4s ease; }
  .${R} .ctl .icon { width: 44px; height: 44px; }
  .${R} .ctl .icon.play svg { width: 28px; height: 28px; }
  .${R} .ctl .icon svg.solid { fill: currentColor; stroke: currentColor; stroke-width: 1.2; }
  /* (a bar that fills from the bottom, no knob: it grows a little under the mouse; the percentage under it) */
  .${R} .vol { position: absolute; right: 56px; top: 50%; transform: translateY(-50%); z-index: 3; height: 200px; display: flex; flex-direction: column; align-items: center; gap: 12px; width: 44px; transition: opacity .4s ease; }
  .${R} .vol .vtrack { position: relative; flex: 1; width: 28px; min-height: 40px; cursor: pointer; touch-action: none; }
  .${R} .vol .vtrack::before, .${R} .vol .vfill { position: absolute; left: 50%; width: 6px; margin-left: -3px; border-radius: 1000px; transition: width .15s ease, margin-left .15s ease; }
  .${R} .vol .vtrack::before { content: ""; top: 0; bottom: 0; background: ${T.ultraThin}; }
  .${R} .vol .vfill { bottom: 0; background: #fff; }
  .${R} .vol:hover .vtrack::before, .${R} .vol:hover .vfill { width: 10px; margin-left: -5px; }
  .${R} .vol .pct { font-size: 12px; line-height: 16px; font-weight: 600; font-variant-numeric: tabular-nums; color: ${T.secondary}; }
  .${R} .vol.muted .vfill { background: ${T.tertiary}; }
  /* (the singer and the rest of the song, each with a small bar of its own: out to the left of the volume while the mouse is on it) */
  .${R} .vol .parts { position: absolute; right: 100%; top: 0; bottom: 0; display: flex; align-items: flex-end; gap: 4px; padding-right: 10px; opacity: 0; pointer-events: none; transform: translateX(8px); transition: opacity .2s ease, transform .2s ease; }
  .${R} .vol:hover .parts, .${R} .vol.parting .parts { opacity: 1; pointer-events: auto; transform: none; }
  .${R} .vol.noparts .parts { display: none; }
  .${R} .vol .part { height: 150px; width: 34px; display: flex; flex-direction: column; align-items: center; gap: 6px; }
  .${R} .vol .ptrack { position: relative; flex: 1; width: 24px; min-height: 30px; cursor: pointer; touch-action: none; }
  .${R} .vol .ptrack::before, .${R} .vol .pfill { position: absolute; left: 50%; width: 4px; margin-left: -2px; border-radius: 1000px; transition: width .15s ease, margin-left .15s ease; }
  .${R} .vol .ptrack::before { content: ""; top: 0; bottom: 0; background: ${T.ultraThin}; }
  .${R} .vol .pfill { bottom: 0; background: #fff; }
  .${R} .vol .part:hover .ptrack::before, .${R} .vol .part:hover .pfill { width: 8px; margin-left: -4px; }
  .${R} .vol .part button { width: 24px; height: 24px; border: 0; padding: 0; border-radius: 1000px; background: transparent; color: #fff; display: grid; place-items: center; cursor: pointer; flex: none; }
  .${R} .vol .part button:hover { background: ${T.ultraThin}; }
  .${R} .vol .part button svg { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
  .${R} .vol .part.off button { color: ${T.tertiary}; }
  .${R} .vol .part .ppct { font-size: 10px; line-height: 16px; font-weight: 600; font-variant-numeric: tabular-nums; color: ${T.secondary}; }
  /* (an arrow to the left of them opens the music up: its drums, its bass and what else there is, a bar each, further out to the left) */
  .${R} .vol .more { width: 20px; height: 24px; margin-bottom: 22px; border: 0; padding: 0; border-radius: 1000px; background: transparent; color: ${T.secondary}; display: grid; place-items: center; cursor: pointer; flex: none; }
  .${R} .vol .more:hover, .${R} .vol .more.on { color: #fff; }
  .${R} .vol .more:hover { background: ${T.ultraThin}; }
  .${R} .vol .more svg { width: 14px; height: 14px; fill: none; stroke: currentColor; stroke-width: 2.2; stroke-linecap: round; stroke-linejoin: round; transition: transform .25s ease; }
  .${R} .vol.insts .more svg { transform: rotate(180deg); }
  .${R} .vol.noinsts .more, .${R} .vol.noinsts .inst { display: none; }
  .${R} .vol .inst { display: flex; align-items: flex-end; gap: 4px; height: 150px; max-width: 0; opacity: 0; overflow: hidden; pointer-events: none; transition: max-width .25s ease, opacity .2s ease; }
  .${R} .vol.insts .inst { max-width: 120px; opacity: 1; pointer-events: auto; }
  .${R}.resting .ctl, .${R}.resting .vol { opacity: 0; pointer-events: none; }

  /* ("Up next" goes out of sight with the buttons while the mouse is still, and is back for as long as there is
     something to see in it: a mix near or on, the DJ picking music, a change in the row itself. See showNext) */
  .${R} .next { display: flex; align-items: center; gap: 24px; min-height: 0; transition: opacity .6s ease; }
  .${R}.resting:not(.eventful) .next { opacity: 0; }
  /* (...and so does the DJ's name with its set, top left) */
  .${R}.resting:not(.eventful) .who { opacity: 0; }
  .${R} .next h3 { margin: 0; flex: none; font-family: ${T.display}; font-size: 17px; line-height: 24px; font-weight: 700; }
  .${R} .cards { position: relative; flex: 1; min-width: 0; display: flex; gap: 24px; overflow: hidden; height: 100%; align-items: center; -webkit-mask: linear-gradient(90deg, #000 88%, transparent); mask: linear-gradient(90deg, #000 88%, transparent); }
  .${R} .card { flex: none; width: 220px; display: flex; gap: 12px; align-items: center; transition: transform .6s ${GLIDE}, opacity .4s ease; }
  .${R} .card .ph { width: 48px; height: 48px; border-radius: 4px; flex: none; background: #303036; overflow: hidden; }
  .${R} .card .ph img { width: 100%; height: 100%; object-fit: cover; display: block; }
  .${R} .card > div:last-child { min-width: 0; }
  .${R} .card strong { display: block; font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .${R} .card span { display: block; color: ${T.secondary}; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .${R} .card em { display: block; font-style: normal; font-size: 12px; line-height: 16px; color: ${T.accent}; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  /* (one that leaves is taken out of the row as it goes, so that the ones coming in land in their own places) */
  .${R} .card.gone { position: absolute; opacity: 0; transform: translateY(-16px) !important; }
  .${R} .card.lifted { opacity: 0 !important; }
  .${R} .cards .none { color: ${T.secondary}; }

  .${R} .idle { position: absolute; inset: 64px 0 0; display: none; flex-direction: column; align-items: center; justify-content: center; gap: 16px; text-align: center; padding: 0 32px; }
  .${R}[data-mode="off"] .idle { display: flex; }
  .${R}[data-mode="off"] .main, .${R}[data-mode="off"] .tlrow, .${R}[data-mode="off"] .next, .${R}[data-mode="off"] .said, .${R}[data-mode="off"] .ctl, .${R}[data-mode="off"] .vol { visibility: hidden; }
  .${R} .idle h2 { margin: 0; font-family: ${T.display}; font-size: 48px; line-height: 1.1; font-weight: 700; }
  .${R} .idle p { margin: 0; color: ${T.secondary}; font-size: 16px; line-height: 24px; max-width: 520px; }
  .${R} .idle div { display: flex; gap: 12px; justify-content: center; margin-top: 8px; }
  .${R} .idle .btn { height: 40px; padding: 0 20px; }
`;

// (TIDAL's own "close the now-playing view" chevron)
const ICON_CLOSE = `<svg viewBox="0 0 24 24"><path d="M6 9l6 6 6-6"/></svg>`;
const ICON_PREV = `<svg class="solid" viewBox="0 0 24 24"><path d="M6 5.5v13" fill="none" stroke-width="2.2"/><path d="M18.5 5.8v12.4a.8.8 0 0 1-1.2.7L8.6 12.7a.8.8 0 0 1 0-1.4l8.7-6.2a.8.8 0 0 1 1.2.7Z"/></svg>`;
const ICON_NEXT = `<svg class="solid" viewBox="0 0 24 24"><path d="M18 5.5v13" fill="none" stroke-width="2.2"/><path d="M5.5 5.8v12.4a.8.8 0 0 0 1.2.7l8.7-6.2a.8.8 0 0 0 0-1.4L6.7 5.1a.8.8 0 0 0-1.2.7Z"/></svg>`;
const ICON_PLAY = `<svg class="solid" viewBox="0 0 24 24"><path d="M8 5.6v12.8a.9.9 0 0 0 1.4.8l10-6.4a.9.9 0 0 0 0-1.6l-10-6.4A.9.9 0 0 0 8 5.6Z"/></svg>`;
const ICON_PAUSE = `<svg class="solid" viewBox="0 0 24 24"><rect x="6.5" y="5" width="3.6" height="14" rx="1"/><rect x="13.9" y="5" width="3.6" height="14" rx="1"/></svg>`;
/** Whether the full screen's instrument sliders are open (see the part sliders) */
let instsOpen = false;
const ICON_MIC = `<svg viewBox="0 0 24 24"><rect x="9" y="2.5" width="6" height="12" rx="3"/><path d="M5.5 11v1a6.5 6.5 0 0 0 13 0v-1M12 18.5v3"/></svg>`;
const ICON_DRUMS = `<svg viewBox="0 0 24 24"><ellipse cx="12" cy="11" rx="8" ry="3.2"/><path d="M4 11v6.3c0 1.8 3.6 3.2 8 3.2s8-1.4 8-3.2V11M6.5 3l4 5.5M17.5 3l-4 5.5"/></svg>`;
const ICON_BASS = `<svg viewBox="0 0 24 24"><path d="M4.5 8.5a4.8 4.8 0 0 1 9.3 1.7c0 4.8-3.8 8.3-9.3 9.8"/><path d="M6.2 9.8h.01M18.5 7.5h.01M18.5 12.5h.01"/></svg>`;
const ICON_KEYS = `<svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M9 13v6M15 13v6M7.5 5v8h3V5M13.5 5v8h3V5"/></svg>`;
const ICON_MORE = `<svg viewBox="0 0 24 24"><path d="M14.5 6l-6 6 6 6"/></svg>`;
const ICON_HEADPHONES = `<svg viewBox="0 0 24 24"><path d="M4 14v-2a8 8 0 0 1 16 0v2"/><rect x="3" y="14" width="4.5" height="7" rx="1.6"/><rect x="16.5" y="14" width="4.5" height="7" rx="1.6"/></svg>`;
const ICON_LYRICS = `<svg viewBox="0 0 24 24"><path d="M5 7h14M5 12h14M5 17h8"/></svg>`;
const ICON_OPTIONS = `<svg viewBox="0 0 24 24"><path d="M4 7h8.5M19.5 7h.5M4 17h.5M11.5 17H20"/><circle cx="16" cy="7" r="3"/><circle cx="8" cy="17" r="3"/></svg>`;
// (TrueTaste's thumb)
const ICON_THUMB = `<svg viewBox="0 0 24 24"><path d="M7 10v11H3V10h4Z"/><path d="M7 10l4.2-7.4c.4-.7 1.3-.9 1.9-.5.9.6 1.3 1.6 1.1 2.6L13.6 9h6c1.2 0 2.1 1.1 1.9 2.3l-1.3 7.5c-.2 1.3-1.3 2.2-2.6 2.2H7"/></svg>`;

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string) => {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
};
const mmss = (s: number) => {
  s = Math.max(0, Math.round(s));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};
const NOTES = ["C", "C♯", "D", "E♭", "E", "F", "F♯", "G", "A♭", "A", "B♭", "B"];
type Key = { tonic: number; mode: "major" | "minor" };
const camelotOf = (k: Key) => {
  const n = k.mode === "major" ? ((k.tonic * 7) % 12) + 8 : (((k.tonic + 3) * 7) % 12) + 8;
  return { n: ((n - 1) % 12) + 1, major: k.mode === "major" };
};
const camelot = (k: Key) => {
  const c = camelotOf(k);
  return `${c.n}${c.major ? "B" : "A"}`;
};
/** How two keys sit together on the Camelot wheel */
const keyFit = (a: Key, b: Key) => {
  const x = camelotOf(a);
  const y = camelotOf(b);
  const d = Math.min((x.n - y.n + 12) % 12, (y.n - x.n + 12) % 12);
  if (d === 0 && x.major === y.major) return "same key";
  if (d === 0) return "relative major and minor";
  if (d === 1 && x.major === y.major) return "next door on the wheel";
  return d <= 2 ? "close keys" : "different keys";
};
/** "Blue Berries'", "Clarity's", and "Beggin's" of "Beggin'" */
const poss = (name: string) => (/['’]$/.test(name) ? `${name}s` : /s$/i.test(name) ? `${name}'` : `${name}'s`);
const artistsOf = (d: { track: { artists: { name: string }[] } }) => d.track.artists.map((a) => a.name).join(", ");
const titleOf = (d: { track: { title: string; version?: string } }) => d.track.title + (d.track.version ? ` (${d.track.version})` : "");
type MapPoint = StageDeck["map"][number];
/** Whether a graphics card, by the name the browser has for it, is one built into the processor (or none at all) */
export const isWeakCard = (name: string) =>
  /swiftshader|basic render|llvmpipe|adreno|qualcomm|microsoft/i.test(name) || (/intel/i.test(name) && !/arc(\(tm\)|™)? ?(pro )?[ab]\d{2,3}\b/i.test(name)) || /radeon(\(tm\)|™)?( rx)?( vega)?( \d+)? graphics|radeon(\(tm\)|™)? \d{3}m\b|radeon(\(tm\)|™)? (rx )?vega (3|6|7|8|9|10|11)\b/i.test(name);
/** Mixer time at which a track reaches `pos` (see Deck.timeAt) */
const timeAt = (map: MapPoint[], pos: number) => {
  if (!map.length) return Infinity;
  let p = map[0];
  for (const m of map) if (m.pos <= pos) p = m;
  return p.t + (pos - p.pos) / p.rate;
};
/** Where in a track it is at mixer time `time`, and how fast it is playing then (see Deck.positionAt) */
const posAt = (map: MapPoint[], time: number) => {
  let p = map[0];
  for (const m of map) if (m.t <= time) p = m;
  return p.pos + (time - p.t) * p.rate;
};
const rateAt = (map: MapPoint[], time: number) => {
  let p = map[0];
  for (const m of map) if (m.t <= time) p = m;
  return p.rate;
};
type Kind = CoverTransition["kind"];
const KIND: Record<Kind, string> = { blend: "Blend", drop: "Drop", fade: "Fade", cut: "Cut", mashup: "Mashup" };
/** The DJ's moves out of a track before a drop (see Move in plan.ts): what the old track does, and the mark on the waveform */
const MOVE_SAYS: Record<string, string> = {
  brake: "the old one brakes to a stop",
  sweep: "the old one is swept away",
  muffle: "the old one is muffled away",
  roll: "the old one's last beat, over and over",
  gate: "the old one is chopped in time",
  echo: "the old one is cut, and echoes on",
  spin: "the old one is spun back",
  wash: "the old one goes into a reverb",
  stutter: "the new one taps its way in",
  hook: "the old one's singer, alone up to the line",
};
const MOVE_MARK: Record<string, string> = { brake: "Brake", sweep: "Sweep", muffle: "Muffle", roll: "Roll", gate: "Gate", echo: "Echo out", spin: "Spinback", wash: "Reverb", stutter: "Stutter", hook: "Vocal" };
const NEXT: Record<Kind, string> = { blend: "Blending in", drop: "Dropping in", fade: "Fading in", cut: "Cutting to", mashup: "Mashing up with" };
type Live = CoverTransition & { p: number };
/**
 * How far a mix is, 0-1: half-way at the swap, all the way at its end. (For when the cover transition can't be drawn:
 * then the incoming cover fades over the other by it.)
 */
const mixed = (tr: Live, t: number) =>
  t <= tr.start
    ? 0
    : t >= tr.end
      ? 1
      : // (a mashup: the two half and half for as long as both play, over to the new one as it lands, as cover.ts draws it)
        tr.kind === "mashup" && tr.mid !== undefined && tr.mid > tr.start
        ? t < tr.mid
          ? 0.5 * smooth(clamp((t - tr.start) / 1.5))
          : 0.5 + 0.5 * smooth(clamp((t - tr.mid) / Math.max(0.1, Math.min(1.6, tr.end - tr.mid))))
        : t < tr.swap
        ? 0.5 * smooth(clamp((t - tr.start) / Math.max(0.1, tr.swap - tr.start)))
        : 0.5 + 0.5 * smooth(clamp((t - tr.swap) / Math.max(0.1, tr.end - tr.swap)));

// ------------------ WHAT IS HEARD OF EACH TRACK ------------------
// For the breakdown: how much of each half of each track is heard at mixer time t (0-1). The top half of a track's lane
// is its top (mids and highs; in a mashup its voice), the bottom half its bass (in a mashup its band). Worked out from
// what the DJ planned (see TransitionDetail); without it, a plain cross-fade with the bass changing hands at the swap.
type Half = "top" | "low";
/** The mashup block playing at t, as the mixer decided it */
const blockAt = (arr: MashArrangement | undefined, t: number): MashBlock | undefined => arr?.blocks.find((b) => t >= b.from && t < b.to);
/** From where on a mashup's blocks haven't been decided yet (they are decided as they come up) */
const undecidedFrom = (arr: MashArrangement) => (arr.blocks.length ? Math.max(...arr.blocks.map((b) => b.to)) : arr.from);
const heardOf = (tr: Live, side: "a" | "b", half: Half, t: number, arr?: MashArrangement): number => {
  const d = tr.detail;
  const ramp = (from: number, to: number) => clamp((t - from) / Math.max(0.05, to - from));
  const beat = tr.beat ?? 0.5;
  if (tr.kind === "mashup" && arr) {
    if (t < arr.from) return side === "a" ? 1 : ramp(arr.from - 2 * beat, arr.from) * 0.3;
    if (t >= arr.end) return side === "a" ? 0 : 1;
    const b = blockAt(arr, t);
    if (b) return clamp(b[side][half]);
  }
  if (tr.kind === "mashup") {
    const mid = tr.mid ?? tr.swap;
    const way = d?.way ?? "voice";
    const outA = 1 - ramp(mid, tr.end);
    if (way === "carry") {
      // the playing song's voice over the other's band
      if (side === "a") return half === "top" ? (t < tr.start ? 1 : outA) : 1 - ramp(tr.start - beat, tr.start);
      return half === "low" ? ramp(tr.start - beat, tr.start) : 0;
    }
    if (way === "layer") {
      // the other song over this one's bass, then the bass changes hands
      const bassAt = tr.start + (d?.bars1 ?? 8) * 4 * beat;
      if (side === "a") return half === "low" ? 1 - ramp(bassAt, bassAt + beat) : 1 - ramp(tr.start, tr.start + 2 * beat) * 0.6 - ramp(bassAt, tr.end) * 0.4;
      return half === "top" ? ramp(tr.start - beat, tr.start) : ramp(bassAt, bassAt + beat);
    }
    // voice: the other song's voice over this one's band, until the other takes over with its own band
    if (side === "a") return half === "low" ? outA : t < tr.start ? 1 : 0.15 * outA;
    return half === "top" ? ramp(tr.start - beat, tr.start) : ramp(mid, mid + 2 * beat);
  }
  if (tr.kind === "drop" || tr.kind === "cut") {
    const at = tr.swap;
    return side === "a" ? 1 - ramp(at - (d?.move === "brake" || d?.move === "spin" || d?.move === "muffle" || d?.move === "wash" ? 2 * beat : 0.05), at) : ramp(at - 0.05, at);
  }
  if (tr.kind === "fade") return side === "a" ? 1 - ramp(tr.start, tr.end) : ramp(tr.start, tr.end);
  // a blend
  const bassAt = d?.bassAt ?? tr.swap;
  const outFrom = d?.outFrom ?? tr.start;
  const outEnd = d?.outEnd ?? tr.end;
  if (side === "a") {
    if (half === "low") return 1 - ramp(bassAt, bassAt + beat);
    const thin = (d?.style === "filter" || d?.style === "muffle") && t >= tr.start ? 0.55 : 1;
    return thin * (1 - ramp(outFrom, outEnd));
  }
  if (half === "low") return 0.12 + 0.88 * ramp(bassAt, bassAt + beat);
  return ramp(tr.start, Math.max(tr.start + beat, d?.inUntil ?? tr.start + (tr.end - tr.start) * 0.4));
};

/** About how long a word takes to say (in syllables), with the pause after it */
const spokenLength = (word: string) => {
  const bare = word.toLowerCase().replace(/[^a-z0-9']/g, "");
  // (numbers are said as words: "2018" is four or five syllables)
  const digits = (bare.match(/[0-9]/g) ?? []).length;
  const letters = bare.replace(/[0-9]/g, "");
  const syllables = letters ? Math.max(1, (letters.replace(/e$/, "").match(/[aeiouy]+/g) ?? []).length) : 0;
  let n = syllables + digits * 1.1 + 0.35;
  if (/[,;:\u2013\u2014-]$/.test(word)) n += 1.2;
  else if (/[.!?]["')\]]*$/.test(word)) n += 2;
  return n;
};

export const mountStage = (unloads: Set<LunaUnload>, src: StageSource) => {
  // (Luna's StyleTag, read from window.luna as the rest of @luna/lib is here: see the note on it in 3DCover)
  const style = new (window.luna.lib!.StyleTag)("", unloads, css);

  // ------------------ DOM ------------------
  const root = el("div", R);
  const bg = el("div", "bg");
  const bgA = el("canvas");
  const bgB = el("canvas");
  bg.append(bgA, bgB);
  const frame = el("div", "frame");

  const top = el("div", "top");
  const who = el("div", "who");
  const whoName = el("strong");
  const whoSet = el("span");
  who.append(whoName, whoSet);
  const banner = el("div", "banner");
  const bannerLabel = el("small");
  const bannerTitle = el("strong");
  banner.append(bannerLabel, bannerTitle);
  const switchBtn = el("button", "btn primary", "Switch it up");
  const mashBtn = el("button", "btn", "Mashup");
  const flipBtn = el("button", "btn", "Other version");
  const shareBtn = el("button", "btn", "Share");
  const stopMashBtn = el("button", "btn", "Stop mashup");
  const skipBtn = el("button", "btn", "Skip");
  const djBtn = el("button", "btn primary", "Start the DJ");
  const stopBtn = el("button", "btn", "Stop DJ");
  const closeBtn = el("button", "icon");
  const upBtn = el("button", "icon thumb");
  const downBtn = el("button", "icon thumb down");
  const optionsBtn = el("button", "icon");
  const lyrBtn = el("button", "icon toggle");
  // ...and what it asks: stay on the song that was playing, or go on with the other one
  const stopMenu = el("div", "choice");
  const stayBtn = el("button", "btn");
  const goBtn = el("button", "btn");
  stopMenu.append(el("small", undefined, "End the mashup on the next bar line, and"), stayBtn, goBtn);
  for (const b of [switchBtn, mashBtn, flipBtn, shareBtn, stopMashBtn, stayBtn, goBtn, skipBtn, djBtn, stopBtn, closeBtn, upBtn, downBtn, optionsBtn, lyrBtn]) b.type = "button";
  stopMashBtn.title = "End the mashup: stay on the song that was playing, or go on with the other one";
  stopMashBtn.style.display = "none";
  mashBtn.title = "Mash this song up with one the DJ picks for it";
  flipBtn.title = "Turn the mashup round: the other song's band, with the other singer over it";
  flipBtn.style.display = "none";
  shareBtn.title = "Copy a code for this mashup: pasted into the DJ's \"Mash up with\" box, someone else's DJ plays the same mashup";
  shareBtn.style.display = "none";
  closeBtn.title = "Close (Esc)";
  closeBtn.innerHTML = ICON_CLOSE;
  upBtn.innerHTML = downBtn.innerHTML = ICON_THUMB;
  optionsBtn.title = "DJ: requests and options";
  optionsBtn.innerHTML = ICON_OPTIONS;
  lyrBtn.title = "Lyrics";
  lyrBtn.innerHTML = ICON_LYRICS;
  lyrBtn.style.display = "none";
  top.append(who, banner, el("div", "sp"), upBtn, downBtn, djBtn, switchBtn, mashBtn, flipBtn, shareBtn, stopMashBtn, skipBtn, stopBtn, lyrBtn, optionsBtn, closeBtn, stopMenu);

  const main = el("div", "main");
  const fx = el("div", "fx");
  const fxImg = el("img");
  fxImg.alt = "";
  // (a picture Luna's cover transitions can measure: it is never seen)
  fxImg.src = "data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==";
  fx.appendChild(fxImg);
  const dig = el("div", "dig");
  const digStack = el("div", "stack");
  const digText = el("p");
  dig.append(digStack, digText);
  const match = el("div", "match");
  main.append(fx, dig, match);

  const said = el("div", "said");
  const timeline = el("div", "timeline");
  const canvas = el("canvas");
  timeline.appendChild(canvas);
  const ctl = el("div", "ctl");
  const prevBtn = el("button", "icon");
  const playBtn = el("button", "icon play");
  const nextBtn = el("button", "icon");
  prevBtn.innerHTML = ICON_PREV;
  nextBtn.innerHTML = ICON_NEXT;
  playBtn.innerHTML = ICON_PAUSE;
  playBtn.title = "Pause";
  prevBtn.title = "Back";
  nextBtn.title = "Next";
  for (const b of [prevBtn, playBtn, nextBtn]) b.type = "button";
  ctl.append(nextBtn, playBtn, prevBtn);
  const vol = el("div", "vol");
  const volPct = el("span", "pct");
  const volTrack = el("div", "vtrack");
  const volFill = el("div", "vfill");
  volTrack.append(volFill);
  // The singer and the rest of the song, each with a small bar of its own (see the part sliders, below)
  const volParts = el("div", "parts");
  // (...and of the rest its drums, its bass and what else there is: behind an arrow, see the part sliders)
  const volInst = el("div", "inst");
  const volMore = el("button", "more");
  volMore.type = "button";
  volMore.innerHTML = ICON_MORE;
  volParts.append(volInst, volMore);
  const partOf = (icon: string, into: HTMLElement = volParts) => {
    const box = el("div", "part");
    const track = el("div", "ptrack");
    const fill = el("div", "pfill");
    const button = el("button");
    button.type = "button";
    button.innerHTML = icon;
    const pct = el("span", "ppct");
    track.append(fill);
    box.append(track, button, pct);
    into.append(box);
    return { box, track, fill, button, pct };
  };
  const partVocals = partOf(ICON_MIC);
  const partMusic = partOf(ICON_HEADPHONES);
  const partDrums = partOf(ICON_DRUMS, volInst);
  const partBass = partOf(ICON_BASS, volInst);
  const partOther = partOf(ICON_KEYS, volInst);
  vol.append(volParts, volTrack, volPct);
  volTrack.title = volPct.title = "Volume (the mouse wheel works on it)";
  const tlRow = el("div", "tlrow");
  tlRow.append(timeline);
  const next = el("div", "next");
  const cards = el("div", "cards");
  next.append(el("h3", undefined, "Up next"), cards);

  const idle = el("div", "idle");
  const idleStart = el("button", "btn primary", "Start the DJ");
  const idleFollow = el("button", "btn", "Transitions only");
  for (const b of [idleStart, idleFollow]) b.type = "button";
  const idleActions = el("div");
  idleActions.append(idleStart, idleFollow);
  idle.append(el("h2", undefined, "DJ"), el("p", undefined, "Music picked for you and mixed track into track. Everything the DJ does shows here as it happens."), idleActions);

  frame.append(top, main, said, tlRow, next);

  // ------------------ SIZES ------------------
  // What the layout and the waveform go by, kept as the browser reports it and not asked for every frame. Asking
  // (clientHeight and the like) has the browser lay the whole page out there and then if anything in it changed
  // since, TIDAL's own page under the full screen included: that was done twice a frame, and took a tenth of a second
  // each time while TIDAL put up a new song (measured in TIDAL, 2026-12-22). 0: not known yet, and asked for once.
  const size = { rootH: 0, mainW: 0, tlW: 0, tlH: 0, saidH: 0 };
  const sizes = new ResizeObserver((entries) => {
    for (const e of entries) {
      const r = e.contentRect;
      if (e.target === root) size.rootH = Math.round(r.height);
      else if (e.target === main) size.mainW = Math.round(r.width);
      else if (e.target === timeline) {
        size.tlW = Math.round(r.width);
        size.tlH = Math.round(r.height);
      }
      // (how tall the DJ's words are, all of them: the layout has just been done, so asking costs nothing here)
      else if (e.target === said) size.saidH = said.scrollHeight;
    }
  });
  for (const e of [root, main, timeline, said]) sizes.observe(e);
  unloads.add(() => sizes.disconnect());
  const shade = el("div", "shade");
  // (what the background is in when it is under TIDAL's lyrics, not in the full screen: see placeBg)
  const underWrap = el("div", `${R}-under`);
  root.append(bg, shade, frame, ctl, vol, idle);
  document.body.appendChild(root);
  const g = canvas.getContext("2d")!;

  // ------------------ STATE ------------------
  let open = false;
  let raf = 0;
  let status = src.status();
  let lastNow = 0;
  let lastNowAt = 0;
  let paused = false;
  let shownBg: string | undefined;
  let bgFront = bgA;
  /** Draws a cover small and blurred into the backdrop that is out of sight, and fades over to it (see .bg) */
  const blurInto = (url: string, wanted: () => boolean) => {
    const picture = new Image();
    picture.onload = () => {
      if (!wanted()) return;
      const back = bgFront === bgA ? bgB : bgA;
      const N = 192;
      back.width = back.height = N;
      const c = back.getContext("2d");
      if (!c) return;
      c.filter = `blur(${N / 20}px) saturate(1.4)`;
      // (past its edges, so that nothing see-through is blurred in from there)
      c.drawImage(picture, -N / 8, -N / 8, N * 1.25, N * 1.25);
      back.classList.add("on");
      bgFront.classList.remove("on");
      bgFront = back;
    };
    picture.src = url;
  };
  let lastBeat = -1;
  const covered = new Map<string, string | null>();
  const asked = new Map<string, ((url: string) => void)[]>();
  const waves = new Map<string, Wave | null>();
  const waveAsked = new Map<string, number>();

  // ------------------ THROUGH TO TIDAL'S OWN VIEW ------------------
  // Other plugins draw in TIDAL's own now-playing view: Radiant Lyrics its moving backdrop, and the lyrics as it
  // sets them (TIDAL's own, without it). The full screen doesn't draw any of that again. It has TIDAL's view
  // brought up underneath, puts everything of TIDAL's page out of sight but those, and is see-through itself:
  // the backdrop is then what is behind it, and the line being sung shows under the song's name, where the DJ's
  // own words go when it talks. (First the whole panel of lyrics was shown beside the cover, which moved over
  // for it: TIDAL's own player with the DJ's things around it, which is not what a DJ's screen should look like.)
  // The line makes way while the DJ talks, and while a mix is shown.
  // The panel as it is laid out (tall enough for a line that wraps) and how big it is shown (its type is large);
  // the room the stage makes for it; and where in that room the middle of the line goes: the middle of the gap
  // between the tags above and the waveform below (the tags end a little above the room). Where the line is in
  // its panel is asked of the page, not assumed (see lineRows): what draws the lyrics decides that, by its own
  // rule (a fifth of the way down, and then some), and a line that wraps is taller. The panel is put so that the
  // middle of the line, one row or two, other voices under it or not, is in that middle.
  const LINE = { h: 200, scale: 0.8 };
  const LINE_ROOM = 86;
  const LINE_MIDDLE = 34;
  /** How far under the top of its panel the middle of the line being sung is, as shown (px) */
  let lineMid = 56;
  let lastMid = -1;
  let rowsAt = 0;
  const lineRows = (now: number) => {
    if (now - rowsAt < 100) return;
    rowsAt = now;
    const panel = lyrShown ? document.querySelector<HTMLElement>(LYRICS) : null;
    // (the line as it is drawn: with a plugin drawing the lyrics, TIDAL's own line is still on the page, marked and out of sight)
    // ...or, where nobody is singing, the dots that stand for that: they are a row further down than the line was
    const line =
      panel &&
      ([...panel.querySelectorAll<HTMLElement>('.rl-wbw-line-active, [data-test="lyrics-line"][data-current]')].find((e) => e.offsetHeight > 0) ??
        [...panel.querySelectorAll<HTMLElement>(".rl-kf-break.rl-kf-break-on")].find((e) => e.offsetHeight > 0));
    if (!panel || !line) return;
    const p = panel.getBoundingClientRect();
    const l = line.getBoundingClientRect();
    const mid = l.top - p.top + l.height / 2;
    // (once it has come to rest: the panel scrolls a new line into place, and following it there would be chasing it)
    if (Math.abs(mid - lastMid) < 1.5 && Math.abs(mid - lineMid) > 1 && mid > 0 && mid < LINE.h * LINE.scale) lineMid = mid;
    lastMid = mid;
  };
  let underFor = "";
  let lookedAt = 0;
  let guestBg = false;
  let want3d = true;
  /** Where TIDAL has the lyrics' panel (it is moved from there) */
  let lyrBox: { left: number; top: number } | undefined;
  let lyrSeen = 0;
  let lyrSince = 0;
  let lyrShown = false;
  // (how big the line's panel is, where it goes, and how far up the backdrop reaches, depend on the window: a rule
  // for each, in a sheet of their own, rewritten when the numbers change. They were variables on the page's body at
  // first, set as the layout eased: every one of those restyles every element of TIDAL's page, and it crawled.)
  // (a sheet of its own, not a StyleTag: one of those leaves the page while it is empty and comes back at the end of
  // it, after the sheets other plugins put in since, and where it is matters to the backdrop's !important rules)
  const underStyle = document.createElement("style");
  document.head.appendChild(underStyle);
  let underKey = "";
  let npy = 0;
  // Where the line goes is set on the lyrics' panel itself, not in that sheet: it moves with every line that sits
  // higher or lower than the one before (one row or two), and a sheet rewritten restyles all of TIDAL's page (7 to
  // 9 ms each time, measured, before anything is drawn: the whole window stood still for a moment at every new
  // line). On the panel only the panel is restyled (half a millisecond).
  const PLACED = ["width", "max-width", "height", "max-height", "transform"];
  let placedOn: HTMLElement | null = null;
  let placedKey = "";
  const placeLine = (at?: number[]) => {
    const panel = at ? (placedOn?.isConnected && placedOn.matches(LYRICS) ? placedOn : document.querySelector<HTMLElement>(LYRICS)) : null;
    const key = at?.join(",") ?? "";
    // (TIDAL makes a new panel now and then, and may write the panel's own style: it is checked, not taken on trust)
    if (panel === placedOn && key === placedKey && (!panel || panel.style.getPropertyValue("transform"))) return;
    if (placedOn && placedOn !== panel) for (const p of PLACED) placedOn.style.removeProperty(p);
    placedOn = panel;
    placedKey = key;
    if (!panel || !at) return;
    const s = panel.style;
    s.setProperty("width", `${at[2]}px`, "important");
    s.setProperty("max-width", "none", "important");
    s.setProperty("height", `${LINE.h}px`, "important");
    s.setProperty("max-height", `${LINE.h}px`, "important");
    s.setProperty("transform", `translate(${at[0]}px, ${at[1]}px) scale(${LINE.scale})`, "important");
  };
  unloads.add(() => placeLine());
  /** The line goes at `to` (on the page: its left, top and width as shown) */
  const sizeUnder = (to?: { left: number; top: number; width: number }) => {
    const at = to && lyrBox ? [Math.round(to.left - lyrBox.left), Math.round(to.top - lyrBox.top), Math.round(to.width / LINE.scale)] : undefined;
    // (only while the full screen shows through to the lyrics: the panel is TIDAL's own the rest of the time)
    placeLine(at && document.body.classList.contains(`${R}-through`) ? at : undefined);
    const key = `${npy}`;
    if (key === underKey) return;
    underKey = key;
    underStyle.textContent =
      // (a little further up than the title bar is tall: on a screen scaled by 125% the bar is 37.5 of its pixels, the
      // view under it starts on a whole one, and a backdrop moved up by exactly the bar began one pixel down from the
      // top: a line across the top of the screen, of what is behind it, which is the backdrop the plugin draws behind
      // all of TIDAL)
      npy ? `body.${R}-through.${R}-bg #wimp .now-playing-background-container { top: -${npy + OVER}px !important; height: calc(100% + ${npy + OVER}px) !important; }\n` : "";
  };
  /** Where the stage's middle row is on the page (asked now and then, not every frame: asking makes the page lay itself out) */
  let mainBox = { left: 56, top: 64, width: 0 };
  const filling = (e: Element) => {
    const r = e.getBoundingClientRect();
    return r.width > innerWidth * 0.5 && r.top < innerHeight * 0.5 && r.bottom > innerHeight * 0.5;
  };
  /**
   * Where the full screen's own background is: in it, as a rule. But the lyrics are under the full screen, and with
   * no backdrop of another plugin's behind them the full screen's own would be over them: then it is put in TIDAL's
   * view (`view`), under the lyrics, which is how a plugin puts its backdrop there. (It made way for them in a band
   * at first: a dark stripe across the picture.)
   */
  const placeBg = (view: Element | null) => {
    if (view) {
      if (underWrap.parentElement !== view) {
        underWrap.append(bg, shade);
        view.prepend(underWrap);
      }
      // (TIDAL's view starts under its title bar: this goes to the top)
      const top = `${-Math.max(0, Math.round(view.getBoundingClientRect().top)) - OVER}px`;
      if (underWrap.style.top !== top) underWrap.style.top = top;
    } else if (bg.parentElement !== root) {
      root.prepend(bg, shade);
      underWrap.remove();
    }
  };
  let shownOn: Element | null = null;
  const showThrough = (through: boolean) => {
    placeBg(through && !guestBg ? (document.querySelector(LYRICS)?.closest('[data-test="new-now-playing"]') ?? null) : null);
    document.body.classList.toggle(`${R}-through`, through);
    // (what lies beside TIDAL's page: a handful of things, each marked by itself. A rule for "everything else in the
    // body" would be one about everything, see the note at the style)
    for (const e of document.body.children) {
      if (e === root || e.id === "wimp" || e.classList.contains("visiuun-dj-panel") || /^(SCRIPT|STYLE|LINK)$/.test(e.tagName)) continue;
      if (e.hasAttribute(UNDER) !== through) e.toggleAttribute(UNDER, through);
    }
    document.body.classList.toggle(`${R}-bg`, through && guestBg);
    // (the lyrics' panel likewise. Looked for each time: TIDAL makes a new one now and then)
    const panel = through ? document.querySelector(LYRICS) : null;
    if (shownOn && shownOn !== panel) shownOn.removeAttribute(SHOWN);
    shownOn = panel;
    const how = lyrShown ? "lyr" : "";
    if (panel && panel.getAttribute(SHOWN) !== how) panel.setAttribute(SHOWN, how);
    root.classList.toggle("through", through);
    root.classList.toggle("guest-bg", through && guestBg);
    root.classList.toggle("lyr", through && lyrShown);
  };
  const lookUnder = (now: number, calm: boolean) => {
    if (now - lookedAt < 300) return;
    lookedAt = now;
    const want = src.guests();
    want3d = want.cover3d;
    const playing = open && status.phase === "playing";
    // TIDAL's view is only brought up for what is wanted of it and can be had: for the lyrics; for a backdrop only
    // where a plugin that draws one is there (Radiant Lyrics), and doesn't draw it behind the whole of TIDAL already
    const drawn = [...document.querySelectorAll(BACKDROPS)].filter((e) => e.childElementCount > 0);
    const everywhere = drawn.some((e) => e.classList.contains("global-background-container") && filling(e));
    const drawer = drawn.length > 0 || document.body.classList.contains("rl-backdrop-active");
    const need = !playing ? "" : want.lyrics ? "lyr" : want.backdrop && drawer && !everywhere ? "bg" : "";
    // (said each time, not only when it changes: TIDAL closes its view on its own account too, and it is put back up)
    if (need || underFor) src.under((underFor = need));
    guestBg = playing && want.backdrop && drawn.some(filling);
    // (TIDAL's now-playing view starts under its title bar, and the backdrop drawn in it with it: here it goes to the top)
    const view = document.querySelector(".now-playing-background-container")?.parentElement;
    npy = view && guestBg ? Math.max(0, Math.round(view.getBoundingClientRect().top)) : 0;
    const box = main.getBoundingClientRect();
    mainBox = { left: box.left, top: box.top, width: box.width };
    const panel = need === "lyr" ? document.querySelector<HTMLElement>(LYRICS) : null;
    const at = panel?.parentElement;
    // (lines that follow the song: a plugin's, or TIDAL's own where it has them timed, which is when it shows its dots)
    if (panel && at && at.offsetWidth > 0 && panel.querySelector('.rl-wbw-line, [data-test="lyrics-intro"]')) {
      // (where it is laid out, which is where its parent starts: the panel itself is shown somewhere else)
      const r = at.getBoundingClientRect();
      if (!lyrBox) lyrSince = now;
      lyrBox = { left: r.left, top: r.top };
      lyrSeen = now;
    }
    // (a song's lyrics take a moment to arrive: the row for them doesn't open and close between two songs that have them)
    if (now - lyrSeen > 2500) lyrBox = undefined;
    // (shown once it has been put in its place: it is brought there from where TIDAL has it, and isn't seen arriving)
    lyrShown = !!lyrBox && now - lyrSince > 450 && calm && need === "lyr" && !said.classList.contains("on");
    showThrough(guestBg || !!lyrBox);
    lyrBtn.style.display = playing ? "" : "none";
    lyrBtn.classList.toggle("on", want.lyrics);
    lyrBtn.title = want.lyrics ? "Lyrics: on (the line being sung shows under the song's name, when the song has them)" : "Lyrics: off";
  };
  const leaveUnder = () => {
    if (underFor) src.under((underFor = ""));
    guestBg = false;
    lyrBox = undefined;
    lyrShown = false;
    npy = 0;
    showThrough(false);
    sizeUnder();
  };
  lyrBtn.addEventListener("click", () => {
    src.setLyrics(!src.guests().lyrics);
    lookedAt = 0;
  });

  const coverFor = (id: string, then: (url: string) => void) => {
    const known = covered.get(id);
    if (known) return then(known);
    const list = asked.get(id);
    if (list) return void list.push(then);
    asked.set(id, [then]);
    covered.set(id, null);
    src
      .cover(id)
      .then((url) => {
        if (!url) return;
        covered.set(id, url);
        for (const fn of asked.get(id) ?? []) fn(url);
      })
      .catch(() => {})
      .finally(() => asked.delete(id));
  };
  /** What each track is called (for a cover that can't be had) */
  const names = new Map<string, string>();
  /** The cover of a track as an <img> inside `into` */
  const img = (id: string, into: HTMLElement) => {
    into.dataset.cover = id;
    coverFor(id, (url) => {
      if (into.dataset.cover !== id) return;
      let im = into.querySelector("img");
      if (!im) {
        im = el("img");
        im.alt = "";
        // (a cover TIDAL doesn't hand out, which happens: a plate with the track's name, not a broken picture)
        im.addEventListener("error", (e) => {
          (e.currentTarget as HTMLElement).remove();
          if (into.dataset.cover === id && !into.querySelector(".blank")) into.prepend(el("div", "blank", names.get(id) ?? ""));
        });
        into.querySelector(".blank")?.remove();
        into.prepend(im);
      }
      if (im.src !== url) im.src = url;
    });
  };
  /** A track's waveform, asked of the mixer once it has the track (and again a little later if it didn't yet) */
  const waveOf = (id: string) => {
    const w = waves.get(id);
    if (w) return w;
    const at = waveAsked.get(id) ?? 0;
    if (performance.now() - at > 4000) {
      waveAsked.set(id, performance.now());
      src
        .waveform(id)
        .then((wv) => {
          if (wv?.peak?.length) waves.set(id, wv);
        })
        .catch(() => {});
    }
    return undefined;
  };
  // Text is changed in place, in the text node there is, not by putting a new one in: a node put in or taken out has
  // the browser check rules all over TIDAL's page (see lighten.ts), and textContent puts a new one in each time, even
  // with the same text
  const setText = (e: HTMLElement | null, text: string) => {
    if (!e || e.textContent === text) return;
    const n = e.firstChild;
    if (n && n === e.lastChild && n.nodeType === Node.TEXT_NODE) (n as Text).data = text;
    else e.textContent = text;
  };
  let mash: Mash | undefined;
  let mashAsked = 0;
  let mashBusy = false;
  /** The mashup under way, as the mixer has it (only if it is this one: the last one's is kept there too) */
  const mashOf = (tr: Live | undefined) => {
    if (!tr || tr.kind !== "mashup") return undefined;
    if (!mashBusy && performance.now() - mashAsked > 450) {
      mashAsked = performance.now();
      mashBusy = true;
      src
        .mash()
        .then((m) => (mash = m))
        .catch(() => {})
        .finally(() => (mashBusy = false));
    }
    const arr = mash?.plan;
    return arr && Math.abs(arr.from - tr.start) < 4 ? arr : undefined;
  };
  /** While a mashup with two singers plays, the button that asks for one is the button that turns it round */
  let flipShown = false;
  let mashBusyShown = false;
  let shareShown = false;
  const showFlip = (tr: Live | undefined, t: number) => {
    // (Share: for as long as a mashup is coming or playing, and there is a code for it)
    const share = tr?.kind === "mashup" && t < tr.end && src.status().mode === "dj" && !!src.shareMashup();
    if (share !== shareShown) {
      shareShown = share;
      shareBtn.style.display = share ? "" : "none";
    }
    const arr = tr?.kind === "mashup" ? mashOf(tr) : undefined;
    // (the mixer says until when: while the build is not yet being wound up into the landing)
    const on = !!arr?.flippable && t >= arr.from && t < (arr.land ?? arr.end) && src.status().mode === "dj";
    // (and the button that asks for a mashup is away for as long as one is coming or playing, other version or not)
    const busy = tr?.kind === "mashup" && t < tr.end;
    if (on === flipShown && busy === mashBusyShown) return;
    flipShown = on;
    mashBusyShown = busy;
    flipBtn.style.display = on ? "" : "none";
    mashBtn.style.display = busy || src.status().mode !== "dj" ? "none" : "";
  };
  /**
   * Stop mashup: from the moment the mashup starts until its last bar (where it is ending by itself), and not once it
   * has ended early. Pressed, it asks which song to be left with, under the button.
   */
  let stopShown = false;
  const closeStopMenu = () => stopMenu.classList.remove("on");
  const showStop = (tr: Live | undefined, t: number) => {
    const arr = tr?.kind === "mashup" ? mashOf(tr) : undefined;
    const bar = arr?.bar ?? 4 * (tr?.beat ?? 0.5);
    const on = !!tr && tr.kind === "mashup" && src.status().mode === "dj" && t >= tr.start && t < (arr?.end ?? tr.end) - bar && !(arr && mash?.cut);
    if (on === stopShown) return;
    stopShown = on;
    stopMashBtn.style.display = on ? "" : "none";
    if (!on) closeStopMenu();
  };
  const openStopMenu = () => {
    const songs = src.status().transition?.songs;
    if (!songs) return;
    stayBtn.textContent = `Stay on ${songs.a}`;
    stayBtn.title = `${songs.a} plays on, whole, and ${songs.b} goes`;
    goBtn.textContent = `Go to ${songs.b}`;
    goBtn.title = `${songs.b} plays on, whole, and ${songs.a} goes`;
    // (under the button, its right edge on the button's)
    stopMenu.style.right = `${Math.max(0, top.clientWidth - (stopMashBtn.offsetLeft + stopMashBtn.offsetWidth))}px`;
    stopMenu.classList.add("on");
  };

  // ------------------ WHAT IS ON ------------------
  // The two tracks of the transition, whichever of them the session calls current by now (a mashup's partner is
  // "current" long before the first song stops), and where it is at
  type Scene = {
    phase: "" | "one" | "decks" | "join" | "merged";
    tr?: Live;
    a?: StageDeck;
    b?: StageDeck;
    lead?: StageDeck;
    k: number;
    /** A mix that is seconds away and came up too late for two decks (see SPLIT_MIN): the next cover waits under the playing one */
    near?: boolean;
  };
  /** Whether the two tracks of a mix are (or were) put side by side before it: decided when the mix is first seen */
  let split: { pair: string; yes: boolean } | undefined;
  const sceneOf = (st: Stage | undefined, tr: Live | undefined, t: number): Scene => {
    if (!st) return { phase: "", k: 0 };
    // The two decks of the mix, by what they are to it: the one going out (still the current one before the mix
    // takes over), and the one coming in (as it is planned to play, until it has a deck of its own). Not looked up
    // by track alone: a song mixed into itself (the same track twice in a row) is one track on two decks, and the
    // one going out was drawn with the other's timing, which starts at the mix: nothing before it.
    const a = tr && [st.outgoing, st.current].find((d) => d?.id === tr.fromId);
    const b = tr && [st.incoming, st.current, st.planned?.deck].find((d) => d?.id === tr.toId && d !== a);
    if (tr && a && b && a.id !== b.id && t < tr.end && t >= tr.start - LEAD) {
      const lead = t >= tr.swap ? b : a;
      if (t >= tr.start) return { phase: "merged", tr, a, b, lead, k: 1 };
      const pair = `${a.id}>${b.id}`;
      if (split?.pair !== pair) split = { pair, yes: tr.start - t >= SPLIT_MIN };
      if (!split.yes) return { phase: "one", tr, a, b, lead, k: 0, near: true };
      const k = smooth(clamp((t - (tr.start - TRAVEL)) / TRAVEL));
      return { phase: k > 0 ? "join" : "decks", tr, a, b, lead, k };
    }
    // after a mix and until the session says so, the one that came in is the one playing
    const lead = tr && b && t >= tr.swap ? b : st.current;
    return { phase: lead ? "one" : "", tr: tr && a && b ? tr : undefined, a, b, lead, k: 0 };
  };

  // ------------------ LAYOUT ------------------
  // The cover is as big as there is room for: the DJ talking and a mix being broken down take room from it
  let geo = { W: 0, H: 0, S: 0, top: 0, C: 0, L: 0, R: 0, gap: 0 };
  let capH = 0;
  let tlH = 120;
  let sNow = 0;
  const layout = (sc: Scene, dt: number) => {
    const H = (size.rootH ||= root.clientHeight);
    const W = mainBox.width || (size.mainW ||= main.clientWidth);
    // (the row under the cover: what the DJ says, or the line being sung)
    const capWant = said.classList.contains("on") ? Math.min(78, (size.saidH ||= said.scrollHeight) + 8) : lyrShown ? LINE_ROOM : 0;
    const showing = sc.phase === "decks" || sc.phase === "join" || sc.phase === "merged" || (!!sc.tr && sc.phase === "one");
    const tlWant = showing ? Math.min(270, Math.max(190, H * 0.27)) : Math.min(140, Math.max(96, H * 0.13));
    const k = ease(dt, 5);
    capH += (capWant - capH) * k;
    tlH += (tlWant - tlH) * k;
    const mainH = Math.max(160, H - 64 - 20 - 72 - capH - tlH);
    // (the line goes where that row will be, by where the layout is going, not where it is on the way there: the
    // rule that puts it there changes when the layout does, not every frame)
    const mainWant = Math.max(160, H - 64 - 20 - 72 - Math.max(capWant, lyrBox ? LINE_ROOM : 0) - tlWant);
    const lineW = Math.min(1100, W * 0.86);
    // (so that the middle of the line is in the middle of the gap: see LINE_MIDDLE)
    sizeUnder(lyrBox ? { left: mainBox.left + (W - lineW) / 2, top: 64 + mainWant + LINE_MIDDLE - lineMid, width: lineW } : undefined);
    const my = `${Math.round(64 + mainWant)}px`;
    if (root.style.getPropertyValue("--my") !== my) root.style.setProperty("--my", my);
    const rows = `64px ${mainH.toFixed(1)}px ${capH.toFixed(1)}px ${tlH.toFixed(1)}px 72px`;
    if (rows !== rowsNow) frame.style.gridTemplateRows = rowsNow = rows;
    const two = sc.phase === "decks" || sc.phase === "join";
    // (room under the cover for its name, artist and tags, with some air before the breakdown: a deck's name is
    // small and has no tags, and grows into the full one as the two come together)
    const titleRoom = two ? lerp(132, 204, sc.k) : 204;
    const sWant = Math.max(120, Math.min(mainH - titleRoom, W * 0.34));
    // (it grows into room at its ease, and makes room at once: what takes the room is eased in itself, and a cover
    // that lagged behind it would push its name into what the DJ says)
    sNow = !sNow || sWant < sNow ? sWant : sNow + (sWant - sNow) * k;
    const S = Math.round(sNow);
    // (a cover's box is given a new size once the size has come to rest: on the way there it is scaled, which costs nothing)
    if (S !== sLast) {
      sLast = S;
      sMoved = performance.now();
    }
    sStill = performance.now() - sMoved > 220;
    const gap = Math.max(120, Math.min(170, W * 0.11));
    const topY = Math.max(4, Math.round((mainH - S - titleRoom) / 2));
    geo = { W, H: mainH, S, top: topY, C: W / 2, L: W / 2 - S / 2 - gap, R: W / 2 + S / 2 + gap, gap };
    for (const e of [fx, dig]) {
      if (e.style.width !== `${S}px` && (sStill || e.classList.contains("on") || !e.style.width)) e.style.width = e.style.height = `${S}px`;
      const at = `translate(${(geo.C - S / 2).toFixed(1)}px, ${topY}px)`;
      if (e.style.transform !== at) e.style.transform = at;
    }
    const mw = `${Math.round(gap * 2 - 24)}px`;
    if (match.style.width !== mw) match.style.width = mw;
    if (match.style.height !== `${S}px` && (sStill || two || !match.style.height)) match.style.height = `${S}px`;
    const mt = `translate(${(geo.C - gap + 12).toFixed(1)}px, ${topY}px)`;
    if (match.style.transform !== mt) match.style.transform = mt;
  };
  let rowsNow = "";
  let sLast = 0;
  let sMoved = 0;
  let sStill = true;

  // ------------------ COVERS ------------------
  type Pose = { x: number; scale: number; opacity: number; z: number };
  type Cv = { el: HTMLElement; tag: HTMLElement; tilt: HTMLElement; glare: HTMLElement; /** how far it is tilted (degrees), where the light on it is (%) and how bright: each on a spring (see TILT) */ rx: Spring; ry: Spring; gx: Spring; gy: Spring; lit: Spring; /** it is the cover that leans to the mouse */ live: boolean; /** the size its box was last given (it is scaled from that to the size it should be) */ base: number; seen: boolean; intro: boolean; pose?: Pose };
  const coverEls = new Map<string, Cv>();
  const setPose = (c: Cv, p: Pose, tag = "") => {
    c.pose = p;
    if (c.base !== geo.S && sStill) {
      c.base = geo.S;
      c.el.style.width = c.el.style.height = `${geo.S}px`;
    }
    c.el.style.transform = `translate(${(p.x - c.base / 2).toFixed(1)}px, ${(geo.top + (geo.S - c.base) / 2).toFixed(1)}px) scale(${((geo.S / c.base) * p.scale).toFixed(4)})`;
    c.el.style.opacity = p.opacity.toFixed(3);
    c.el.style.zIndex = String(p.z);
    if (tag) setText(c.tag, tag);
    c.el.classList.toggle("tagged", !!tag);
  };
  /** A new cover: lifted out of its place in "Up next" when it's there, else faded in where it goes */
  const coverEl = (id: string) => {
    let c = coverEls.get(id);
    if (!c) {
      const e = el("div", "cv");
      const tag = el("b");
      const tilt = el("div", "tilt _tilt_dj");
      const glare = el("div", "glare _glare_dj");
      tilt.style.transform = "perspective(1000px)";
      tilt.appendChild(glare);
      e.append(tag, tilt);
      e.style.width = e.style.height = `${geo.S}px`;
      main.insertBefore(e, fx);
      img(id, tilt);
      const made: Cv = { el: e, tag, tilt, glare, rx: spring(0), ry: spring(0), gx: spring(50), gy: spring(50), lit: spring(0), live: false, base: geo.S, seen: false, intro: true };
      glare.style.background = `radial-gradient(circle at 50% 50%, ${LIGHT})`;
      tilt.addEventListener("mousemove", (ev) => tiltTo(made, ev));
      tilt.addEventListener("mouseleave", () => tiltBack(made));
      c = made;
      coverEls.set(id, c);
      const card = cards.querySelector<HTMLElement>(`.card[data-id="${CSS.escape(id)}"] .ph`);
      const box = main.getBoundingClientRect();
      if (card && box.width) {
        const r = card.getBoundingClientRect();
        const k = r.width / geo.S;
        const cx = r.left + r.width / 2 - box.left;
        const cy = r.top + r.height / 2 - box.top;
        e.style.transform = `translate(${cx - geo.S / 2}px, ${cy - geo.S / 2}px) scale(${k})`;
        card.closest(".card")?.classList.add("lifted");
      } else {
        e.style.transform = `translate(${geo.C - geo.S / 2}px, ${geo.top}px) scale(.9)`;
        e.style.opacity = "0";
      }
      void e.offsetWidth;
      e.style.transition = `transform 1s ${GLIDE}, opacity .6s ease`;
      const mine = c;
      setTimeout(() => {
        if (coverEls.get(id) === mine) {
          e.style.transition = "";
          mine.intro = false;
        }
      }, 1050);
    }
    c.seen = true;
    return c;
  };
  /** For a moment, whatever the covers do next is eased into (two decks appearing, one cover again) */
  const glide = (ms: number) => {
    for (const c of coverEls.values()) {
      if (c.intro) continue;
      c.el.style.transition = `transform ${ms}ms ${GLIDE}, opacity .6s ease`;
      clearTimeout((c.el as any).__glide);
      (c.el as any).__glide = setTimeout(() => (c.el.style.transition = ""), ms + 50);
    }
  };
  // TILT. The cover that is on its own leans to the mouse, with a light on it, exactly as TIDAL's own cover does in
  // its now-playing view, whose way of doing it this is (read out of TIDAL's code): up to 12 degrees, the light
  // opposite the mouse, both fading out over the last 15% before an edge; on leaving, back to rest. Nothing jumps:
  // each of the five numbers (two angles, the light's place, its strength) is on a spring of stiffness 200 and
  // damping 30, which is what makes it follow the hand the way it does (eased straight at the mouse, as this was
  // at first, it snapped). 3D Cover takes its depth from that lean and its light from that light, read off the
  // page as it reads TIDAL's: a cover that stood still under it had neither.
  let frameDt = 0.016;
  const LIGHT = "rgba(255, 255, 255, 0.15) 0%, rgba(255, 255, 255, 0.12) 10%, rgba(255, 255, 255, 0.08) 20%, rgba(255, 255, 255, 0.04) 35%, rgba(255, 255, 255, 0.02) 50%, rgba(255, 255, 255, 0.005) 65%, transparent 80%";
  const MAX_TILT = 12;
  const EDGE = 0.15;
  type Spring = { x: number; v: number; to: number };
  const spring = (x: number): Spring => ({ x, v: 0, to: x });
  /** A step of `dt` seconds; false once it is at rest */
  const sprung = (s: Spring, dt: number) => {
    if (s.x === s.to && !s.v) return false;
    for (let left = dt; left > 1e-6; left -= 1 / 240) {
      const h = Math.min(left, 1 / 240);
      s.v += (-200 * (s.x - s.to) - 30 * s.v) * h;
      s.x += s.v * h;
    }
    if (Math.abs(s.x - s.to) < 0.005 && Math.abs(s.v) < 0.05) {
      s.x = s.to;
      s.v = 0;
    }
    return true;
  };
  const tiltTo = (c: Cv, e: MouseEvent) => {
    if (!c.live) return;
    const box = c.tilt.getBoundingClientRect();
    const fx = (e.clientX - box.left) / (box.width || 1);
    const fy = (e.clientY - box.top) / (box.height || 1);
    const f = Math.max(0, Math.min(1, Math.min(fx, 1 - fx, fy, 1 - fy) / EDGE));
    c.rx.to = (0.5 - fy) * MAX_TILT * 2 * f;
    c.ry.to = (fx - 0.5) * MAX_TILT * 2 * f;
    c.gx.to = (1 - fx) * 100;
    c.gy.to = (1 - fy) * 100;
    c.lit.to = f;
  };
  const tiltBack = (c: Cv) => {
    c.rx.to = c.ry.to = c.lit.to = 0;
  };
  const lean = (c: Cv, on: boolean) => {
    if (c.live && !on) tiltBack(c);
    c.live = on;
    const turned = [sprung(c.rx, frameDt), sprung(c.ry, frameDt)].some(Boolean);
    const moved = [sprung(c.gx, frameDt), sprung(c.gy, frameDt)].some(Boolean);
    const lit = sprung(c.lit, frameDt);
    if (turned) c.tilt.style.transform = c.rx.x || c.ry.x ? `perspective(1000px) rotateX(${c.rx.x.toFixed(4)}deg) rotateY(${c.ry.x.toFixed(4)}deg)` : "perspective(1000px)";
    if (moved) c.glare.style.background = `radial-gradient(circle at ${c.gx.x.toFixed(4)}% ${c.gy.x.toFixed(4)}%, ${LIGHT})`;
    if (lit) c.glare.style.opacity = c.lit.x.toFixed(4);
  };
  let phase = "";
  let onStage = "";
  const placeCovers = (sc: Scene, t: number) => {
    for (const c of coverEls.values()) c.seen = false;
    onStage = "";
    const { a, b, tr, k } = sc;
    if (sc.phase === "decks" || sc.phase === "join") {
      onStage = b!.id;
      setPose(coverEl(a!.id), { x: lerp(geo.L, geo.C, k), scale: 1, opacity: 1, z: 2 });
      setPose(coverEl(b!.id), { x: lerp(geo.R, geo.C, k), scale: lerp(0.9, 1, k), opacity: 1, z: 1 });
    } else if (sc.phase === "merged") {
      onStage = b!.id;
      setPose(coverEl(a!.id), { x: geo.C, scale: 1, opacity: 1, z: 2 });
      // (under the transition, which covers both; should it not be drawn, the incoming cover fades over the other)
      setPose(coverEl(b!.id), { x: geo.C, scale: 1, opacity: mixed(tr!, t), z: 3 });
    } else if (sc.lead) {
      setPose(coverEl(sc.lead.id), { x: geo.C, scale: 1, opacity: 1, z: 2 });
      // (a mix seconds away: the next cover comes out of "Up next" and waits under this one)
      if (sc.near && b && b.id !== sc.lead.id) {
        onStage = b.id;
        setPose(coverEl(b.id), { x: geo.C, scale: 1, opacity: 1, z: 1 });
      }
    }
    // (3D Cover gives a cover depth under the mouse: here, the one that is on its own and at rest. See 3DCover's index.ts)
    const still = sc.phase === "one" && !sc.tr && !sc.near && sc.lead && !main.classList.contains("digging") ? sc.lead.id : "";
    for (const [id, c] of coverEls) {
      const on = id === still && !c.el.dataset.leaving;
      lean(c, on);
      c.el.toggleAttribute("data-3d", on && want3d);
    }
    fx.classList.toggle("on", sc.phase === "merged");
    if (sc.phase !== phase) {
      if (sc.phase === "decks" || (sc.phase === "one" && phase !== "merged")) glide(900);
      phase = sc.phase;
    }
    for (const [id, c] of coverEls) {
      if (c.seen) {
        delete c.el.dataset.leaving;
        continue;
      }
      if (c.el.dataset.leaving) continue;
      // (gone: faded where it was)
      c.el.dataset.leaving = "1";
      c.el.style.transition = `transform .7s ${GLIDE}, opacity .5s ease`;
      if (c.pose) c.el.style.transform = `translate(${(c.pose.x - c.base / 2).toFixed(1)}px, ${(geo.top + (geo.S - c.base) / 2).toFixed(1)}px) scale(${((geo.S / c.base) * 0.94).toFixed(4)})`;
      c.el.style.opacity = "0";
      setTimeout(() => {
        if (coverEls.get(id)?.el === c.el && c.el.dataset.leaving) {
          c.el.remove();
          coverEls.delete(id);
        }
      }, 750);
    }
  };

  // ------------------ THE MATCH ------------------
  // Between the two decks: what the DJ worked out for the two of them, one card after another
  let matchKey = "";
  const renderMatch = (sc: Scene) => {
    const show = (sc.phase === "decks" || sc.phase === "join") && sc.k < 0.35;
    match.classList.toggle("on", show);
    if (!sc.tr || !sc.a || !sc.b) return;
    const tr = sc.tr;
    const d = tr.detail;
    // (a planned mix and the same one once it is scheduled: then how the drums were lined up is known too)
    const key = `${tr.seq}|${tr.fromId}|${tr.toId}`;
    if (key === matchKey) return;
    matchKey = key;
    const cards: { big: (string | HTMLElement)[]; small: string; good?: boolean }[] = [];
    const bpmA = d?.bpmA || sc.a.bpm;
    const bpmB = d?.bpmB || sc.b.bpm;
    const speed = d?.mash?.speed ?? d?.speed ?? 1;
    if (tr.kind !== "cut") {
      const moved = (speed - 1) * 100;
      cards.push({
        big: [`${bpmB.toFixed(0)}`, el("i", undefined, "→"), `${(bpmB * speed).toFixed(0)} BPM`],
        small: Math.abs(moved) < 0.1 ? "already at the same tempo" : `${moved < 0 ? "slowed down" : "sped up"} ${Math.abs(moved).toFixed(1)}% to meet ${bpmA.toFixed(0)}`,
        good: true,
      });
    }
    const kA = d?.keyA ?? sc.a.key;
    const kB = d?.keyB ?? sc.b.key;
    const semis = d?.mash?.semitones ?? 0;
    if (kA && kB && semis) {
      const moved: Key = { tonic: (((kB.tonic + semis) % 12) + 12) % 12, mode: kB.mode };
      cards.push({ big: [camelot(kB), el("i", undefined, "→"), camelot(moved)], small: `${d?.mash?.voice ? "the singer moved" : "moved"} ${Math.abs(semis)} semitone${Math.abs(semis) > 1 ? "s" : ""} ${semis > 0 ? "up" : "down"} into ${camelot(kA)}'s key`, good: true });
    } else if (kA && kB) {
      const fit = keyFit(kA, kB);
      cards.push({ big: [camelot(kA), el("i", undefined, "→"), camelot(kB)], small: fit, good: fit !== "different keys" });
    }
    if (d?.mash) {
      const f = d.mash.fit;
      // (the notes the two are made of: the same key or its relative is 0.6 and up; before that was measured, how one's notes sit on the other's bass)
      const same = d.mash.notes;
      if (same !== undefined) cards.push({ big: [`${Math.round(clamp(same) * 100)}% the same notes`], small: "the two are in key with each other", good: same >= 0.6 });
      else cards.push({ big: [`Notes fit ${Math.round(clamp(f) * 100)}%`], small: `${sc.b.track.title} over ${poss(sc.a.track.title)} bass, bar by bar`, good: f > 0.3 });
      cards.push({ big: ["Drums together"], small: `${Math.round(clamp(d.mash.rhythm) * 100)}% in step${d.mash.shift ? `, moved ${d.mash.shift} beat${Math.abs(d.mash.shift) > 1 ? "s" : ""}` : ""}` });
    }
    if (tr.kind === "blend") {
      const beats = d?.beats ?? Math.round((tr.end - tr.start) / (tr.beat ?? 0.5));
      const swapBar = d?.bassAt && tr.beat ? Math.round((d.bassAt - tr.start) / tr.beat / 4) + 1 : undefined;
      // (the bar the bass changes hands on is found when the mix is scheduled: a planned one doesn't name it yet)
      const cut = d?.style === "echo" || d?.style === "roll";
      cards.push({
        big: [`${Math.round(beats / 4)}-bar blend`],
        small: cut
          ? `the old one ${d?.style === "roll" ? "rolls out" : "echoes out"} ${swapBar ? `on bar ${swapBar}` : "as the new one lands"}`
          : `${d?.style === "filter" ? "filtered, " : d?.style === "muffle" ? "muffled in and out, " : ""}${swapBar ? `bass swap on bar ${swapBar}` : tr.seq ? "bass swap in the middle" : "with a bass swap"}`,
      });
    } else if (tr.kind === "mashup") {
      const way = d?.way ?? "voice";
      cards.push({
        big: ["Mashup"],
        small:
          way === "carry" || (way === "voice" && d?.bed === "b")
            ? `${poss(sc.a.track.title)} voice over ${poss(sc.b.track.title)} band`
            : way === "layer"
              ? `${poss(sc.b.track.title)} build on top of ${sc.a.track.title}, then it lands`
              : `${poss(sc.b.track.title)} voice over ${poss(sc.a.track.title)} band`,
      });
    } else cards.push({ big: [KIND[tr.kind]], small: tr.kind === "drop" ? ((d?.move && MOVE_SAYS[d.move]) ?? "the new one lands on the one") : tr.kind === "cut" ? "straight over, on the beat" : d?.style === "wash" ? "the old one fades into a reverb" : d?.style === "muffle" ? "the old one closes down as it fades" : "one fades into the other" });
    if (d?.nudgeMs !== undefined && tr.kind === "blend") cards.push({ big: ["Drums lined up"], small: `moved ${d.nudgeMs} ms${d.beatShift ? `, ${d.beatShift} beat${d.beatShift > 1 ? "s" : ""} on` : ""}` });
    match.replaceChildren(
      ...cards.map((c, i) => {
        const m = el("div", c.good ? "m good" : "m");
        const big = el("strong");
        big.append(...c.big);
        m.append(big, el("span", undefined, c.small));
        m.style.transitionDelay = `${i * 140}ms`;
        return m;
      }),
    );
  };

  // ------------------ TITLES ------------------
  type Ttl = { el: HTMLElement; label: HTMLElement; h1: HTMLElement; /** the name, and TIDAL's marks after it */ t: HTMLElement; marks: HTMLElement; by: HTMLElement; tags?: HTMLElement; key: string };
  const ttl = (withTags: boolean): Ttl => {
    const e = el("div", "ttl");
    const label = el("div", "label");
    const h1 = el("h1");
    const t = el("span", "t");
    const marks = el("span", "marks");
    h1.append(t, marks);
    const by = el("div", "by");
    e.append(label, h1, by);
    const tags = withTags ? el("div", "tags") : undefined;
    if (tags) e.appendChild(tags);
    main.appendChild(e);
    return { el: e, label, h1, t, marks, by, tags, key: "" };
  };
  const nowTtl = ttl(true);
  const nextTtl = ttl(false);
  // How TIDAL marks each track (asked once a track)
  const marked = new Map<string, Marks | null>();
  const marksAsked = new Map<string, ((m: Marks) => void)[]>();
  const marksFor = (id: string, then: (m: Marks) => void) => {
    const known = marked.get(id);
    if (known) return then(known);
    const list = marksAsked.get(id);
    if (list) return void list.push(then);
    marksAsked.set(id, [then]);
    src
      .marks(id)
      .then((m) => {
        if (!m) return;
        marked.set(id, m);
        for (const fn of marksAsked.get(id) ?? []) fn(m);
      })
      .catch(() => {})
      .finally(() => marksAsked.delete(id));
  };
  // TIDAL's own badges, drawn as its page draws them (see its badge component: an <i> with the svg in it). The ones
  // TIDAL keeps in its page are used from there, so they are whatever TIDAL has now; the same drawings are kept
  // here for a page that doesn't have them. (The AI badge TIDAL writes out in place, as here.)
  const PLATE = "var(--profile-content-color, var(--market-core-fill-white-color, #fff))";
  const INK = "var(--profile-background, var(--market-core-fill-black-color, #000))";
  const BADGES: Record<keyof Marks, { title: string; symbol?: string; ratio: number; svg: string }> = {
    explicit: {
      title: "Explicit",
      symbol: "explicit-badge",
      ratio: 1,
      svg: `<svg viewBox="0 0 16 16" fill="none"><rect width="16" height="16" rx="4" fill="${PLATE}"/><path d="M5.97215 11V4.7H10.1392V5.627H7.05215V7.301H9.70715V8.21H7.05215V10.073H10.1932V11H5.97215Z" fill="${INK}"/></svg>`,
    },
    ai: {
      title: "AI-generated",
      ratio: 1,
      svg: `<svg viewBox="0 0 16 16" fill="none"><rect width="16" height="16" rx="4" fill="${PLATE}"/><path d="M3.77102 11L6.18302 4.7H7.40702L9.81902 11H8.68502L7.06502 6.563L6.83102 5.834H6.75902L6.53402 6.563L4.90502 11H3.77102ZM4.95002 9.488V8.57H8.64002V9.488H4.95002ZM10.6128 11V4.7H11.6928V11H10.6128Z" fill="${INK}"/></svg>`,
    },
    upload: {
      title: "Uploaded",
      symbol: "uploaded-badge",
      ratio: 1,
      svg: `<svg viewBox="0 0 16 16" fill="none"><rect width="16" height="16" rx="4" fill="var(--profile-content-color, white)" fill-opacity="0.1"/><path d="M11.8042 6.91092C12.0621 7.16013 12.0698 7.57163 11.8208 7.82986C11.5718 8.08787 11.1603 8.09511 10.9019 7.84646L8.64995 5.67459V11.8543C8.64952 12.2129 8.35824 12.5037 7.99956 12.5037C7.64083 12.5037 7.34959 12.2129 7.34917 11.8543L7.34917 5.67654L5.09819 7.84646C4.83987 8.09521 4.42835 8.08778 4.17924 7.82986C3.93026 7.57158 3.93789 7.16011 4.19584 6.91092L7.54936 3.67849C7.80114 3.43581 8.19994 3.43579 8.4517 3.67849L11.8042 6.91092Z" fill="var(--profile-content-color, white)" fill-opacity="0.55"/></svg>`,
    },
    // (Dolby's double D)
    atmos: {
      title: "Dolby Atmos",
      symbol: "atmos-logo",
      ratio: 15 / 14,
      svg: `<svg viewBox="0 0 15 14" fill="none"><path fill-rule="evenodd" clip-rule="evenodd" d="M3.88264 4H3V9.99999H3.88264C5.53074 9.99999 6.87419 8.65274 6.87419 6.99998C6.87419 5.34725 5.53074 4 3.88264 4ZM10.628 10H11.5106V4.00001H10.628C8.97986 4.00001 7.6364 5.34726 7.6364 7C7.6364 8.65275 8.97986 10 10.628 10Z" fill="#B2B2BF"/><rect x="0.5" y="0.5" width="13.5106" height="13" rx="1.5" stroke="#EBEBFF" stroke-opacity="0.2"/></svg>`,
    },
  };
  const MARKS = ["explicit", "ai", "upload", "atmos"] as const;
  const badge = (key: keyof Marks) => {
    const b = BADGES[key];
    const mark = el("i");
    mark.title = b.title;
    mark.dataset.mark = key;
    mark.style.aspectRatio = String(b.ratio);
    mark.innerHTML = b.symbol && document.getElementById(b.symbol) ? `<svg><use href="#${b.symbol}" width="100%" height="100%"></use></svg>` : b.svg;
    return mark;
  };
  const fillTrack = (d: Pick<StageDeck, "id" | "track">) => (b: Ttl) => {
    setText(b.t, titleOf(d));
    setText(b.by, artistsOf(d));
    b.marks.replaceChildren();
    marksFor(d.id, (m) => {
      // (the name may have changed hands since it was asked)
      if (b.key !== d.id || b.t.textContent !== titleOf(d)) return;
      b.marks.replaceChildren(...MARKS.filter((key) => m[key]).map(badge));
    });
  };
  /** The title changes (at the swap, a skip, a mashup): the old one lifts away, the new one comes up */
  const replace = (b: Ttl, key: string, fill: (b: Ttl) => void, unseen = false) => {
    if (b.key === key) return;
    // (one that isn't in sight is simply filled in: the last name it had isn't shown leaving)
    if (!b.key || unseen) {
      b.key = key;
      for (const p of [b.h1, b.by]) for (const an of p.getAnimations()) an.cancel();
      return fill(b);
    }
    b.key = key;
    const parts = [b.h1, b.by];
    for (const p of parts) p.animate([{ opacity: 1, transform: "none" }, { opacity: 0, transform: "translateY(-12px)" }], { duration: 220, easing: "ease-in", fill: "forwards" });
    setTimeout(() => {
      // (it has changed again meanwhile: that one fills it in)
      if (b.key !== key) return;
      fill(b);
      for (const p of parts) p.animate([{ opacity: 0, transform: "translateY(16px)" }, { opacity: 1, transform: "none" }], { duration: 420, easing: GLIDE, fill: "forwards" });
    }, 230);
  };
  const placeTtl = (b: Ttl, x: number, width: number, size: number, opacity: number) => {
    b.el.style.width = `${Math.round(width)}px`;
    b.el.style.transform = `translate(${(x - width / 2).toFixed(1)}px, ${geo.top + geo.S + 12}px)`;
    b.el.style.opacity = opacity.toFixed(3);
    b.h1.style.fontSize = `${size.toFixed(1)}px`;
    b.by.style.fontSize = `${Math.max(14, size * 0.42).toFixed(1)}px`;
  };
  let tagsKey = "";
  let nextSeen = false;
  const NOTE_FOR = 8000;
  let noteShown: string | undefined;
  let noteAt = 0;
  let beatDot: HTMLElement | undefined;
  /** "15 Jun 2012"; only the year when that is all there is (a release dated the first of January is one with only a year on it) */
  const released = (date?: string) => {
    const m = /^(\d{4})(?:-(\d{2})-(\d{2}))?/.exec(date ?? "");
    if (!m || Number(m[1]) <= 1900) return "";
    if (!m[2] || (m[2] === "01" && m[3] === "01")) return m[1];
    const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][Number(m[2]) - 1];
    return month ? `${m[3] ? `${Number(m[3])} ` : ""}${month} ${m[1]}` : m[1];
  };
  const renderTitles = (sc: Scene, t: number, idle?: Stage["idle"]) => {
    const { tr, b, k } = sc;
    const mashing = tr?.kind === "mashup" && !!tr.songs && sc.phase === "merged";
    const lead = sc.lead;
    const big = clamp(geo.S * 0.14, 28, 64);
    const small = clamp(geo.S * 0.085, 18, 30);
    const two = sc.phase === "decks" || sc.phase === "join";
    if (mashing) {
      setText(nowTtl.label, "Mashup");
      nowTtl.label.classList.remove("accent");
      replace(nowTtl, `m|${tr!.songs!.a}|${tr!.songs!.b}`, (bl) => {
        bl.t.replaceChildren(tr!.songs!.a, el("span", "x2", " × "), tr!.songs!.b);
        bl.marks.replaceChildren();
        setText(bl.by, [tr!.songs!.artistA, tr!.songs!.artistB].filter(Boolean).join(" × "));
      });
    } else if (lead) {
      // Over the name: the mix that is seconds away, else what the DJ is busy with (when the records over the cover
      // aren't saying it), else what it had to say about the last thing asked of it
      const doing = !two && status.mode !== "follow" && !dig.classList.contains("on") ? status.busy : undefined;
      const coming = tr && b && lead.id !== b.id && (sc.near || sc.phase === "merged") ? `${NEXT[tr.kind]} ${titleOf(b)}${t < tr.start ? ` · ${mmss(tr.start - t)}` : ""}` : undefined;
      // (what it had to say stays up for a few seconds: the session keeps it until the next thing is asked)
      const note = !two && status.note && performance.now() - noteAt < NOTE_FOR ? status.note : undefined;
      setText(nowTtl.label, coming ?? (doing ? `${doing}…` : (note ?? "Now playing")));
      nowTtl.label.classList.toggle("accent", !!(coming ?? doing));
      replace(nowTtl, lead.id, fillTrack(lead));
    } else if (idle?.track) {
      // (the song being picked up: its name goes with its cover)
      setText(nowTtl.label, "");
      nowTtl.label.classList.remove("accent");
      replace(nowTtl, idle.id, fillTrack({ id: idle.id, track: idle.track }));
    } else {
      setText(nowTtl.label, status.phase === "starting" ? "Getting ready" : "");
      nowTtl.label.classList.remove("accent");
      nowTtl.key = "";
      setText(nowTtl.t, "");
      nowTtl.marks.replaceChildren();
      setText(nowTtl.by, "");
    }
    if (two) {
      placeTtl(nowTtl, lerp(geo.L, geo.C, k), lerp(geo.S + 80, geo.W * 0.8, k), lerp(small, big, k), clamp(1 - Math.sin(Math.PI * k) * 0.6));
      replace(nextTtl, b!.id, fillTrack(b!), !nextSeen);
      nextSeen = true;
      setText(nextTtl.label, `${NEXT[tr!.kind]} ${mmss(Math.max(0, tr!.start - t))}`);
      nextTtl.label.classList.add("accent");
      placeTtl(nextTtl, lerp(geo.R, geo.C, k), geo.S + 80, small, clamp(1 - k * 3));
    } else {
      placeTtl(nowTtl, geo.C, geo.W * 0.8, big, 1);
      nextTtl.el.style.opacity = "0";
      nextSeen = false;
    }
    // tempo (as it is heard: a track sped up or slowed down shows it), key, when it came out, where it's at
    const tags = nowTtl.tags!;
    if (lead) {
      const shift = (lead.rate - 1) * 100;
      const parts = [
        `${(lead.bpm * lead.rate).toFixed(0)} BPM${Math.abs(shift) >= 0.1 ? ` (${shift > 0 ? "+" : "−"}${Math.abs(shift).toFixed(1)}%)` : ""}`,
        lead.key ? `${camelot(lead.key)} · ${NOTES[lead.key.tonic]} ${lead.key.mode}` : "",
        released(lead.track.album?.releaseDate),
        `${mmss(lead.pos)} / ${mmss(lead.duration)}`,
      ].filter(Boolean);
      const key = parts.join("|");
      if (key !== tagsKey) {
        tagsKey = key;
        tags.replaceChildren(
          ...parts.map((part, i) => {
            const s = el("span");
            if (i === 0) {
              beatDot = el("i", "beat");
              s.append(beatDot);
            }
            s.append(part);
            return s;
          }),
        );
      }
      // a dot on the tempo blinks on the beat
      if (lead.period > 0 && !paused && lead.started && (lead.startsAt ?? 0) <= t) {
        const beat = Math.floor((lead.pos - lead.phase) / lead.period);
        if (beat !== lastBeat) {
          lastBeat = beat;
          beatDot?.animate([{ opacity: 1 }, { opacity: 0.25 }], { duration: Math.min(400, lead.period * 900), easing: "ease-out" });
        }
      }
    } else if (tagsKey) {
      tagsKey = "";
      tags.replaceChildren();
    }
    tags.style.opacity = two ? String(k) : "1";
  };

  // ------------------ DIGGING ------------------
  // While the DJ looks for music (picking a set, asking TIDAL, finding a song to mash up with), records flick past
  // over the cover. A record it has pulled out (a song it is trying for a mashup, the one it then puts it together
  // with) lands on top and stays there for as long as it is busy with it. Only while one cover is on the stage with
  // no mix on or coming up: two decks, and a mix being played out, are never covered.
  type Dig = { text: string; hold?: string; pool: string[]; /** nothing is being done: no dots counting after it */ still?: boolean };
  let digStill = false;
  let digTimer: ReturnType<typeof setInterval> | undefined;
  let digDots: ReturnType<typeof setInterval> | undefined;
  let digClear: ReturnType<typeof setTimeout> | undefined;
  let digLabel: HTMLElement | undefined;
  let digHeld: string | undefined;
  let stack: HTMLElement[] = [];
  const DEPTH = 6;
  const place = (i: number) => `translate(${i * 2}px, ${-i * 3}px) rotate(${(i % 2 ? 1 : -1) * i * 1.2}deg)`;
  const restack = () =>
    stack.forEach((c, i) => {
      c.style.transform = place(i);
      c.style.zIndex = String(10 - i);
    });
  const record = (id: string) => {
    const card = el("div", "rec");
    card.dataset.id = id;
    img(id, card);
    digStack.appendChild(card);
    return card;
  };
  /** The one on top flicks away and goes to the back */
  const flick = () => {
    if (stack.length < 2) return;
    const topCard = stack.shift()!;
    stack.push(topCard);
    topCard.animate(
      [
        { transform: topCard.style.transform, opacity: 1 },
        { transform: "translate(-70%, -18%) rotate(-16deg)", opacity: 0, offset: 0.55 },
        { transform: place(stack.length - 1), opacity: 0 },
      ],
      { duration: 520, easing: "cubic-bezier(.3,.1,.3,1)" },
    );
    for (const c of stack) c.style.transition = `transform .4s ${GLIDE}`;
    restack();
  };
  /** A record is pulled out: it lands on top of the others */
  const pull = (id: string) => {
    let card = stack.find((c) => c.dataset.id === id);
    if (card && card === stack[0]) return;
    if (card) stack.splice(stack.indexOf(card), 1);
    else card = record(id);
    stack.unshift(card);
    for (const c of stack.splice(DEPTH)) c.remove();
    for (const c of stack) c.style.transition = `transform .4s ${GLIDE}`;
    restack();
    card.animate(
      [
        { transform: "translate(70%, -18%) rotate(16deg)", opacity: 0 },
        { transform: place(0), opacity: 1 },
      ],
      { duration: 520, easing: GLIDE },
    );
  };
  /** The records that flick past: what is coming up (never what is playing, or has played), as far as their covers are at hand */
  const fillStack = (pool: string[]) => {
    const ids = pool.filter((id) => covered.get(id) && !stack.some((c) => c.dataset.id === id)).sort(() => Math.random() - 0.5);
    if (!ids.length) return;
    for (const id of ids.slice(0, DEPTH - stack.length)) stack.push(record(id));
    restack();
  };
  const digging = (d: Dig | undefined) => {
    const on = !!d;
    if (on !== dig.classList.contains("on")) {
      dig.classList.toggle("on", on);
      main.classList.toggle("digging", on);
      clearInterval(digTimer);
      digTimer = undefined;
      clearInterval(digDots);
      clearTimeout(digClear);
      digHeld = undefined;
      const empty = () => {
        stack = [];
        digStack.replaceChildren();
      };
      // (the records stay as they are while they fade away)
      if (!on) return void (digClear = setTimeout(empty, 450));
      empty();
      digLabel = el("span");
      const dots = el("i", undefined, "");
      digText.replaceChildren(digLabel, dots);
      let n = 0;
      digDots = setInterval(() => setText(dots, digStill ? "" : ".".repeat((n++ % 3) + 1)), 350);
    }
    if (!d) return;
    digStill = !!d.still;
    setText(digLabel ?? null, d.text);
    if (stack.length < DEPTH) fillStack(d.pool);
    if (d.hold) {
      clearInterval(digTimer);
      digTimer = undefined;
      if (digHeld !== d.hold) pull((digHeld = d.hold));
    } else {
      digHeld = undefined;
      digTimer ??= setInterval(flick, 560);
    }
  };

  // ------------------ THE BREAKDOWN ------------------
  // A waveform is a thousand bars, each in two strengths and two halves, drawn afresh every frame. Each bar drawn on
  // its own, with a colour of its own, was a third of everything the page did while the full screen was up (measured
  // in TIDAL, 2026-12-22). So the bars of a lane are sorted by how strongly they are lit, in steps too fine to see,
  // and all of one strength are drawn one after the other, the colour set once for them: x, top and height of each,
  // the faint peaks first, then the middles.
  const BAR_LEVELS = 64;
  const HALVES: Half[] = ["top", "low"];
  const barsOf: number[][] = Array.from({ length: 2 * (BAR_LEVELS + 1) }, () => []);
  // STRIPS. And they aren't drawn every frame at all: some seven thousand rectangles a frame is what kept the graphics
  // of a small computer busy (17 frames a second through a software driver, 94 without the waveform: 2026-12-29).
  // How a lane looks goes by the song and by what is planned, not by what time it is, so it is drawn once, a good deal
  // wider than the screen, and that picture is slid along. It is drawn again when it runs out, when the plan changes,
  // and when a mix that is coming up has the view close in on it by more than STRETCH.
  type Strip = { canvas: HTMLCanvasElement; key: string; /** the time at its left edge, its pixels a second, how wide it is */ from: number; pps: number; width: number; used: boolean };
  const strips = new Map<string, Strip>();
  const STRETCH = 0.03;
  const COL = 2;
  let waveIds = 0;
  const waveId = new WeakMap<object, number>();
  /** Draws a lane from `from` seconds on into a strip */
  const paintStrip = (s: Strip, dpr: number, laneH: number, map: MapPoint[], d: StageDeck, color: RGB, heard: ((h: Half, tm: number) => number) | undefined) => {
    const w = Math.ceil(s.width * dpr);
    const h = Math.ceil(laneH * dpr);
    if (s.canvas.width !== w || s.canvas.height !== h) {
      s.canvas.width = w;
      s.canvas.height = h;
    }
    const c = s.canvas.getContext("2d");
    if (!c) return;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, s.width, laneH);
    const mid = laneH / 2;
    const half = laneH / 2 - 1;
    const wave = waveOf(d.id);
    for (const b of barsOf) b.length = 0;
    for (let x = 0; x < s.width; x += COL) {
      const tm = s.from + x / s.pps;
      const p = posAt(map, tm);
      if (p < 0 || p > d.duration) continue;
      let pk = 0.5;
      let rm = 0.4;
      if (wave) {
        const i = Math.floor(p * wave.rate);
        const n = Math.max(1, Math.ceil((COL / s.pps) * wave.rate * rateAt(map, tm)));
        pk = 0;
        rm = 0;
        for (let k = 0; k < n; k++) {
          pk = Math.max(pk, wave.peak[i + k] ?? 0);
          rm = Math.max(rm, wave.rms[i + k] ?? 0);
        }
        // (a little fuller than linear, so quiet passages still have a shape)
        pk = Math.pow(pk / 255, 0.75);
        rm = Math.pow(rm / 255, 0.75);
      }
      for (const h of HALVES) {
        const on = heard ? heard(h, tm) : 1;
        const strong = 0.3 + 0.7 * on;
        // (a bar is put with the others of its strength: see BAR_LEVELS)
        const level = Math.round((0.12 + 0.78 * on) * BAR_LEVELS);
        const hp = pk * half * strong;
        const hr = rm * half * strong;
        if (hp > 0) barsOf[level].push(x, h === "top" ? mid - hp : mid, hp);
        if (hr > 0) barsOf[BAR_LEVELS + 1 + level].push(x, h === "top" ? mid - hr : mid, hr);
      }
    }
    // (the peaks first, the fuller middle of each bar over them)
    for (let k = 0; k < barsOf.length; k++) {
      const b = barsOf[k];
      if (!b.length) continue;
      const strong = k > BAR_LEVELS;
      const a = ((strong ? k - BAR_LEVELS - 1 : k) / BAR_LEVELS) * (strong ? 1 : 0.45);
      c.fillStyle = `rgba(${color[0]},${color[1]},${color[2]},${a.toFixed(3)})`;
      // (each bar as a rectangle of its own, NOT all of them as one path: a path of a thousand rectangles is
      // quick to write down and slow to draw. TIDAL's graphics process took 107 ms over each frame's, and the
      // full screen ran at 10 frames a second: 1.21.1, measured in TIDAL on 2026-12-22. Rectangles of one colour
      // in a row are drawn together by the browser itself.)
      for (let i = 0; i < b.length; i += 3) c.fillRect(b[i], b[i + 1], COL - 0.6, b[i + 2]);
    }
  };
  // (the marks' labels likewise: each drawn once, for as long as it is in use)
  const pills = new Map<string, { canvas: HTMLCanvasElement; w: number }>();
  const pillOf = (label: string, strong: boolean, dpr: number) => {
    const key = `${dpr}|${strong ? 1 : 0}|${label}`;
    let p = pills.get(key);
    if (p) return p;
    const canvas = document.createElement("canvas");
    const c = canvas.getContext("2d")!;
    const font = `500 12px ${T.text}`;
    c.font = font;
    // (a whole number of the screen's pixels)
    const w = Math.ceil((c.measureText(label).width + 14) * dpr) / dpr;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(18 * dpr);
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.font = font;
    c.fillStyle = strong ? "#fff" : "rgba(37,37,37,.85)";
    c.beginPath();
    c.roundRect(0, 0, w, 18, 9);
    c.fill();
    c.fillStyle = strong ? "#000" : "#e4e4e7";
    c.textAlign = "center";
    c.fillText(label, w / 2, 13);
    if (pills.size > 40) pills.clear();
    pills.set(key, (p = { canvas, w }));
    return p;
  };
  /** The slanted lines over what is still to be decided, as a pattern: sixteen pixels of them, over and over */
  let hatch: { dpr: number; pattern: CanvasPattern | null } | undefined;
  const hatching = (dpr: number) => {
    if (hatch?.dpr === dpr) return hatch.pattern;
    const tile = document.createElement("canvas");
    // (a whole number of pixels, or there is a seam)
    const n = (tile.width = tile.height = Math.round(16 * dpr));
    const c = tile.getContext("2d")!;
    c.strokeStyle = "rgba(255,255,255,.08)";
    c.lineWidth = 6 * dpr;
    c.beginPath();
    for (const x of [-n, 0, n]) {
      c.moveTo(x - n, 2 * n);
      c.lineTo(x + 2 * n, -n);
    }
    c.stroke();
    hatch = { dpr, pattern: g.createPattern(tile, "repeat") };
    return hatch.pattern;
  };
  const draw = (sc: Scene, st: Stage | undefined, t: number) => {
    const dpr = Math.min(weak || heavy ? 1.25 : 2, window.devicePixelRatio || 1);
    const W = (size.tlW ||= timeline.clientWidth);
    const H = (size.tlH ||= timeline.clientHeight);
    if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
      canvas.width = Math.round(W * dpr);
      canvas.height = Math.round(H * dpr);
    }
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    if (!st || H < 40) return;
    const tr = sc.tr;
    const pair = !!tr && !!sc.a && !!sc.b;
    // (no song in the mixer: no line that says "Now" over nothing)
    if (!pair && !sc.lead) return void (view = undefined);
    // what's shown: 40 s around now; for a mix that's coming, from now to just past its end
    const span = pair && tr!.end - t > 30 ? Math.min(90, tr!.end - t + 12) / 0.7 : 40;
    const playX = Math.round(W * 0.3);
    const pps = W / span;
    // (while the waveform is dragged, everything on it moves along with the mouse, and "Now" stays where it is)
    const shift = scrub?.dx ?? 0;
    const xOf = (time: number) => playX + shift + (time - t) * pps;
    const tOf = (x: number) => t + (x - playX - shift) / pps;
    // (not while a mix is shown or under way, or a mashup plays: a seek then throws away what the mix has planned)
    const locked = pair || (!!tr && t >= tr.start - 2 && t < tr.end) || (tr?.kind === "mashup" && t < tr.end);
    view = { pps, playX, t, lead: sc.lead, locked };
    if (locked !== timelineLocked) {
      timelineLocked = locked;
      timeline.classList.toggle("locked", locked);
      if (locked && scrub) {
        // (a drag under way when a mix comes up is let go of, without a seek)
        try {
          timeline.releasePointerCapture(scrub.pointer);
        } catch {}
        scrub = undefined;
        timeline.classList.remove("grabbing");
      }
    }
    g.font = `500 12px ${T.text}`;
    const mashing = tr?.kind === "mashup";
    const arr = mashOf(tr);

    // rows: the tempo (when there's room), the marks, then a lane for each track
    const tempoH = pair && H > 170 ? 48 : 0;
    // (two rows of labels: ones that would run into each other go one under the other)
    const marksH = pair ? 46 : 18;
    const lanesTop = tempoH + marksH;
    const gap = pair ? 12 : 0;
    const laneH = pair ? Math.max(30, (H - lanesTop - 22 - gap) / 2) : Math.max(30, H - lanesTop - 10);
    const lanes: { d: StageDeck; color: RGB; side: "a" | "b"; y: number }[] = [];
    if (pair) {
      lanes.push({ d: sc.a!, color: WHITE, side: "a", y: lanesTop });
      lanes.push({ d: sc.b!, color: ACCENT, side: "b", y: lanesTop + laneH + gap });
    } else if (sc.lead) lanes.push({ d: sc.lead, color: WHITE, side: "a", y: lanesTop });

    // the stretch the two overlap
    if (pair) {
      const x0 = Math.max(0, xOf(tr!.start));
      const x1 = Math.min(W, xOf(tr!.end));
      if (x1 > x0) {
        const grd = g.createLinearGradient(x0, 0, x1, 0);
        grd.addColorStop(0, "rgba(255,255,255,.06)");
        grd.addColorStop(1, "rgba(51,255,238,.08)");
        g.fillStyle = grd;
        g.fillRect(x0, lanesTop - 4, x1 - x0, laneH * 2 + gap + 8);
      }
    }

    // each track's waveform, its top half and its bass half each lit for as long as they are heard (see STRIPS)
    const planKey = pair ? `${tr!.kind}|${tr!.start}|${tr!.swap}|${tr!.mid}|${tr!.end}|${tr!.beat}|${JSON.stringify(tr!.detail ?? 0)}|${arr ? `${arr.from}|${arr.end}|${JSON.stringify(arr.blocks)}` : ""}` : "";
    for (const s of strips.values()) s.used = false;
    let painted = false;
    for (const { d, color, side, y } of lanes) {
      const map = d.map?.length ? d.map : [{ t: (d.swap ?? t) - d.pos, pos: 0, rate: 1 }];
      const mid = y + laneH / 2;
      const half = laneH / 2 - 1;
      const wave = waveOf(d.id);
      if (wave && !waveId.has(wave)) waveId.set(wave, ++waveIds);
      const key = `${side}|${wave ? waveId.get(wave) : 0}|${d.duration}|${laneH.toFixed(1)}|${dpr}|${map.map((m) => `${(m.t - m.pos / m.rate).toFixed(2)},${m.t.toFixed(2)},${m.rate.toFixed(4)}`).join(";")}|${planKey}`;
      let s = strips.get(d.id);
      const left = tOf(0);
      const right = tOf(W);
      const covers = !!s && s.from <= left && s.from + s.width / s.pps >= right;
      const stretch = s ? Math.abs(pps / s.pps - 1) : 1;
      // (one a frame where the other can wait: two that only want to be sharper again take turns)
      if (!s || s.key !== key || !covers || (stretch > STRETCH && (!painted || stretch > 3 * STRETCH))) {
        s ??= { canvas: document.createElement("canvas"), key, from: 0, pps, width: 0, used: true };
        s.key = key;
        s.pps = pps;
        s.width = Math.ceil(W * 1.4);
        // (on the same bars as the strip before it, so that nothing jumps when one follows the other)
        s.from = (Math.floor(((left - (W * 0.05) / pps) * pps) / COL) * COL) / pps;
        paintStrip(s, dpr, laneH, map, d, color, pair ? (h, tm) => heardOf(tr!, side, h, tm, arr) : undefined);
        strips.set(d.id, s);
        painted = true;
      }
      s.used = true;
      // (dimmed behind "Now"; while the waveform is dragged, behind where letting go would take it)
      const k = (s.pps * dpr) / pps;
      const x0 = (left - s.from) * s.pps * dpr;
      const h = Math.ceil(laneH * dpr);
      g.globalAlpha = 0.35;
      g.drawImage(s.canvas, x0, 0, playX * k, h, 0, y, playX, h / dpr);
      g.globalAlpha = 1;
      g.drawImage(s.canvas, x0 + playX * k, 0, (W - playX) * k, h, playX, y, W - playX, h / dpr);
      // what the halves are, at the start of the lane
      if (pair) {
        g.textAlign = "left";
        g.font = `600 11px ${T.text}`;
        g.fillStyle = `rgba(${color[0]},${color[1]},${color[2]},.85)`;
        const voiced = mashing && arr?.halves !== "bass";
        g.fillText(voiced ? "voice" : "top", 4, mid - half + 11);
        g.fillText(voiced ? "band" : "bass", 4, mid + half - 3);
        g.font = `500 12px ${T.text}`;
      }
    }
    for (const [id, s] of strips) if (!s.used) strips.delete(id);

    // beats: each track's ticked off beside its lane, where the two overlap; there they meet, one above the other
    if (pair && !mashing) {
      for (const { d, color, side, y } of lanes) {
        if (!(d.period > 0) || !d.map?.length) continue;
        const map = d.map;
        const from = Math.max(tr!.start, tOf(0)) - 1;
        const to = Math.min(tr!.end, tOf(W)) + 1;
        const k0 = Math.ceil((posAt(map, from) - d.phase) / d.period);
        const edge = side === "a" ? y + laneH + 1 : y - 1;
        for (let k = k0; ; k++) {
          const tm = timeAt(map, d.phase + k * d.period);
          if (tm > to || k - k0 > 600) break;
          if (tm < tr!.start || tm > tr!.end) continue;
          const x = xOf(tm);
          if (x < 0 || x > W) continue;
          const down = ((k % 4) + 4) % 4 === 0;
          const len = down ? gap / 2 : gap / 4;
          g.fillStyle = `rgba(${color[0]},${color[1]},${color[2]},${down ? 0.9 : 0.45})`;
          g.fillRect(Math.round(x) - 0.5, side === "a" ? edge : edge - len, 1, len);
        }
      }
    }

    // the tempo each is heard at: slowed down or sped up to meet the other, and back to its own
    if (tempoH) {
      const decks = [lanes[0], lanes[1]];
      let lo = Infinity;
      let hi = -Infinity;
      const bpmAt = (d: StageDeck, tm: number) => {
        const map = d.map?.length ? d.map : [{ t: (d.swap ?? t) - d.pos, pos: 0, rate: 1 }];
        let r = rateAt(map, tm);
        // (where the mixer's own record of it runs out, the plan says how it glides back)
        const det = tr!.detail;
        if (d === sc.b && det?.glideAt !== undefined && det.glide && map.length < 3 && tm > det.glideAt) r = lerp(det.speed ?? r, 1, smooth(clamp((tm - det.glideAt) / det.glide)));
        return d.bpm * r;
      };
      const samples = decks.map(({ d, side }) =>
        Array.from({ length: Math.ceil(W / 6) + 1 }, (_, i) => {
          const tm = tOf(i * 6);
          const p = posAt(d.map?.length ? d.map : [{ t: (d.swap ?? t) - d.pos, pos: 0, rate: 1 }], tm);
          const heard = p >= 0 && p <= d.duration && (heardOf(tr!, side, "top", tm, arr) > 0.05 || heardOf(tr!, side, "low", tm, arr) > 0.2);
          const v = bpmAt(d, tm);
          if (heard) {
            lo = Math.min(lo, v);
            hi = Math.max(hi, v);
          }
          return heard ? v : NaN;
        }),
      );
      if (Number.isFinite(lo)) {
        const pad = Math.max(2, (hi - lo) * 0.25);
        lo -= pad;
        hi += pad;
        const yOf = (v: number) => 6 + (1 - (v - lo) / (hi - lo)) * (tempoH - 14);
        decks.forEach(({ color }, di) => {
          g.strokeStyle = `rgba(${color[0]},${color[1]},${color[2]},.9)`;
          g.lineWidth = 2;
          g.beginPath();
          let down = false;
          const line = samples[di];
          line.forEach((v, i) => {
            if (!Number.isFinite(v)) return void (down = false);
            const x = i * 6;
            if (!down) g.moveTo(x, yOf(v));
            // (a level stretch, which is nearly all of it, is one line and not a hundred)
            else if (!(line[i + 1] === v && line[i - 1] === v)) g.lineTo(x, yOf(v));
            down = true;
          });
          g.stroke();
        });
        // the tempos now
        g.textAlign = "left";
        g.font = `600 12px ${T.text}`;
        let lx = playX + 8;
        decks.forEach(({ d, color, side }) => {
          if (!(heardOf(tr!, side, "top", t, arr) > 0.05 || heardOf(tr!, side, "low", t, arr) > 0.2)) return;
          const v = bpmAt(d, t);
          const label = `${v.toFixed(1)} BPM`;
          g.fillStyle = `rgba(${color[0]},${color[1]},${color[2]},1)`;
          g.fillText(label, lx, 14);
          lx += g.measureText(label).width + 14;
        });
        g.font = `500 12px ${T.text}`;
      }
    }

    // every move, where it happens
    if (pair) {
      const d = tr!.detail;
      const marks: { at: number; label: string; strong?: boolean }[] = [];
      const bpmB = d?.bpmB || sc.b!.bpm;
      if (mashing && arr) {
        const short = (x: StageDeck) => (x.track.title.length > 18 ? `${x.track.title.slice(0, 17)}…` : x.track.title);
        const named = (what: string) =>
          what
            .replace(/\bA's\b/g, poss(short(sc.a!)))
            .replace(/\bB's\b/g, poss(short(sc.b!)))
            .replace(/\bA\b/g, short(sc.a!))
            .replace(/\bB\b/g, short(sc.b!));
        // (said once for as long as it stays the same: blocks that follow each other doing the same thing are one stretch)
        const playing = blockAt(arr, t);
        let stretch: { at: number; label: string; strong?: boolean } | undefined;
        let until = -Infinity;
        for (const b of [...arr.blocks].sort((x, y) => x.from - y.from)) {
          const label = named(b.what);
          if (!stretch || stretch.label !== label || b.cut || b.from > until + 0.05) marks.push((stretch = { at: b.from, label, strong: b.cut }));
          if (b === playing) stretch.strong = true;
          until = b.to;
        }
        // who sings where
        for (const b of arr.blocks) {
          for (const { side, y, color } of lanes) {
            if (!b.sings?.[side]) continue;
            const x0 = Math.max(0, xOf(b.from) + 6);
            if (x0 > W - 40 || xOf(b.to) < 0) continue;
            g.font = `600 11px ${T.text}`;
            g.textAlign = "left";
            g.fillStyle = `rgba(${color[0]},${color[1]},${color[2]},.95)`;
            g.fillText("♪ sings", x0 + 40, y + 11);
            g.font = `500 12px ${T.text}`;
          }
        }
        // what is still to be decided
        const u0 = undecidedFrom(arr);
        if (u0 < arr.end - 0.5) {
          const x0 = Math.max(0, xOf(u0));
          const x1 = Math.min(W, xOf(arr.end));
          if (x1 > x0) {
            const pattern = hatching(dpr);
            if (pattern) {
              // (it moves with the stretch it lies on)
              pattern.setTransform(new DOMMatrix([1 / dpr, 0, 0, 1 / dpr, xOf(u0) % 16, lanesTop]));
              g.fillStyle = pattern;
              g.fillRect(x0, lanesTop, x1 - x0, laneH * 2 + gap);
            }
            marks.push({ at: u0, label: "decided as it comes up" });
          }
        }
        // (ended early: stopped as asked, with the one song left, or cut short where the voices fell behind)
        if (mash?.cut && !mash.stopped) marks.push({ at: mash.cut, label: "cut short: the voices weren't ready", strong: true });
        // (the line the other song lands on, which is what the build is for; and where it is on its own, if a singer rides on past that)
        const landed = arr.land !== undefined && !mash?.stopped && arr.land <= arr.end + 0.05;
        if (landed) marks.push({ at: arr.land!, label: `${short(sc.b!)} lands`, strong: t >= arr.land! - 4 * (arr.bar ?? 2) && t < arr.land! + 2 * (arr.bar ?? 2) });
        if (mash?.stopped || !landed || arr.end > arr.land! + 0.5) marks.push({ at: arr.end, label: mash?.stopped ? `stopped: ${short(mash.stopped === "a" ? sc.a! : sc.b!)} on its own` : `${short(sc.b!)} on its own`, strong: !!mash?.stopped });
        // how the taking out of the voices keeps up
        const feeds = mash?.feeds ?? [];
        if (feeds.length && t < arr.end) {
          const parts = feeds.map((f) => `${Math.min(f.played, f.wanted)}/${f.wanted}`);
          const ahead = Math.min(...feeds.map((f) => (f.spare === null ? Infinity : f.spare)));
          const text = `Voices taken out: ${parts.join(" · ")} pieces${Number.isFinite(ahead) ? ` · ${ahead.toFixed(1)} s ahead` : ""}${feeds.some((f) => f.missed) ? ` · ${feeds.reduce((n, f) => n + f.missed, 0)} done without` : ""}`;
          g.textAlign = "right";
          g.fillStyle = "#afafb6";
          // (the tempo line runs through here while the tempo is up: it makes way for the words)
          const ty = tempoH ? 14 : lanesTop - 30;
          const tw = g.measureText(text).width;
          g.clearRect(W - 4 - tw - 6, ty - 13, tw + 10, 18);
          g.fillText(text, W - 4, ty);
        }
      } else if (mashing) {
        marks.push({ at: tr!.start, label: d?.way === "carry" ? "Voice over the other band" : d?.way === "layer" ? "Build on top" : "Voice over the band", strong: true });
        if (tr!.mid) marks.push({ at: tr!.mid, label: "Lands" });
      } else if (tr!.kind === "blend") {
        const cut = d?.style === "echo" || d?.style === "roll";
        marks.push({ at: tr!.start, label: d?.style === "filter" ? "Mix in · filtered" : d?.style === "muffle" ? "Mix in · muffled" : "Mix in" });
        if (cut) marks.push({ at: d?.outEnd ?? tr!.swap, label: d?.style === "roll" ? "Roll · lands" : "Echo out · lands", strong: true });
        // (a track that comes in without a bass, a long intro, takes it over only as the other one leaves: that is no
        // swap to mark, and its mark sat on top of "Out")
        const bassAt = d?.bassAt ?? tr!.swap;
        if (!cut && bassAt < (d?.outEnd ?? tr!.end) - 2 * (tr!.beat ?? 0.5)) marks.push({ at: bassAt, label: d?.bassAt !== undefined || tr!.seq ? "Bass swap" : "Bass swap, about here", strong: true });
      } else marks.push({ at: tr!.swap, label: tr!.kind === "drop" ? (d?.move && MOVE_MARK[d.move] ? `${MOVE_MARK[d.move]} · drop` : "Drop") : tr!.kind === "cut" ? "Cut" : "Handover", strong: true });
      if (d?.glideAt !== undefined && d.glide && d.speed && Math.abs(d.speed - 1) > 0.001) marks.push({ at: d.glideAt + d.glide, label: `Back to ${bpmB.toFixed(0)} BPM` });
      // (a mashup ends on the other song on its own: said above)
      if (!(mashing && arr)) marks.push({ at: d?.outEnd ?? tr!.end, label: "Out" });
      marks.sort((x, y) => x.at - y.at);
      let lastRight = -Infinity;
      let row = 0;
      for (const m of marks) {
        const x = xOf(m.at);
        if (x < -40 || x > W + 40) continue;
        g.fillStyle = m.strong ? "rgba(255,255,255,.8)" : "rgba(255,255,255,.35)";
        g.fillRect(Math.round(x) - 0.5, tempoH + 4, 1, H - tempoH - 8);
        const pill = pillOf(m.label, !!m.strong, dpr);
        const w = pill.w;
        row = x - w / 2 < lastRight + 6 ? 1 - row : 0;
        const ly = tempoH + 2 + row * 21;
        const lx = clamp(x - w / 2, 0, W - w);
        g.drawImage(pill.canvas, lx, ly, w, 18);
        if (row === 0) lastRight = lx + w;
      }
    }

    // now
    g.fillStyle = "#fff";
    g.fillRect(playX - 1, Math.max(0, lanesTop - 6), 2, H - Math.max(0, lanesTop - 6));
    const target = scrub && scrubTarget(scrub.dx);
    if (target !== undefined) {
      // (where letting go will take the track, on a label of its own: the marks of a mix are up there too)
      const label = `${mmss(target)} / ${mmss(scrub!.lead.duration)}`;
      g.font = `600 12px ${T.text}`;
      const w = g.measureText(label).width + 14;
      const lx = clamp(playX - w / 2, 0, W - w);
      const ly = Math.max(0, lanesTop - 26);
      g.fillStyle = "#fff";
      g.beginPath();
      g.roundRect(lx, ly, w, 18, 9);
      g.fill();
      g.fillStyle = "#000";
      g.textAlign = "center";
      g.fillText(label, lx + w / 2, ly + 13);
    } else if (!pair) {
      g.textAlign = "center";
      g.fillText("Now", playX, lanesTop - 4);
    }
  };

  // ------------------ TIDAL'S CONTROLS ------------------
  // The waveform can be dragged to move the track (drag it right to go back, left to go on, the way a record is
  // moved under the needle), or clicked to go to that point. "Now" stays put, a label on it says where letting go
  // takes the track, and TIDAL is moved there: the DJ follows TIDAL's seeks as it always does.
  let view: { pps: number; playX: number; t: number; lead?: StageDeck; locked?: boolean } | undefined;
  let timelineLocked = false;
  let scrub: { pointer: number; x0: number; dx: number; lead: StageDeck; moved: boolean } | undefined;
  const leadMap = (d: StageDeck, t: number) => (d.map?.length ? d.map : [{ t: (d.swap ?? t) - d.pos, pos: 0, rate: 1 }]);
  /** The position in the lead track that is under "Now" with the waveform moved by dx */
  const scrubTarget = (dx: number) => {
    if (!scrub || !view) return undefined;
    const at = view.t - dx / view.pps;
    return clamp(posAt(leadMap(scrub.lead, view.t), at), 0, Math.max(0, scrub.lead.duration - 0.5));
  };
  timeline.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || !view?.lead || view.locked) return;
    scrub = { pointer: e.pointerId, x0: e.clientX, dx: 0, lead: view.lead, moved: false };
    timeline.setPointerCapture(e.pointerId);
    timeline.classList.add("grabbing");
    e.preventDefault();
  });
  timeline.addEventListener("pointermove", (e) => {
    if (!scrub || e.pointerId !== scrub.pointer) return;
    scrub.dx = e.clientX - scrub.x0;
    if (Math.abs(scrub.dx) > 3) scrub.moved = true;
  });
  const endScrub = (e: PointerEvent, cancel = false) => {
    if (!scrub || e.pointerId !== scrub.pointer) return;
    const s = scrub;
    let target: number | undefined;
    if (!cancel && view) {
      if (s.moved) target = scrubTarget(s.dx);
      else {
        // a click: that point of the waveform comes to "Now"
        const x = e.clientX - timeline.getBoundingClientRect().left;
        s.dx = view.playX - x;
        target = scrubTarget(s.dx);
      }
    }
    scrub = undefined;
    timeline.classList.remove("grabbing");
    try {
      timeline.releasePointerCapture(e.pointerId);
    } catch {}
    if (target !== undefined && Number.isFinite(target)) src.player.seek(target);
  };
  timeline.addEventListener("pointerup", (e) => endScrub(e));
  timeline.addEventListener("pointercancel", (e) => endScrub(e, true));

  prevBtn.addEventListener("click", () => src.player.previous());
  nextBtn.addEventListener("click", () => src.player.next());
  playBtn.addEventListener("click", () => {
    src.player.toggle();
    // (shown at once, not when TIDAL gets round to it)
    shownPlaying = !shownPlaying;
    playBtn.innerHTML = shownPlaying ? ICON_PAUSE : ICON_PLAY;
    playHeldUntil = Date.now() + 1500;
  });

  // The volume: TIDAL's own (the DJ's music follows it). Dragged, clicked, or the mouse wheel over it
  let volDrag: number | undefined;
  let wheelLeft = 0;
  let volHeld: { percent: number; until: number } | undefined;
  const setVol = (p: number) => {
    const percent = Math.round(clamp(p, 0, 100));
    volHeld = { percent, until: Date.now() + 800 };
    showVol(percent, false);
    src.player.setVolume(percent);
  };
  const volAt = (clientY: number) => {
    const r = volTrack.getBoundingClientRect();
    return ((r.bottom - clientY) / Math.max(1, r.height)) * 100;
  };
  volTrack.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    volDrag = e.pointerId;
    volTrack.setPointerCapture(e.pointerId);
    setVol(volAt(e.clientY));
    e.preventDefault();
  });
  volTrack.addEventListener("pointermove", (e) => {
    if (volDrag === e.pointerId) setVol(volAt(e.clientY));
  });
  const endVol = (e: PointerEvent) => {
    if (volDrag !== e.pointerId) return;
    volDrag = undefined;
    try {
      volTrack.releasePointerCapture(e.pointerId);
    } catch {}
  };
  volTrack.addEventListener("pointerup", endVol);
  volTrack.addEventListener("pointercancel", endVol);
  vol.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      const now = volHeld && Date.now() < volHeld.until ? volHeld.percent : src.player.volume().percent;
      // (a notch of the wheel is 5 %, 1 % with Shift held; a touchpad's small steps add up to the same. With Shift
      // the browser may turn the wheel sideways, so whichever way it moved counts)
      const vertical = Math.abs(e.deltaY) >= Math.abs(e.deltaX);
      // Scrolling up is louder, as on every other slider (deltaY < 0), whatever does the scrolling: telling a touchpad
      // from a wheel by its numbers (to turn the touchpad the other way) took some wheels for touchpads and turned them
      // the wrong way, and a touchpad already scrolls the way Windows is set to
      const delta = vertical ? e.deltaY : e.deltaX;
      const notch = e.shiftKey ? 1 : 5;
      // (small steps are added up until they make a whole percent: one by one they would be rounded away)
      wheelLeft += Math.abs(delta) >= 50 ? notch * Math.sign(-delta) : (-delta / 50) * notch;
      const whole = Math.trunc(wheelLeft);
      if (!whole) return;
      wheelLeft -= whole;
      setVol(now + whole);
    },
    { passive: false },
  );
  // The singer and the rest of the song, each at a level of its own: dragged, clicked, or the mouse wheel over it;
  // a click on the picture under one takes it away altogether, and brings it back; with Ctrl (or Alt) it leaves that
  // one alone on its own, and brings the others back. The arrow to their left opens the music up into its drums, its
  // bass and what else there is (guitars, keys, synths: whatever isn't one of the others), each a share of the music's level.
  const partRow = (part: BalancePart, ui: ReturnType<typeof partOf>, name: string, many: boolean, inst: boolean) => ({ part, ui, name, many, inst, back: 100, held: undefined as { percent: number; until: number } | undefined, shown: "", show: (_percent: number) => {}, set: (_percent: number) => {}, dragging: () => false as boolean });
  const PARTS = [
    partRow("vocals", partVocals, "Vocals", true, false),
    partRow("music", partMusic, "Music", false, false),
    partRow("drums", partDrums, "Drums", true, true),
    partRow("bass", partBass, "Bass", false, true),
    partRow("other", partOther, "Other instruments", true, true),
  ];
  // (whether the music is opened up: kept while TIDAL is open)
  const showInsts = () => {
    vol.classList.toggle("insts", instsOpen);
    volMore.title = instsOpen ? "Close the instruments" : "Each instrument on its own: drums, bass and the rest";
    if (instsOpen) src.balance.warm();
  };
  volMore.addEventListener("click", () => {
    instsOpen = !instsOpen;
    showInsts();
  });
  // (while they are open and the mouse is here, the song is kept taken apart, so that a move of one is heard at once)
  vol.addEventListener("pointerenter", () => instsOpen && src.balance.usable() && src.balance.warm());
  volInst.addEventListener("pointermove", () => instsOpen && src.balance.warm());
  /** One part on its own (or, where it already is, all of them back): among the singer, the drums, the bass and the rest with the instruments open, between the singer and the music without */
  const solo = (P: (typeof PARTS)[number]) => {
    const now = src.balance.now();
    const apart = instsOpen || P.inst;
    const leaves = PARTS.filter((Q) => Q.part === "vocals" || (apart ? Q.inst : Q.part === "music"));
    const others = leaves.filter((Q) => Q !== P);
    const alone = now[P.part] > 0 && others.every((Q) => now[Q.part] === 0);
    for (const Q of others) Q.set(alone ? 100 : 0);
    if (now[P.part] === 0) P.set(P.back || 100);
    // (an instrument is heard through the music's bar)
    if (P.inst && now.music === 0) PARTS[1].set(100);
  };
  let partDrags = 0;
  for (const P of PARTS) {
    const show = (percent: number) => {
      const key = String(percent);
      if (key === P.shown) return;
      P.shown = key;
      setText(P.ui.pct, `${percent}%`);
      P.ui.fill.style.height = `${percent}%`;
      P.ui.box.classList.toggle("off", percent === 0);
      P.ui.box.title = `${P.name}: ${percent}% of what ${P.many ? "they are" : "it is"} in the ${P.inst ? "music" : "song"}. The mouse wheel works on it; a click on the picture takes ${P.many ? "them" : "it"} out or brings ${P.many ? "them" : "it"} back, and with Ctrl leaves ${P.many ? "them" : "it"} on ${P.many ? "their" : "its"} own`;
    };
    const set = (p: number) => {
      const percent = Math.round(clamp(p, 0, 100));
      P.held = { percent, until: Date.now() + 800 };
      show(percent);
      src.balance.set(P.part, percent);
      if (P.inst) showMore();
    };
    const at = (clientY: number) => {
      const r = P.ui.track.getBoundingClientRect();
      // (the last few percent at either end are the end: nobody lands a mouse on exactly 100)
      const p = ((r.bottom - clientY) / Math.max(1, r.height)) * 100;
      return p > 96 ? 100 : p < 4 ? 0 : p;
    };
    let drag: number | undefined;
    P.ui.track.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      drag = e.pointerId;
      partDrags++;
      vol.classList.add("parting");
      P.ui.track.setPointerCapture(e.pointerId);
      set(at(e.clientY));
      e.preventDefault();
    });
    P.ui.track.addEventListener("pointermove", (e) => {
      if (drag === e.pointerId) set(at(e.clientY));
    });
    const end = (e: PointerEvent) => {
      if (drag !== e.pointerId) return;
      drag = undefined;
      if (--partDrags <= 0) {
        partDrags = 0;
        vol.classList.remove("parting");
      }
      try {
        P.ui.track.releasePointerCapture(e.pointerId);
      } catch {}
    };
    P.ui.track.addEventListener("pointerup", end);
    P.ui.track.addEventListener("pointercancel", end);
    P.ui.button.addEventListener("click", (e) => {
      if (e.ctrlKey || e.altKey || e.metaKey) return solo(P);
      const now = src.balance.now()[P.part];
      if (now > 0) {
        P.back = now;
        set(0);
      } else set(P.back || 100);
    });
    let left = 0;
    P.ui.box.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        // (this bar's, not the volume's it sits in)
        e.stopPropagation();
        const now = P.held && Date.now() < P.held.until ? P.held.percent : src.balance.now()[P.part];
        const delta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
        const notch = e.shiftKey ? 1 : 5;
        left += Math.abs(delta) >= 50 ? notch * Math.sign(-delta) : (-delta / 50) * notch;
        const whole = Math.trunc(left);
        if (!whole) return;
        left -= whole;
        set(now + whole);
      },
      { passive: false },
    );
    P.show = show;
    P.set = set;
    P.dragging = () => drag !== undefined;
  }
  /** The arrow is lit while an instrument is at a level of its own (also with the instruments closed) */
  const showMore = () => {
    const now = src.balance.now();
    volMore.classList.toggle("on", now.drums !== 100 || now.bass !== 100 || now.other !== 100);
  };
  showInsts();
  let shownParts: boolean | undefined;
  let shownInsts = true;
  const updateParts = () => {
    const usable = src.balance.usable();
    if (usable !== shownParts) {
      shownParts = usable;
      vol.classList.toggle("noparts", !usable);
    }
    if (!usable) return;
    const insts = src.balance.instruments();
    if (insts !== shownInsts) {
      shownInsts = insts;
      vol.classList.toggle("noinsts", !insts);
    }
    const now = src.balance.now();
    for (const P of PARTS) {
      if (P.dragging() || (P.held && Date.now() < P.held.until)) continue;
      P.show(now[P.part]);
    }
    showMore();
  };
  let shownVol = "";
  const showVol = (percent: number, muted: boolean) => {
    const key = `${percent}|${muted}`;
    if (key === shownVol) return;
    shownVol = key;
    setText(volPct, muted ? "Muted" : `${percent}%`);
    volFill.style.height = `${percent}%`;
    vol.classList.toggle("muted", muted);
  };
  let shownPlaying = true;
  let playHeldUntil = 0;
  /** Keeps the play button and the volume as TIDAL has them (on every frame; nothing is touched unless it changed) */
  const updateControls = () => {
    if (Date.now() > playHeldUntil) {
      const playing = src.player.playing();
      if (playing !== shownPlaying) {
        shownPlaying = playing;
        playBtn.innerHTML = playing ? ICON_PAUSE : ICON_PLAY;
        playBtn.title = playing ? "Pause" : "Play";
      }
    }
    updateParts();
    if (volDrag !== undefined || (volHeld && Date.now() < volHeld.until)) return;
    const v = src.player.volume();
    showVol(Math.round(v.percent), v.muted);
  };

  // ------------------ A NEW SET ------------------
  let bannerAnim: Animation | undefined;
  const announce = (label: string, title: string) => {
    setText(bannerLabel, label);
    setText(bannerTitle, title);
    bannerAnim?.cancel();
    top.classList.add("announcing");
    bannerAnim = banner.animate(
      [
        { opacity: 0, transform: "translate(-12px, -50%)" },
        { opacity: 1, transform: "translate(0, -50%)", offset: 0.08 },
        { opacity: 1, transform: "translate(0, -50%)", offset: 0.88 },
        { opacity: 0, transform: "translate(0, -50%)" },
      ],
      { duration: 5000, easing: "ease" },
    );
    bannerAnim.finished.then(
      () => top.classList.remove("announcing"),
      () => {},
    );
  };

  // ------------------ UP NEXT ------------------
  let queueKey = "";
  // "Up next" is out of sight while the mouse is still (see `resting`), except for as long as something happens
  // that it is part of, and a few seconds after: a mix that is near (the next cover comes out of it) or on, the DJ
  // getting ready or picking music (a new set's tracks land in it), a change in the part of the row that shows
  const NEXT_AHEAD = 4;
  const NEXT_HOLD = 4000;
  const NEXT_CHANGED = 7000;
  let nextUntil = 0;
  let nextFront = "";
  let eventful = false;
  const showNext = (time: number, happening: boolean) => {
    if (happening) nextUntil = Math.max(nextUntil, time + NEXT_HOLD);
    const on = time < nextUntil;
    if (on === eventful) return;
    eventful = on;
    root.classList.toggle("eventful", on);
  };
  const renderQueue = (st: Stage | undefined) => {
    // (the one beside the cover as the next deck is on the stage already)
    const list = (st?.upcoming ?? []).filter((u) => u.track.id !== onStage);
    const key = list.map((u) => u.track.id + u.set).join(",") + (st?.follow ? "f" : "") + (st ? "" : "-");
    if (key === queueKey) return;
    queueKey = key;
    // (a change in what is in sight of the row: one added at an end that is cut off isn't one)
    const front = list
      .slice(0, Math.max(1, Math.ceil(cards.clientWidth / 244)))
      .map((u) => u.track.id + u.set)
      .join(",");
    if (front !== nextFront) {
      nextFront = front;
      nextUntil = Math.max(nextUntil, performance.now() + NEXT_CHANGED);
    }
    // (the ones that stay move to their new places from where they were; new ones come in one after another)
    const before = new Map<string, DOMRect>();
    const old = new Map<string, HTMLElement>();
    for (const c of [...cards.children] as HTMLElement[]) {
      if (!c.dataset.id || c.classList.contains("gone")) continue;
      before.set(c.dataset.id, c.getBoundingClientRect());
      old.set(c.dataset.id, c);
    }
    const kept: HTMLElement[] = [];
    let lastSet = st?.current?.set;
    for (const u of list) {
      let c = old.get(u.track.id);
      if (c) old.delete(u.track.id);
      else {
        c = el("div", "card");
        c.dataset.id = u.track.id;
        const ph = el("div", "ph");
        const text = el("div");
        text.append(el("strong", undefined, u.track.title), el("span", undefined, artistsOf(u)));
        c.append(ph, text);
        img(u.track.id, ph);
      }
      c.classList.remove("lifted");
      c.querySelector("em")?.remove();
      // (where a new set begins, its name)
      if (u.set !== lastSet && !st?.follow) {
        c.lastElementChild?.prepend(el("em", undefined, u.set));
        lastSet = u.set;
      }
      kept.push(c);
    }
    // (the ones that go are taken out of the row where they are, so that what comes in doesn't queue up behind them
    // and jump into place once they are gone)
    const leaving = [...old.values()].map((c) => ({ c, x: c.offsetLeft, y: c.offsetTop }));
    for (const { c, x, y } of leaving) {
      c.style.left = `${x}px`;
      c.style.top = `${y}px`;
      c.classList.add("gone");
      setTimeout(() => c.remove(), 500);
    }
    cards.querySelector(".none")?.remove();
    for (const c of kept) cards.appendChild(c);
    if (!list.length) cards.prepend(el("div", "none", st?.follow ? "Whatever plays next in TIDAL is mixed in" : st ? "Picking what's next…" : ""));
    let fresh = 0;
    for (const c of kept) {
      const was = before.get(c.dataset.id!);
      const is = c.getBoundingClientRect();
      c.style.transition = "none";
      c.style.transform = was ? `translateX(${was.left - is.left}px)` : "translateY(24px)";
      if (!was) c.style.opacity = "0";
      c.dataset.delay = was ? "0" : String(fresh++ * 90);
    }
    void cards.offsetWidth;
    for (const c of kept) {
      c.style.transition = "";
      c.style.transitionDelay = `${c.dataset.delay}ms`;
      c.style.transform = "";
      c.style.opacity = "";
    }
  };

  // ------------------ EACH FRAME ------------------
  const transitionNow = (s: Status, t: number): Live | undefined => {
    const tr = s.phase === "playing" || s.phase === "starting" ? s.transition : undefined;
    if (!tr || t > tr.end + 1) return undefined;
    return { ...tr, p: clamp((t - tr.start) / Math.max(0.1, tr.end - tr.start)) };
  };
  // PACE. A laptop's own graphics, which the rest of the computer and any game share, is asked for sixty pictures a
  // second whatever its screen could show, and a coarser waveform; and so is any that turns out not to keep up.
  let weak = false;
  let heavy = false;
  let paceAsked = false;
  const lookAtCard = () => {
    if (paceAsked) return;
    paceAsked = true;
    try {
      const gl = document.createElement("canvas").getContext("webgl");
      const info = gl?.getExtension("WEBGL_debug_renderer_info");
      const name = gl && info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : "";
      weak = !gl || isWeakCard(name);
      gl?.getExtension("WEBGL_lose_context")?.loseContext();
    } catch {}
  };
  let paceFrom = 0;
  let paceFrames = 0;
  /** How many frames came in the last three seconds: too few twice over, and the pace is taken down for good */
  let slowSpells = 0;
  const keepPace = (time: number) => {
    paceFrames++;
    if (!paceFrom || time - paceFrom > 4500) {
      // (just opened, or out of sight in between)
      paceFrom = time;
      paceFrames = 0;
    } else if (time - paceFrom >= 3000) {
      const rate = (paceFrames * 1000) / (time - paceFrom);
      slowSpells = rate < 45 ? slowSpells + 1 : 0;
      if (slowSpells >= 2) heavy = true;
      paceFrom = time;
      paceFrames = 0;
    }
  };
  let lastFrame = 0;
  const tick = (time: number) => {
    raf = 0;
    if (!open) return;
    raf = requestAnimationFrame(tick);
    // (every frame up to 90 a second, every other one above that)
    if ((weak || heavy) && time - lastFrame < 10.5) return;
    if (!heavy) keepPace(time);
    const dt = Math.min(0.1, lastFrame ? (time - lastFrame) / 1000 : 1);
    lastFrame = time;
    status = src.status();
    const st = status.phase === "off" ? undefined : src.stage();
    const t = st?.now ?? 0;
    // (the mixer's clock stands still while TIDAL is paused)
    if (Math.abs(t - lastNow) > 1e-4) {
      lastNow = t;
      lastNowAt = time;
    }
    paused = !!st && time - lastNowAt > 350;
    for (const d of [st?.current, st?.outgoing, st?.incoming, st?.planned?.deck, ...(st?.upcoming ?? [])]) if (d && !names.has(d.track.id)) names.set(d.track.id, d.track.title);
    // The mix that is scheduled, or, until it is (which is only seconds ahead), the one that is planned
    const armed = transitionNow(status, t);
    const ahead = !armed && status.phase === "playing" && st?.planned && st.planned.transition.start - t <= LEAD ? st.planned.transition : undefined;
    const sc = sceneOf(st, armed ?? (ahead ? { ...ahead, p: 0 } : undefined), t);
    lookUnder(time, sc.phase === "one" && !sc.tr);
    lineRows(time);
    frameDt = dt;
    layout(sc, dt);
    placeCovers(sc, t);
    renderMatch(sc);
    // Records flick past while the DJ looks for music, with one cover on the stage and no mix on or coming up
    // (Transitions only has nothing to say while it plays, but with no song in the mixer it says what is being waited
    // for, with the song's cover: the screen used to stay empty then)
    const idle = sc.phase === "" ? st?.idle : undefined;
    const waits = status.mode === "follow" && status.phase === "playing" && idle ? { text: idle.playing ? (status.busy ?? "Getting this song ready") : "Paused", hold: idle.id, pool: [], still: !idle.playing } : undefined;
    const busy = status.mode !== "follow" ? status.busy : undefined;
    const calm = sc.phase === "" || (sc.phase === "one" && !sc.tr);
    const pool = (st?.upcoming ?? []).map((u) => u.track.id);
    digging(waits ? waits : status.phase === "starting" ? { text: busy ?? "Getting ready", hold: status.busyTrack, pool } : busy && calm && (lookingForMusic(busy) || status.busyTrack) ? { text: busy, hold: status.busyTrack, pool } : undefined);
    renderTitles(sc, t, idle);
    draw(sc, st, t);
    updateControls();
    renderQueue(st);
    showNext(time, !!armed || status.phase === "starting" || dig.classList.contains("on") || (status.phase === "playing" && !!st?.planned && st.planned.transition.start - t <= LEAD + NEXT_AHEAD));
    followCaption(t);
    showThumbs(time);
    showFlip(armed, t);
    showStop(armed, t);

    // background: the cover of what is playing (the incoming one once it has taken over)
    const bgUrl = sc.lead ? covered.get(sc.lead.id) : idle ? covered.get(idle.id) : undefined;
    if (bgUrl && bgUrl !== shownBg) {
      shownBg = bgUrl;
      blurInto(bgUrl, () => shownBg === bgUrl);
    }
  };

  // ------------------ STATUS ------------------
  /** The caption's words and when each is heard (the mixer's clock at what is heard, as Stage.now) */
  let caption: { words: { el: HTMLElement; at: number }[]; shown: number } | undefined;
  const showWords = (words: HTMLElement[], shown: number) => {
    words.forEach((w, i) => w.classList.toggle("done", i < shown));
    // (two lines are shown: the words being said are kept in them)
    const at = words[Math.min(words.length - 1, shown - 1)];
    if (at) said.scrollTop = Math.max(0, at.offsetTop - said.offsetTop - said.clientHeight / 2);
  };
  const followCaption = (t: number) => {
    if (!caption) return;
    let shown = 0;
    while (shown < caption.words.length && caption.words[shown].at <= t) shown++;
    if (shown === caption.shown) return;
    caption.shown = shown;
    showWords(
      caption.words.map((w) => w.el),
      shown,
    );
  };
  let captionShown = "";
  let captionTimer: ReturnType<typeof setInterval> | undefined;
  let segmentShown: string | undefined;
  let setShown: string | undefined;
  let mashShown = -1;
  const render = (s: Status, first = false) => {
    status = s;
    const mode = s.phase === "off" ? "off" : s.mode === "follow" ? "follow" : "dj";
    root.dataset.mode = mode;
    setText(whoName, mode === "follow" ? "Transitions only" : mode === "off" ? "DJ" : `DJ ${src.persona()}`);
    setText(whoSet, mode === "dj" ? (s.segment ?? "") : mode === "follow" ? "Mixing whatever you play" : "");
    // a new set (the DJ's pick, a switch-up, a request): its name comes up
    if (s.note !== noteShown) {
      noteShown = s.note;
      // (one that was there before the full screen was opened is old news)
      noteAt = first ? 0 : performance.now();
    }
    // (not the set a mashup's other song goes back into: that one was on already)
    const segment = mode === "dj" ? s.segment : undefined;
    if (segment !== segmentShown) {
      if (segment && !/^Mashup:/.test(segment)) {
        if (!first && segment !== setShown) announce("New set", segment);
        setShown = segment;
      } else if (!segment) setShown = undefined;
      segmentShown = segment;
    }
    if (s.transition?.kind === "mashup" && s.transition.seq !== mashShown && s.transition.songs) {
      if (!first) announce("Mashup", `${s.transition.songs.a} × ${s.transition.songs.b}`);
      mashShown = s.transition.seq;
    }
    switchBtn.style.display = mode === "dj" ? "" : "none";
    mashBtn.style.display = mode === "dj" && !flipShown && !mashBusyShown ? "" : "none";
    skipBtn.style.display = mode === "dj" ? "" : "none";
    stopBtn.style.display = mode === "dj" ? "" : "none";
    djBtn.style.display = mode === "follow" ? "" : "none";
    // what the DJ says, word by word as it is heard, as TIDAL shows lyrics
    const text = s.caption ?? "";
    if (text !== captionShown) {
      captionShown = text;
      clearInterval(captionTimer);
      said.replaceChildren();
      said.scrollTop = 0;
      // (how tall the new words are is asked for once, by the layout: see SIZES)
      size.saidH = 0;
      caption = undefined;
      if (text) {
        const parts = text.split(/\s+/).filter(Boolean);
        const words = parts.map((w) => {
          const span = el("span", "w", w + " ");
          said.appendChild(span);
          return span;
        });
        if (s.captionSpan && s.captionSpan.end > s.captionSpan.start) {
          // Where each word falls in the line: the line's first sound to its last are known to the sample (see the
          // session's say), and the words share that time by how long each takes to say (and the pauses after them)
          const weights = parts.map(spokenLength);
          const total = weights.reduce((x, y) => x + y, 0) || 1;
          const { start, end } = s.captionSpan;
          let acc = 0;
          caption = {
            words: words.map((w, i) => {
              const at = start + (acc / total) * (end - start);
              acc += weights[i];
              return { el: w, at };
            }),
            shown: -1,
          };
        } else {
          // (a line whose timing isn't known: at about the pace the DJ speaks)
          const began = performance.now();
          const step = () => {
            const shown = Math.floor((performance.now() - began) / 320) + 1;
            showWords(words, shown);
            if (shown >= words.length) clearInterval(captionTimer);
          };
          step();
          captionTimer = setInterval(step, 100);
        }
      }
    }
    said.classList.toggle("on", !!text);
  };

  // ------------------ OPEN / CLOSE ------------------
  const onKey = (e: KeyboardEvent) => {
    if (!open || e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    // (Esc closes what Stop mashup asks first, then the panel, when one of them is open over this)
    if (stopMenu.classList.contains("on")) closeStopMenu();
    else if (src.panel.isOpen()) src.panel.close();
    else close();
  };

  // The buttons go out of sight once the mouse has been still for a while (not while it is on one of them, or the
  // DJ's panel is open), and are back the moment it moves
  const REST_AFTER = 3000;
  let restTimer: ReturnType<typeof setTimeout> | undefined;
  let lastMouse = "";
  const stir = () => {
    root.classList.remove("resting");
    clearTimeout(restTimer);
    if (!open) return;
    restTimer = setTimeout(() => {
      if (!open) return;
      if (src.panel.isOpen() || stopMenu.classList.contains("on") || top.querySelector(".btn:hover, .icon:hover") || ctl.matches(":hover") || vol.matches(":hover") || scrub || volDrag !== undefined) return stir();
      root.classList.add("resting");
    }, REST_AFTER);
  };
  const onMouse = (e: MouseEvent) => {
    if (!open) return;
    // (a mouse that hasn't moved still reports a move when what is under it changes)
    const at = `${e.screenX},${e.screenY}`;
    if (e.type === "mousemove" && at === lastMouse) return;
    lastMouse = at;
    stir();
  };
  window.addEventListener("mousemove", onMouse, true);
  window.addEventListener("mousedown", onMouse, true);

  // TrueTaste's thumbs on what is playing, as they are in the player bar
  let thumbsAt = 0;
  let thumbsShown: 1 | -1 | 0 | undefined | null = null;
  const showThumbs = (now: number, force = false) => {
    if (!force && now - thumbsAt < 400) return;
    thumbsAt = now;
    const v = status.phase === "off" ? undefined : src.feedback.state();
    if (v === thumbsShown) return;
    thumbsShown = v;
    upBtn.style.display = downBtn.style.display = v === undefined ? "none" : "";
    upBtn.classList.toggle("on", v === 1);
    downBtn.classList.toggle("on", v === -1);
    upBtn.title = v === 1 ? "TrueTaste: more like this (click to undo)" : "TrueTaste: more like this";
    downBtn.title = v === -1 ? "TrueTaste: less like this (click to undo)" : "TrueTaste: less like this (skips the song)";
  };
  for (const [b, v] of [
    [upBtn, 1],
    [downBtn, -1],
  ] as const)
    b.addEventListener("click", () => {
      src.feedback.give(v);
      showThumbs(performance.now(), true);
    });
  optionsBtn.addEventListener("click", () => src.panel.toggle(optionsBtn));

  let offStatus: (() => void) | undefined;
  const openStage = () => {
    if (open) return;
    open = true;
    // (TIDAL's page made light while it is under the full screen: see lighten.ts)
    lightenPage();
    lookAtCard();
    paceFrom = 0;
    root.classList.add("open");
    document.body.classList.add(`${R}-on`);
    lookedAt = 0;
    stir();
    showThumbs(performance.now(), true);
    queueKey = "";
    tagsKey = "";
    matchKey = "";
    nowTtl.key = "";
    nextTtl.key = "";
    phase = "";
    sNow = 0;
    lastFrame = 0;
    offStatus = src.onStatus((s) => render(s));
    render(src.status(), true);
    raf = requestAnimationFrame(tick);
    // (once it is laid out: the cover transitions are drawn on it from now on)
    requestAnimationFrame(() => requestAnimationFrame(() => open && src.fxSurface(fxImg)));
  };
  const close = () => {
    if (!open) return;
    open = false;
    root.classList.remove("open", "resting");
    document.body.classList.remove(`${R}-on`);
    clearTimeout(restTimer);
    closeStopMenu();
    if (src.panel.isOpen()) src.panel.close();
    cancelAnimationFrame(raf);
    raf = 0;
    offStatus?.();
    offStatus = undefined;
    clearInterval(captionTimer);
    digging(undefined);
    src.fxSurface(undefined);
    leaveUnder();
    restorePage();
  };

  closeBtn.addEventListener("click", close);
  switchBtn.addEventListener("click", () => src.switchUp());
  mashBtn.addEventListener("click", () => src.mashup());
  flipBtn.addEventListener("click", () => src.flipMashup());
  stopMashBtn.addEventListener("click", () => (stopMenu.classList.contains("on") ? closeStopMenu() : openStopMenu()));
  stayBtn.addEventListener("click", () => {
    closeStopMenu();
    src.stopMashup("a");
  });
  goBtn.addEventListener("click", () => {
    closeStopMenu();
    src.stopMashup("b");
  });
  // (a click anywhere else puts what it asked away)
  root.addEventListener("mousedown", (e) => {
    if (stopMenu.classList.contains("on") && !stopMenu.contains(e.target as Node) && !stopMashBtn.contains(e.target as Node)) closeStopMenu();
  });
  shareBtn.addEventListener("click", async () => {
    const code = src.shareMashup();
    if (!code) return;
    const ok = await copyText(code);
    shareBtn.textContent = ok ? "Code copied" : "Couldn't copy";
    setTimeout(() => (shareBtn.textContent = "Share"), 2200);
  });
  skipBtn.addEventListener("click", () => src.skip());
  stopBtn.addEventListener("click", () => src.stop());
  djBtn.addEventListener("click", () => src.start());
  idleStart.addEventListener("click", () => src.start());
  idleFollow.addEventListener("click", () => src.startFollow());
  window.addEventListener("keydown", onKey, true);

  const dispose = () => {
    close();
    window.removeEventListener("keydown", onKey, true);
    window.removeEventListener("mousemove", onMouse, true);
    window.removeEventListener("mousedown", onMouse, true);
    root.remove();
    underWrap.remove();
    style.remove();
    underStyle.remove();
  };
  unloads.add(dispose);
  return { open: openStage, close, isOpen: () => open };
};
