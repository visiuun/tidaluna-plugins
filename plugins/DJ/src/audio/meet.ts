import type { MashFit } from "./mixer";

// WHERE TWO SONGS MEET, AND WHO SINGS THERE. A mashup is one song's singer over the other song's band, so the stretch the
// two share has to have a singer in it. The matcher (mashMatch in mixer.page.js) finds a stretch by the notes and the
// beat; whether anyone sings there is only known once the voice has been taken out of it, a piece at a time. So it goes
// back and forth: the matcher names a place, it is listened to, and where nobody sings the matcher is asked again,
// knowing that, until there is a place with a singer in it.
// (It used to take the matcher's first place as it was. "Gypsy Woman", asked for by name over "The Bomb", was put on its
// instrumental break, where neither song sings, and turned down for that: a song made of a singer over a beat.)

// A stretch counts as sung when the voice is 0.15 of the sound or more in four of every ten seconds.
// (That is low for a lead vocal, which is usually over half: but of a processed voice, chopped or
// through a vocoder, the separator only gets part, and such a song is still one with a singer.
// What comes out faint is brought up where it is used: see the voice's level in the mixer.)
export const SUNG = 0.15;
export const sung = (voice: number[]) => voice.filter((v) => v >= SUNG).length / Math.max(1, voice.length) >= 0.4;
// A singer to build a mashup on is more than that: a lead voice, 0.3 of the sound or more in nearly
// half of the seconds heard. Vocal chops and samples come out at 0.2 or so, and a mashup made of
// those is two instrumentals with what the separator left behind brought up to the level of a
// singer (it sounded like it).
export const LEAD = 0.3;
export const leadShare = (voice: number[]) => voice.filter((v) => v >= LEAD).length / Math.max(1, voice.length);
export const hasLead = (voice: number[]) => voice.length >= 4 && leadShare(voice) >= 0.45;

/** Which way round a mashup is, by who was heard singing in its build (see the comment where a mashup is put together). `named`: whatever voice there is will do */
export const wayRound = (fit: Pick<MashFit, "halves">, heardA: number[], heardB: number[], named: boolean) => {
  const singsA = sung(heardA);
  const singsB = sung(heardB);
  const leadA = hasLead(heardA);
  const leadB = hasLead(heardB);
  // (...and is more of a voice: what the separator takes for one in a song without a singer, the lead of a
  // synth, comes out a smaller share of the sound than a singer does)
  const mean = (voice: number[]) => voice.reduce((x, y) => x + y, 0) / Math.max(1, voice.length);
  const theirs = fit.halves[0] + 0.1 * leadShare(heardB) + 0.3 * mean(heardB);
  const ours = fit.halves[1] + 0.1 * leadShare(heardA) + 0.3 * mean(heardA);
  let way: "voice" | "carry" | "layer" = "layer";
  let bed: "a" | "b" = "b";
  if (leadA) {
    way = singsB ? "voice" : "carry";
    bed = leadB && theirs > ours + 0.05 ? "a" : "b";
  } else if (leadB) {
    way = "voice";
    bed = "a";
  } else if (named) {
    // (a singer who comes in only for the last part of the build is still that: a fifth of it is a line or two)
    const some = Math.max(leadShare(heardA), leadShare(heardB)) >= 0.2;
    if (singsA || singsB) {
      way = singsB ? "voice" : "carry";
      bed = singsA ? "b" : "a";
    } else if (some) {
      const mine = leadShare(heardA) >= leadShare(heardB);
      way = mine ? "carry" : "voice";
      bed = mine ? "b" : "a";
    } else bed = "a";
  }
  return { way, bed, theirs, ours };
};

/** A song's voice as far as it has been heard: piece i is `span` seconds from `base` + i spans on, and holds how much of each second is voice */
export type Heard = { base: number; span: number; pieces: Map<number, number[]> };
/** The seconds between two moments of the song that have been heard */
export const heardIn = (h: Heard, t0: number, t1: number, of = h.pieces) => {
  const out: number[] = [];
  for (const [i, voice] of [...of].sort((x, y) => x[0] - y[0]))
    voice.forEach((v, k) => {
      const t = h.base + i * h.span + k;
      if (t >= t0 - 0.5 && t < t1 - 0.5) out.push(v);
    });
  return out;
};
/** Everything heard of it, as the matcher takes it: [second, share] */
export const everyHeard = (h: Heard) => [...h.pieces].flatMap(([i, voice]) => voice.map((v, k) => [h.base + i * h.span + k, v] as [number, number]));
/** Whether enough of a stretch has been heard to go by: half of it */
export const known = (h: Heard, t0: number, t1: number) => heardIn(h, t0, t1).length >= 0.5 * (t1 - t0);
// (ten seconds with a singer in most of them is a singer: listening on only has the song play on past the place)
const clearly = (voice: number[]) => voice.length >= 10 && leadShare(voice) >= 0.6;
/** The pieces to listen to for knowing a stretch: every other one first, which is usually enough */
const toHear = (h: Heard, t0: number, t1: number) => {
  const i0 = Math.max(0, Math.floor((t0 - h.base) / h.span + 0.2));
  const i1 = Math.max(i0 + 1, Math.ceil((t1 - h.base) / h.span - 0.2));
  const all = Array.from({ length: i1 - i0 }, (_, k) => i0 + k);
  return [...all.filter((_, k) => k % 2 === 0), ...all.filter((_, k) => k % 2)].filter((i) => !h.pieces.has(i));
};

/**
 * Finds a place for the two to meet where one of them sings (see above). `match` asks the matcher, with what has been
 * heard so far; `hearA` and `hearB` listen to a piece of either song (and put it in `a.pieces` / `b.pieces`; false: it
 * can't be had). `inTime`: whether a place can still be made once it has been listened to. Gives the last place looked
 * at where no better one is found in `rounds` goes, or while `goOn` says so.
 */
export const meet = async (o: { match: () => Promise<MashFit>; a: Heard; b: Heard; hearA: (i: number) => Promise<boolean>; hearB: (i: number) => Promise<boolean>; inTime?: (fit: MashFit) => boolean; rounds: number; goOn: () => boolean }): Promise<{ fit: MashFit; sings: boolean; rounds: number }> => {
  let fit = await o.match();
  for (let n = 1; ; n++) {
    if (!fit.ok) return { fit, sings: false, rounds: n };
    let fresh = 0;
    let sings = false;
    // (this song first: it is the singer you were listening to, and most of it is there already)
    for (const [h, hear, t0, t1] of [
      [o.a, o.hearA, fit.aPos, fit.landA],
      [o.b, o.hearB, fit.landB - (fit.landA - fit.aPos) * fit.speed, fit.landB],
    ] as const) {
      for (const i of toHear(h, t0, t1)) {
        if (known(h, t0, t1) || clearly(heardIn(h, t0, t1))) break;
        if (!o.goOn()) return { fit, sings: false, rounds: n };
        if (await hear(i)) fresh++;
      }
      if (hasLead(heardIn(h, t0, t1))) {
        sings = true;
        break;
      }
    }
    const late = sings && o.inTime && !o.inTime(fit);
    if (sings && !late) return { fit, sings, rounds: n };
    // (nothing new was learned: the matcher would only say the same again)
    if ((!fresh && !late) || n >= o.rounds || !o.goOn()) return { fit, sings, rounds: n };
    fit = await o.match();
  }
};
