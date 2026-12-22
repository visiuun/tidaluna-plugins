// What you stay with and what you turn down, learned from everything you play: for each of TIDAL's genres, how
// your listens of songs filed under it went (heard out, cut short, thumbed), against how your listening goes
// overall. It is the plainest thing the ranker knows and the one that says most: tried on two months of real
// reactions to the picks, it told the picks that went well from the ones that didn't better than every other measure
// put together. Recent reactions count more than old ones, so it moves with you.
import { tracks } from "./db";
import { artistGenres, genreWeight, trackGenres } from "./genres";
import { reactions, type Reaction } from "./reactions";
import type { Track } from "./types";

const DAY = 864e5;
/** A reaction counts half after this long */
const HALF_LIFE = 120 * DAY;
/** A genre with few reactions is taken to go like your listening overall: it counts as this many reactions that did */
const SHRINK = 8;
const LAMBDA = Math.LN2 / HALF_LIFE;

/** The genres a track counts under here: its own, or (TIDAL has none for it) what its lead artist's songs usually are */
const genresFor = (t: Track | undefined): string[] => {
  if (!t) return [];
  const own = trackGenres(t);
  if (own.length) return own;
  const lead = t.artists[0]?.id;
  return lead ? artistGenres(lead).slice(0, 2).map(([g]) => g) : [];
};

type Sum = { s: number; n: number };
/** The model at one moment: sums that have been let fade up to `at` */
export type LikeModel = {
  at: number;
  all: Sum;
  genres: Map<string, Sum>;
  reactions: number;
  /** The share of what you stay with that is marked explicit (null until there's enough to say) */
  explicit: number | null;
};

/** Reactions added one by one in time order; `at(T)` is the model as it stood at T (nothing after T may have been added) */
export class LikeLearner {
  private t0 = 0;
  private all: Sum = { s: 0, n: 0 };
  private genres = new Map<string, Sum>();
  private count = 0;
  private explicit: Sum = { s: 0, n: 0 };
  private stayed = 0;
  add(r: Reaction) {
    const t = tracks[r.id];
    if (!t) return;
    this.t0 ||= r.t;
    // (kept in the scale of t0: what is older has simply grown less)
    const k = r.w * Math.exp(LAMBDA * (r.t - this.t0));
    if (r.v > 0.5) {
      this.explicit.n += k;
      if (t.explicit) this.explicit.s += k;
      this.stayed++;
    }
    const gs = genresFor(t);
    if (!gs.length) return;
    this.all.s += r.v * k;
    this.all.n += k;
    for (const g of gs) {
      const sum = this.genres.get(g) ?? { s: 0, n: 0 };
      sum.s += r.v * k;
      sum.n += k;
      this.genres.set(g, sum);
    }
    this.count++;
  }
  at(T: number): LikeModel {
    const fade = Math.exp(-LAMBDA * (T - this.t0));
    const scaled = (x: Sum): Sum => ({ s: x.s * fade, n: x.n * fade });
    return {
      at: T,
      all: scaled(this.all),
      genres: new Map([...this.genres].map(([g, x]) => [g, scaled(x)])),
      reactions: this.count,
      explicit: this.stayed >= 20 && this.explicit.n > 0 ? this.explicit.s / this.explicit.n : null,
    };
  }
}

/** What counts for the model: plays and thumbs (a like is in your library for good, whatever you'd say of it today) */
const counts = (r: Reaction) => r.kind === "listen" || r.kind === "thumb" || r.kind === "add";

let cached: { key: string; model: LikeModel } | undefined;
/** The model as of now, from everything there is */
export const likeModel = (now = Date.now()): LikeModel => {
  const all = reactions().filter(counts);
  const key = `${all.length}|${all[all.length - 1]?.t ?? 0}|${Object.keys(tracks).length}|${Math.floor(now / 3600e3)}`;
  if (cached?.key === key) return cached.model;
  const learner = new LikeLearner();
  for (const r of all) learner.add(r);
  cached = { key, model: learner.at(now) };
  return cached.model;
};

/**
 * The model as it stood at each of `times` (any order), for measuring picks made in the past the way they would have
 * been measured then: nothing that happened after a pick was made may count for it
 */
export const likeModelsAt = (times: number[]): Map<number, LikeModel> => {
  const all = reactions().filter(counts);
  const out = new Map<number, LikeModel>();
  const learner = new LikeLearner();
  let i = 0;
  for (const T of [...new Set(times)].sort((a, b) => a - b)) {
    while (i < all.length && all[i].t < T) learner.add(all[i++]);
    out.set(T, learner.at(T));
  }
  return out;
};

const base = (m: LikeModel) => (m.all.n > 0 ? m.all.s / m.all.n : 0);
/** How a genre goes with you, -1 to 1, pulled towards how your listening goes overall while little is known of it */
export const genreLike = (m: LikeModel, g: string) => {
  const x = m.genres.get(g);
  const b = base(m);
  return x ? (x.s + SHRINK * b) / (x.n + SHRINK) : b;
};

/**
 * How a track's genres go with you against your listening overall: 0 as usual, towards 1 the ones you stay with,
 * towards -1 the ones you turn down. The closer genres ("afro house") say more than the broad ones ("electronic")
 */
export const likeOf = (m: LikeModel, t: Track): number => {
  const gs = genresFor(t);
  if (!gs.length || m.all.n < 20) return 0;
  const b = base(m);
  let num = 0;
  let den = 0;
  for (const g of gs) {
    const w = genreWeight(g);
    num += w * (genreLike(m, g) - b);
    den += w;
  }
  return den ? Math.max(-1, Math.min(1, (num / den) * 3)) : 0;
};

export type GenreTaste = { genre: string; like: number; listens: number };
/** The genres you've reacted to enough to say, best first: how each goes against your listening overall (-1 to 1) */
export const genreTastes = (m: LikeModel = likeModel(), min = 12): GenreTaste[] => {
  const b = base(m);
  return [...m.genres.entries()]
    .filter(([, x]) => x.n >= min)
    .map(([genre, x]) => ({ genre, like: genreLike(m, genre) - b, listens: Math.round(x.n) }))
    .sort((a, b2) => b2.like - a.like);
};
