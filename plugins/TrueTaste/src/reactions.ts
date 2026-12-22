// What each thing you did says about a track, read with what was going on around it. A listen on its own is scored by
// how long you stayed (engagement). But a skip isn't always about the song: flicking through a playlist to find one
// song skips ten you like, and a favourite cut short is "not now", not "no". Both are told apart here, so they count
// for what they are: everything that learns from your listening (the taste profile, the genre taste model, the mood
// you're in) reads these, not the raw plays.
import { state } from "./db";
import type { ListenEvent } from "./types";

/**
 * What one listen says about a track, from -1 to 1, continuous in how long you stayed: bailing in the
 * first seconds is a hard no, leaving after half a minute a mild one, and past that it counts more the
 * more of the track you heard. Replays add up, so the songs you keep coming back to rise to the top,
 * and the ones you keep cutting short sink.
 */
export const engagement = (ms: number, ratio: number) => {
  if (ratio >= 0.85) return 1;
  const s = ms / 1000;
  if (s < 8) return -1;
  if (s < 30) return -1 + ((s - 8) / 22) * 0.7;
  return 0.1 + 0.9 * Math.min(1, Math.max(0, (ratio - 0.15) / 0.7));
};

const isSkip = (e: ListenEvent) => e.ms < 30000 && e.ratio < 0.5;
/** Skips this close together (from the end of one to the start of the next) are one flick through a list */
const FLICK_GAP_MS = 20000;

let weighed: { of: ListenEvent[]; n: number; last: number; w: Float32Array } | undefined;
/**
 * How much each tracked listen counts, 0-1, in the order of `events`. Less than 1 for:
 * - a skip in a run of three or more in quick succession (flicking through, looking for something: 0.4, and 0.25
 *   from the sixth on),
 * - a skip of a song you have played to the end at least twice (you like it, just not now: a third).
 */
export const listenWeights = (events: ListenEvent[] = state.events): Float32Array => {
  const last = events.length ? events[events.length - 1].t : 0;
  if (weighed && weighed.of === events && weighed.n === events.length && weighed.last === last) return weighed.w;
  const w = new Float32Array(events.length).fill(1);
  const order = events.map((_, i) => i).sort((a, b) => events[a].t - events[b].t);
  // Runs of skips
  let run: number[] = [];
  const close = () => {
    if (run.length >= 3) run.forEach((i, k) => (w[i] *= k >= 5 ? 0.25 : 0.4));
    run = [];
  };
  let prev: ListenEvent | undefined;
  for (const i of order) {
    const e = events[i];
    const together = prev && e.t - (prev.t + prev.ms) <= FLICK_GAP_MS;
    if (!isSkip(e) || !together) close();
    if (isSkip(e)) run.push(i);
    prev = e;
  }
  close();
  // Favourites cut short
  const heardOut = new Map<string, number>();
  for (const i of order) {
    const e = events[i];
    if (e.ratio >= 0.85) heardOut.set(e.id, (heardOut.get(e.id) ?? 0) + 1);
    else if (isSkip(e) && (heardOut.get(e.id) ?? 0) >= 2) w[i] *= 0.33;
  }
  weighed = { of: events, n: events.length, last, w };
  return w;
};

export type Reaction = {
  id: string;
  t: number;
  /** -1 (turned down) to 1 (loved) */
  v: number;
  /** How much it counts: a listen up to 1, a like 2, a song put in a playlist 2, a thumb 3 */
  w: number;
  kind: "listen" | "thumb" | "like" | "add";
};

/** Everything you did that says something about a track and has a time, oldest first */
export const reactions = (): Reaction[] => {
  const out: Reaction[] = [];
  const lw = listenWeights();
  state.events.forEach((e, i) => out.push({ id: e.id, t: e.t, v: engagement(e.ms, e.ratio), w: lw[i], kind: "listen" }));
  for (const [id, f] of Object.entries(state.feedback ?? {})) out.push({ id, t: f.at, v: f.v > 0 ? 1 : -1, w: 3, kind: "thumb" });
  // (a like TIDAL's list only gave a made-up time for says nothing about when)
  for (const [id, at] of Object.entries(state.likes ?? {})) if (at > 1e12 && (state.unlikes?.[id] ?? 0) < at) out.push({ id, t: at, v: 1, w: 2, kind: "like" });
  for (const [id, at] of Object.entries(state.playlistAdds ?? {})) out.push({ id, t: at, v: 1, w: 2, kind: "add" });
  return out.sort((a, b) => a.t - b.t);
};
