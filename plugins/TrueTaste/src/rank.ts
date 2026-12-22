// Ranking: taste clusters, a learned scoring model, calibrated + diverse selection, and flow ordering.
import { markDirty, state, tracks } from "./db";
import { moodFit, moodOf, moodProfile, type Mood, type MoodProfile, type MoodTarget } from "./mood";
import { engagement, listenWeights, reactions } from "./reactions";
import { dot, normalize } from "./tagspace";
import { likeModel, likeModelsAt, likeOf, type LikeModel } from "./taste";
import { feelVector } from "./vectors";
import { titleKey, type Profile } from "./profile";
import type { Recommendation, Track } from "./types";

// ------------------ FEATURES ------------------
export const FEATURES = [
  "bias",
  "sem", // kNN similarity to what you love (taste space of TIDAL's genres)
  "cluster", // closeness to the centre of one of your taste clusters
  "neg", // closer to what you skip than to what you love
  "graph", // collaborative support: how strongly TIDAL links it to your seeds
  "sources", // how many independent sources agree
  "artistAff", // you already like this artist
  "newArtist", // an artist you've never heard
  "skipRate", // you tend to skip this artist
  "popFit", // popularity matches your usual range
  "bpmFit",
  "fresh", // recent release
  "tidalPick", // TIDAL's own discovery/new release mixes picked it too
  "noVec", // no description available (lets the model learn how much to trust those)
  "feel", // mood, tempo and mode close to what you love (beyond genre)
  // Since 2.0 (a pick made before has them measured afterwards, as they stood when it was made: see measureOldPicks)
  "like", // how its genres go with you in everything you play: -1 the ones you turn down, 1 the ones you stay with (taste.ts)
  "depth", // how far from the charts it is (1 - popularity)
  "newness", // how recently it came out, falling off over years
  "explFit", // explicit or not, the way what you stay with is
  "mood", // its mood close to the mood of what you've been playing these days (mood.ts)
  // ...and where it was found (TIDAL's similar tracks are the rest): which of these work for you is learned
  "radio",
  "simArtist",
  "daily",
  "follow", // found from a pick you loved
] as const;
/** The features measured in the taste space: on picks made before it was built on TIDAL's genres, they're unknown */
const SEMANTIC = [1, 2, 3, 13, 14];
/** Where the taste space comes from. Version 2: TIDAL's genres (before: Last.fm tags) */
export const SPACE = 2;
/** How many features there were before 2.0, and how many of the newer ones can be measured afterwards from a track's details */
const BEFORE_2 = 15;
const MEASURABLE = 20;

// The starting point; training moves away from it as your reactions to the picks come in. (2.0: closeness in the taste
// space and "feel" count for less than they were given at first, and what TIDAL's own discovery picked for more:
// tried on two months of real reactions, that is how it was.)
export const PRIOR = [-4.2, 1.6, 0.9, -2.5, 2.2, 0.8, 0.6, 0.4, -1.8, 0.7, 0.25, 0.35, 0.6, -0.3, 0.8, 1.2, 0.3, 0.3, 0.3, 0.4, -0.2, 0, 0, 0.4];

/** Whether a pick's record has a feature measured (an older record is shorter; see also SEMANTIC) */
const has = (rec: { x: number[]; old?: 1 | boolean }, i: number) => i < rec.x.length && !(rec.old && SEMANTIC.includes(i));
/** A record the ranker can learn from: from this version, or from before 2.0 (as long as that, or with the newer features measured since) */
const usable = (x: number[]) => x.length === PRIOR.length || x.length === BEFORE_2 || x.length === MEASURABLE;

const sigmoid = (z: number) => 1 / (1 + Math.exp(-z));
export const weights = () => (state.weights?.length === PRIOR.length ? state.weights : (state.weights = [...PRIOR]));

const logit = (x: number[], explore: number) => {
  const w = weights();
  let z = 0;
  for (let i = 0; i < w.length; i++) z += w[i] * x[i];
  // Exploration slider: trade familiar artists for new ones
  const e = explore - 0.4;
  return z + 1.6 * e * x[7] - 1.2 * e * x[6];
};
/** What the mood the playlist is steered to adds for a track (in the ranker's own scale): up to about ±1 */
const steerTerm = (mood: Mood | null | undefined, steer: MoodTarget | null | undefined) => (steer && mood ? 2.2 * steer.pull * (moodFit(mood, steer) - 0.5) : 0);

/**
 * Picks recorded by older versions: their features had a Last.fm column (dropped), and their taste-space features
 * were measured on Last.fm's tags, so they're marked as unknown (`old`) for training. Returns whether anything changed
 */
export const migrateRecommendations = () => {
  let changed = false;
  for (const rec of Object.values(state.recommended)) {
    if (rec.x.length === BEFORE_2 + 1) {
      rec.x.splice(13, 1);
      changed = true;
    }
    if (rec.space === undefined && !rec.old) {
      rec.old = 1;
      changed = true;
    }
  }
  return changed;
};

// ------------------ TRAINING ------------------
// Logistic regression on how each pick went with you, pulled towards the prior so a handful of reactions can't
// wreck it. Between generations every reaction moves it one small step at once (learnFromOutcome); each generation
// (and each start) fits it again on every pick you've reacted to (refit), so nothing depends on the order things
// happened in, a pick played ten times doesn't count ten times, and a later 👍 or skip corrects what came before.
const LR = 0.08;
const L2 = 0.02;
const seen = new Map<string, number>();
export const learnFromOutcome = (id: string, y: number, weight = 1) => {
  const rec = state.recommended[id];
  if (!rec || !usable(rec.x)) return;
  const n = seen.get(id) ?? 0;
  if (n >= 3) return;
  seen.set(id, n + 1);
  const w = weights();
  const p = sigmoid(rec.x.reduce((s, xi, i) => s + w[i] * xi, 0));
  for (let i = 0; i < w.length; i++) {
    if (!has(rec, i)) continue;
    w[i] -= LR * weight * ((p - y) * rec.x[i] + L2 * (w[i] - PRIOR[i]));
  }
  rec.learned = 1;
  markDirty("state");
};

export type Row = { id: string; at: number; x: number[]; y: number; c: number; old: boolean };
/** Every pick you've reacted to, with how it went (0-1) and how sure that is */
export const trainingRows = (now = Date.now()): Row[] => {
  // A pick can be played as another release of the same recording (its best version, or RealMAX's)
  const byIsrc = new Map<string, string>();
  for (const id in state.recommended) {
    const isrc = tracks[id]?.isrc;
    if (isrc) byIsrc.set(isrc, id);
  }
  const pickOf = (id: string) => (state.recommended[id] ? id : byIsrc.get(tracks[id]?.isrc ?? ""));
  const evidence = new Map<string, { y: number; c: number }[]>();
  const note = (id: string, y: number, c: number) => {
    const pick = pickOf(id);
    if (!pick) return;
    const list = evidence.get(pick) ?? [];
    list.push({ y, c });
    evidence.set(pick, list);
  };
  const listens = new Map<string, number>();
  // (a skip while flicking through a list says less: see reactions.ts)
  const sure = listenWeights();
  state.events.forEach((e, i) => {
    const pick = pickOf(e.id);
    if (!pick || e.t < state.recommended[pick].at) return;
    // (the first three plays say how it went; after that it's simply a favourite, already counted)
    const n = listens.get(pick) ?? 0;
    if (n >= 3) return;
    listens.set(pick, n + 1);
    const v = engagement(e.ms, e.ratio);
    note(e.id, (v + 1) / 2, (v <= -0.9 ? 1.5 : 1) * sure[i]);
  });
  for (const [id, f] of Object.entries(state.feedback ?? {})) {
    const pick = pickOf(id);
    if (pick && f.at >= state.recommended[pick].at) note(id, f.v > 0 ? 1 : 0, 3);
  }
  for (const [id, at] of Object.entries(state.likes)) {
    const pick = pickOf(id);
    if (pick && at > state.recommended[pick].at && (state.unlikes[id] ?? 0) < at) note(id, 1, 2.5);
  }
  // A pick you put in one of your playlists: kept
  for (const [id, at] of Object.entries(state.playlistAdds ?? {})) {
    const pick = pickOf(id);
    if (pick && at > state.recommended[pick].at) note(id, 1, 2.5);
  }
  const rows: Row[] = [];
  for (const [pick, list] of evidence) {
    const rec = state.recommended[pick];
    if (!usable(rec.x)) continue;
    const c = list.reduce((s, e) => s + e.c, 0);
    if (c <= 0) continue;
    const y = list.reduce((s, e) => s + e.y * e.c, 0) / c;
    // Recent reactions say more about your taste now than old ones
    const age = Math.max(0, now - rec.at) / 864e5;
    rows.push({ id: pick, at: rec.at, x: rec.x, y, c: Math.min(5, c) * Math.pow(0.5, age / 120), old: !!rec.old });
  }
  return rows;
};

/** How well a set of weights puts the picks that went well above the ones that didn't (0.5: no better than chance) */
export const auc = (rows: Row[], w: number[], fill: number[]) => {
  const score = (r: Row) => w.reduce((s, wi, i) => s + wi * (has(r, i) ? r.x[i] : fill[i]), 0);
  const good = rows.filter((r) => r.y > 0.5).map(score);
  const bad = rows.filter((r) => r.y <= 0.5).map(score);
  if (!good.length || !bad.length) return NaN;
  let wins = 0;
  for (const g of good) for (const b of bad) wins += g > b ? 1 : g === b ? 0.5 : 0;
  return wins / (good.length * bad.length);
};

/**
 * Fits the ranker again on every pick you've reacted to, from the prior (full-batch gradient descent, L2 towards the
 * prior). The taste-space features of picks made before it was built on TIDAL's genres are unknown: those picks
 * teach the other features, and the taste-space weights learn only from newer picks. Returns a line for the log
 */
/** What an unknown feature counts as: the average of where it is known (0 for one never measured) */
export const fillFor = (rows: Row[]) =>
  PRIOR.map((_, i) => {
    const known = rows.filter((r) => has(r, i));
    return known.length ? known.reduce((s, r) => s + r.x[i], 0) / known.length : 0;
  });

/** The fit itself: the weights that go best with `rows`, pulled towards the starting ones */
export const fitWeights = (rows: Row[], fill = fillFor(rows)) => {
  const dims = PRIOR.length;
  const C = rows.reduce((s, r) => s + r.c, 0);
  const LAMBDA = 12; // the prior is worth about this many reactions per weight
  const w = [...PRIOR];
  for (let iter = 0; iter < 400; iter++) {
    const grad = new Array<number>(dims).fill(0);
    for (const r of rows) {
      let z = 0;
      for (let i = 0; i < dims; i++) z += w[i] * (has(r, i) ? r.x[i] : fill[i]);
      const err = (sigmoid(z) - r.y) * r.c;
      // (an unknown feature is the same number in every row that lacks it: such a row says nothing about what that
      // feature does, but it is counted with it, or the fit would be pulling at two different things)
      for (let i = 0; i < dims; i++) grad[i] += err * (has(r, i) ? r.x[i] : fill[i]);
    }
    for (let i = 0; i < dims; i++) w[i] -= (0.5 * (grad[i] + LAMBDA * (w[i] - PRIOR[i]))) / (C + LAMBDA);
  }
  return w;
};

export const refit = () => {
  const rows = trainingRows();
  state.trainedExamples = rows.length;
  if (rows.length < 10) {
    state.weights = [...PRIOR];
    markDirty("state");
    return `Ranker: ${rows.length} picks reacted to so far, using the starting weights`;
  }
  const fill = fillFor(rows);
  const w = fitWeights(rows, fill);
  const before = auc(rows, PRIOR, fill);
  const after = auc(rows, w, fill);
  state.weights = w.map((x) => Math.round(x * 1e4) / 1e4);
  markDirty("state");
  const full = rows.filter((r) => r.x.length >= MEASURABLE).length;
  return `Ranker refit on ${rows.length} picks you reacted to (${full} with everything measured): ranks them ${(after * 100).toFixed(0)}% right (the starting weights: ${(before * 100).toFixed(0)}%)`;
};

/** How the picks of the last `days` went: how many were made, how many you played or reacted to, how many of those went well */
export const pickStats = (days: number, now = Date.now()) => {
  const since = now - days * 864e5;
  const made = new Set<string>();
  for (const [id, rec] of Object.entries(state.recommended)) if (rec.at >= since) made.add(tracks[id]?.isrc ?? id);
  const rows = trainingRows(now).filter((r) => r.at >= since);
  return { made: made.size, played: rows.length, well: rows.filter((r) => r.y > 0.5).length };
};

/**
 * What decides your picks most, strongest first: each measure's weight times how much that measure differs from one
 * pick to the next (a big weight on something that is the same for every track decides nothing). Above 0 it speaks
 * for a track, below against. Empty until there are reactions to go by
 */
export const whatCounts = (): { feature: (typeof FEATURES)[number]; effect: number }[] => {
  const rows = trainingRows();
  if (rows.length < 10) return [];
  const w = weights();
  return FEATURES.map((feature, i) => {
    const xs = rows.filter((r) => has(r, i)).map((r) => r.x[i]);
    if (i === 0 || xs.length < 10) return { feature, effect: 0 };
    const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
    return { feature, effect: w[i] * Math.sqrt(xs.reduce((s, x) => s + (x - mean) ** 2, 0) / xs.length) };
  })
    .filter((f) => Math.abs(f.effect) >= 0.04)
    .sort((a, b) => Math.abs(b.effect) - Math.abs(a.effect));
};

// ------------------ CLUSTERING ------------------
export type Cluster = { centroid: Float32Array; weight: number; members: { id: string; w: number }[]; label: string };

/** Spherical weighted k-means++: groups your loved tracks into distinct tastes */
export const clusterSeeds = (points: { id: string; w: number; v: Float32Array }[]): Cluster[] => {
  if (points.length === 0) return [];
  const k = points.length < 12 ? 1 : Math.max(2, Math.min(6, Math.round(Math.sqrt(points.length / 6))));
  const dims = points[0].v.length;

  // k-means++ init, weighted. Several restarts, keeping the tightest result, so the clusters (and their
  // names) don't reshuffle from one day to the next just because of a different random start
  const pick = (scores: number[]) => {
    const total = scores.reduce((a, b) => a + b, 0);
    let r = Math.random() * total;
    for (let i = 0; i < scores.length; i++) if ((r -= scores[i]) <= 0) return i;
    return scores.length - 1;
  };
  const once = () => {
    const centroids: Float32Array[] = [Float32Array.from(points[pick(points.map((p) => p.w))].v)];
    while (centroids.length < k) {
      centroids.push(Float32Array.from(points[pick(points.map((p) => p.w * Math.max(0, 1 - Math.max(...centroids.map((c) => dot(c, p.v)))) ** 2))].v));
    }
    let assign = new Array<number>(points.length).fill(-1);
    let cost = 0;
    for (let iter = 0; iter < 30; iter++) {
      cost = 0;
      const next = points.map((p) => {
        let best = 0;
        let bestSim = -Infinity;
        centroids.forEach((c, i) => {
          const s = dot(c, p.v);
          if (s > bestSim) (bestSim = s), (best = i);
        });
        cost += p.w * (1 - bestSim);
        return best;
      });
      const changed = next.some((a, i) => a !== assign[i]);
      assign = next;
      if (!changed) break;
      centroids.forEach((_, ci) => {
        const sum = new Float32Array(dims);
        points.forEach((p, pi) => {
          if (assign[pi] !== ci) return;
          for (let d = 0; d < dims; d++) sum[d] += p.v[d] * p.w;
        });
        if (sum.some((x) => x !== 0)) centroids[ci] = normalize(sum);
      });
    }
    return { centroids, assign, cost };
  };
  let bestRun = once();
  for (let r = 1; r < 8; r++) {
    const run = once();
    if (run.cost < bestRun.cost) bestRun = run;
  }
  const { centroids, assign } = bestRun;

  let clusters: Cluster[] = centroids.map((centroid, ci) => {
    const members = points.filter((_, pi) => assign[pi] === ci).map((p) => ({ id: p.id, w: p.w }));
    return { centroid, weight: members.reduce((s, m) => s + m.w, 0), members, label: "" };
  });
  // Fold tiny clusters into their nearest neighbour
  const total = clusters.reduce((s, c) => s + c.weight, 0);
  const tiny = clusters.filter((c) => c.weight / total < 0.04 || c.members.length < 3);
  clusters = clusters.filter((c) => !tiny.includes(c));
  if (clusters.length === 0) return [{ centroid: normalize(centroids[0]), weight: total, members: points.map((p) => ({ id: p.id, w: p.w })), label: "" }];
  for (const t of tiny) {
    const near = clusters.reduce((a, b) => (dot(a.centroid, t.centroid) >= dot(b.centroid, t.centroid) ? a : b));
    near.members.push(...t.members);
    near.weight += t.weight;
  }
  return clusters.sort((a, b) => b.weight - a.weight);
};

// ------------------ SCORING ------------------
export type Candidate = {
  t: Track;
  vec: Float32Array | null;
  graph: number;
  sources: Set<string>;
  x?: number[];
  score?: number;
  cluster?: number;
  mood?: Mood | null;
};

const percentileScaler = (values: number[]) => {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (sorted.length < 3) return (v: number) => v;
  const lo = sorted[Math.floor(sorted.length * 0.05)];
  const hi = sorted[Math.floor(sorted.length * 0.95)];
  return (v: number) => (hi - lo < 1e-6 ? 0.5 : Math.max(0, Math.min(1, (v - lo) / (hi - lo))));
};

const gauss = (v: number | undefined, d: { mean: number; std: number } | null, minStd: number) => {
  if (v === undefined || !d) return 0.5;
  const s = Math.max(d.std * 1.5, minStd);
  return Math.exp(-((v - d.mean) ** 2) / (2 * s * s));
};

type Seed = { id: string; w: number; v: Float32Array };
type Raw = { sem: number; cl: number; neg: number; cluster: number; feel: number };
/** What a track is compared against in the taste space, and how each measure is scaled (from one set of candidates) */
export type TasteContext = {
  seedVecs: Seed[];
  negVecs: { w: number; v: Float32Array }[];
  clusters: Cluster[];
  seedFeels: { id: string; w: number; f: Float32Array }[];
  scale: { sem: (v: number) => number; cl: (v: number) => number; feel: (v: number) => number };
};

/** How close a track is to what you love and to what you skip. `skip`: loved tracks to leave out of the comparison */
const measure = (id: string, vec: Float32Array | null, ctx: Omit<TasteContext, "scale">, skip?: (seedId: string) => boolean): Raw => {
  if (!vec) return { sem: NaN, cl: NaN, neg: NaN, cluster: -1, feel: NaN };
  // kNN: mean of the 5 closest loved tracks, weighted by how much you love them
  const sims = ctx.seedVecs.filter((s) => !skip?.(s.id)).map((s) => ({ s: dot(s.v, vec), w: s.w }));
  sims.sort((a, b) => b.s - a.s);
  const top = sims.slice(0, 5);
  const sem = top.length ? top.reduce((s, x) => s + x.s * Math.sqrt(x.w), 0) / Math.max(1e-9, top.reduce((s, x) => s + Math.sqrt(x.w), 0)) : NaN;
  let cl = -Infinity;
  let cluster = -1;
  ctx.clusters.forEach((k, i) => {
    const s = dot(k.centroid, vec);
    if (s > cl) (cl = s), (cluster = i);
  });
  const negs = ctx.negVecs.map((n) => dot(n.v, vec) * Math.sqrt(n.w)).sort((a, b) => b - a);
  // (negative weights are ≤ 1, so a weak skip signal can't outweigh a strong match)
  const neg = negs.length ? negs.slice(0, 3).reduce((a, b) => a + b, 0) / Math.min(3, negs.length) : NaN;
  let feel = NaN;
  const f = feelVector(id, vec);
  const feels = ctx.seedFeels.filter((s) => !skip?.(s.id));
  if (f && feels.length) {
    const fs = feels.map((s) => ({ s: dot(s.f, f), w: s.w })).sort((a, b) => b.s - a.s).slice(0, 8);
    feel = fs.reduce((t, x) => t + x.s * Math.sqrt(x.w), 0) / Math.max(1e-9, fs.reduce((t, x) => t + Math.sqrt(x.w), 0));
  }
  return { sem, cl: Number.isFinite(cl) ? cl : NaN, neg, cluster, feel };
};

/** The taste-space features, in their places in the feature vector (see SEMANTIC) */
const semanticFeatures = (r: Raw, hasVec: boolean, scale: TasteContext["scale"]) => ({
  1: Number.isNaN(r.sem) ? 0 : scale.sem(r.sem),
  2: Number.isNaN(r.cl) ? 0 : scale.cl(r.cl),
  // Only counts when a track resembles your skips more than your favourites
  3: Number.isNaN(r.neg) || Number.isNaN(r.sem) ? 0 : Math.max(0, Math.min(1, (r.neg - r.sem + 0.05) / 0.25)),
  13: hasVec ? 0 : 1,
  14: Number.isNaN(r.feel) ? 0 : scale.feel(r.feel),
});
const round = (v: number) => Math.round(v * 1000) / 1000;

let moodsNow: { key: string; moods: MoodProfile } | undefined;
/** The mood of what you play, as of now (worked out again when something new has been played, or the hour turns) */
export const currentMoods = (now = Date.now()) => {
  const key = `${state.events.length}|${state.events[state.events.length - 1]?.t ?? 0}|${Object.keys(state.feedback ?? {}).length}|${Object.keys(tracks).length}|${Math.floor(now / 3600e3)}`;
  if (moodsNow?.key !== key) moodsNow = { key, moods: moodProfile(reactions(), now) };
  return moodsNow.moods;
};

/** The newer features that a track's details are enough for (15-19), as things stood for a listener at one moment */
const measured = (t: Track, at: number, like: LikeModel, moods: MoodProfile) => {
  const rel = Date.parse(t.album?.releaseDate ?? "");
  const years = Number.isFinite(rel) ? Math.max(0, at - rel) / (365.25 * 864e5) : NaN;
  const mood = moodOf(t);
  const yours = moods.lately ?? moods.usual;
  return {
    mood,
    x: [
      likeOf(like, t),
      t.popularity === undefined ? 0.5 : 1 - t.popularity,
      Number.isNaN(years) ? 0.3 : 1 / (1 + years / 2),
      like.explicit === null ? 0.5 : t.explicit ? like.explicit : 1 - like.explicit,
      yours ? moodFit(mood, { at: yours, se: Math.max(0.12, yours.se), sb: Math.max(0.12, yours.sb) }) : 0.5,
    ],
  };
};

/**
 * Picks made before 2.0 get the newer features that can still be measured (how their genres went with you, how far
 * from the charts, how new, explicit or not, their mood against yours), each as it stood when the pick was made:
 * nothing you did afterwards counts, least of all how the pick itself went. Where a pick was found isn't known any
 * more: those stay unknown. Returns how many were measured (a pick whose details aren't there yet waits for them)
 */
export const measureOldPicks = () => {
  const todo = Object.entries(state.recommended).filter(([id, rec]) => rec.x.length === BEFORE_2 && tracks[id]);
  if (!todo.length) return 0;
  const likes = likeModelsAt(todo.map(([, rec]) => rec.at));
  const all = reactions();
  const moods = new Map<number, MoodProfile>();
  for (const [id, rec] of todo) {
    let m = moods.get(rec.at);
    if (!m) moods.set(rec.at, (m = moodProfile(all, rec.at)));
    rec.x.push(...measured(tracks[id], rec.at, likes.get(rec.at)!, m).x.map(round));
  }
  markDirty("state");
  return todo.length;
};
/** Picks from before 2.0 whose details are needed to measure them (see measureOldPicks) */
export const oldPicksToRead = () => Object.entries(state.recommended).filter(([id, rec]) => rec.x.length === BEFORE_2 && !tracks[id]).map(([id]) => id);

export const scoreCandidates = (
  cands: Candidate[],
  profile: Profile,
  seedVecs: Seed[],
  negVecs: { w: number; v: Float32Array }[],
  clusters: Cluster[],
  explore: number,
  /** The mood the playlist is steered to, if any (see mood.ts) */
  steer?: MoodTarget | null,
): TasteContext => {
  const now = Date.now();
  const like = likeModel(now);
  const moods = currentMoods(now);
  const seedFeels = seedVecs.map((s) => ({ id: s.id, w: s.w, f: feelVector(s.id, s.v) })).filter((s): s is { id: string; w: number; f: Float32Array } => !!s.f);
  const base = { seedVecs, negVecs, clusters, seedFeels };
  const raw = cands.map((c) => measure(c.t.id, c.vec, base));
  const scale = { sem: percentileScaler(raw.map((r) => r.sem)), cl: percentileScaler(raw.map((r) => r.cl)), feel: percentileScaler(raw.map((r) => r.feel)) };
  const gMax = Math.log1p(Math.max(1e-9, ...cands.map((c) => c.graph)));

  cands.forEach((c, i) => {
    const r = raw[i];
    const t = c.t;
    const lead = t.artists[0]?.id ?? "";
    const rel = Date.parse(t.album?.releaseDate ?? "");
    const age = Number.isFinite(rel) ? now - rel : Infinity;
    const has = (re: RegExp) => [...c.sources].some((s) => re.test(s));
    const sem = semanticFeatures(r, !!c.vec, scale);
    const more = measured(t, now, like, moods);
    c.mood = more.mood;
    c.x = [
      1,
      sem[1],
      sem[2],
      sem[3],
      Math.log1p(c.graph) / gMax,
      Math.min(1, new Set([...c.sources].map((s) => s.split(":")[0])).size / 4),
      Math.max(...t.artists.map((a) => profile.artistAffinity.get(a.id) ?? 0), 0),
      t.artists.every((a) => !profile.artistFamiliarity.has(a.id)) ? 1 : 0,
      profile.artistSkipRate.get(lead) ?? 0,
      gauss(t.popularity, profile.pop, 0.08),
      gauss(t.bpm, profile.bpm, 10),
      age < 180 * 864e5 ? 1 : age < 730 * 864e5 ? 0.5 : 0,
      has(/^tidal-(dd|newrel)/) ? 1 : 0,
      sem[13],
      sem[14],
      ...more.x,
      has(/^radio:/) ? 1 : 0,
      has(/^simartist:/) ? 1 : 0,
      has(/^tidal-daily/) ? 1 : 0,
      has(/^follow/) ? 1 : 0,
    ].map(round);
    c.score = sigmoid(logit(c.x, explore) + steerTerm(c.mood, steer));
    c.cluster = r.cluster;
  });
  return { ...base, scale };
};

/**
 * Measures the taste-space features of picks made before the taste space was built on TIDAL's genres again, on
 * TIDAL's genres, the way today's candidates are measured. The pick itself and every song by its artists are left
 * out of what it's compared with (after you loved it, it and its artist became part of what you love: that would
 * be the answer, not the question). The rest of what was recorded when it was picked stays as it was.
 * Returns how many were measured
 */
export const remeasureOldPicks = (ctx: TasteContext, vectorOf: (id: string) => Float32Array | null) => {
  let done = 0;
  for (const [id, rec] of Object.entries(state.recommended)) {
    if (!rec.old || rec.space === SPACE || !usable(rec.x)) continue;
    const t = tracks[id];
    // (no details to be had: its taste-space features stay unknown, and it isn't tried again)
    if (!t) {
      rec.space = SPACE;
      continue;
    }
    const own = new Set(t.artists.map((a) => a.id));
    const skip = (seedId: string) => seedId === id || (tracks[seedId]?.artists ?? []).some((a) => own.has(a.id));
    const vec = vectorOf(id);
    const sem = semanticFeatures(measure(id, vec, ctx, skip), !!vec, ctx.scale);
    for (const i of SEMANTIC) rec.x[i] = round(sem[i as keyof typeof sem]);
    rec.space = SPACE;
    delete rec.old;
    done++;
  }
  if (done) markDirty("state");
  return done;
};

export const hasOldPicks = () => Object.values(state.recommended).some((r) => r.old && r.space !== SPACE);

// ------------------ SELECTION ------------------
// Calibrated: every taste cluster gets a share of the playlist (tempered, so minority tastes aren't
// drowned out by the dominant one, per Spotify's multi-faceted interest research). Diverse: MMR keeps
// near-duplicates out, one track per artist and per album.
export const selectPlaylist = (
  cands: Candidate[],
  clusters: Cluster[],
  size: number,
  explore: number,
  isKnownArtist: (c: Candidate) => boolean = () => false,
  knownCap = size,
  /** Picks that share a group (say, found from the same song) are held to `groupCap` of them */
  groupOf: (c: Candidate) => string | null = () => null,
  groupCap = 3,
) => {
  const chosen: Candidate[] = [];
  let known = 0;
  const groups = new Map<string, number>();
  const groupFull = (c: Candidate) => {
    const g = groupOf(c);
    return g !== null && (groups.get(g) ?? 0) >= groupCap;
  };
  const usedArtists = new Set<string>();
  const usedAlbums = new Set<string>();
  const usedTitles = new Set<string>();
  const ok = (c: Candidate) =>
    !c.t.artists.some((a) => usedArtists.has(a.id)) &&
    !(c.t.album && usedAlbums.has(c.t.album.id)) &&
    !usedTitles.has(titleKey(c.t)) &&
    (known < knownCap || !isKnownArtist(c)) &&
    !groupFull(c);
  const take = (c: Candidate) => {
    chosen.push(c);
    const g = groupOf(c);
    if (g !== null) groups.set(g, (groups.get(g) ?? 0) + 1);
    if (isKnownArtist(c)) known++;
    c.t.artists.forEach((a) => usedArtists.add(a.id));
    if (c.t.album) usedAlbums.add(c.t.album.id);
    usedTitles.add(titleKey(c.t));
  };
  // Relevance in log-odds: near the top, 97% vs 94% is a real difference that raw probabilities hide
  const rel = (c: Candidate) => Math.log(Math.max(1e-6, c.score!) / Math.max(1e-6, 1 - c.score!));
  const mmr = (c: Candidate) => {
    if (!c.vec) return rel(c);
    let maxSim = 0;
    for (const s of chosen) if (s.vec) maxSim = Math.max(maxSim, dot(s.vec, c.vec));
    return rel(c) - 1.2 * Math.max(0, maxSim - 0.6);
  };
  const best = (pool: Candidate[], floor = -Infinity) => {
    let top: Candidate | undefined;
    let topV = -Infinity;
    for (const c of pool.slice(0, 120)) {
      if (!ok(c) || rel(c) < floor) continue;
      const v = mmr(c);
      if (v > topV) (topV = v), (top = c);
    }
    return top;
  };

  const sorted = [...cands].sort((a, b) => b.score! - a.score!);
  const wildShare = 0.1 + 0.15 * explore;
  const calibrated = Math.round(size * (1 - wildShare));
  const shares = clusters.map((c) => Math.pow(c.weight, 0.7));
  const shareSum = shares.reduce((a, b) => a + b, 0) || 1;
  // Largest remainder apportionment
  const exact = shares.map((s) => (s / shareSum) * calibrated);
  const quota = exact.map(Math.floor);
  const order = exact.map((e, i) => [e - Math.floor(e), i]).sort((a, b) => b[0] - a[0]);
  for (let i = 0; quota.reduce((a, b) => a + b, 0) < calibrated && i < order.length; i++) quota[order[i][1]]++;

  const pools = clusters.map((_, k) => sorted.filter((c) => c.cluster === k));
  // A taste's slot is only worth filling with something genuinely good; otherwise it goes to the
  // best track overall instead of a weak one that merely sits in the right cluster
  const floor = sorted.length ? rel(sorted[0]) - 2 : -Infinity;
  // Round-robin so every cluster gets its best picks before any cluster gets its 5th
  let progress = true;
  while (progress && chosen.length < calibrated) {
    progress = false;
    pools.forEach((pool, k) => {
      if (quota[k] <= 0 || chosen.length >= calibrated) return;
      const c = best(
        pool.filter((p) => !chosen.includes(p)),
        floor,
      );
      if (!c) return void (quota[k] = 0);
      take(c);
      quota[k]--;
      progress = true;
    });
  }
  // Wildcards + anything a thin cluster couldn't fill: best remaining overall
  while (chosen.length < size) {
    const c = best(sorted.filter((p) => !chosen.includes(p)));
    if (!c) break;
    take(c);
  }
  return chosen;
};

// ------------------ ORDERING ------------------
// Camelot wheel, like a DJ: neighbouring keys (same number, or ±1 in the same mode) mix harmonically
const PITCH = ["C", "CSharp", "D", "Eb", "E", "F", "FSharp", "G", "Ab", "A", "Bb", "B"];
const camelot = (t: { key?: string; keyScale?: string }) => {
  const p = PITCH.indexOf(t.key ?? "");
  if (p < 0 || (t.keyScale !== "MAJOR" && t.keyScale !== "MINOR")) return null;
  // Major: C = 8B, each fifth up is +1. Minor: A minor = 8A, same numbering from the relative major
  const fromMajor = t.keyScale === "MAJOR" ? p : (p + 3) % 12;
  return { n: ((fromMajor * 7) % 12 + 7) % 12 + 1, minor: t.keyScale === "MINOR" };
};
const keyClash = (a: Candidate, b: Candidate) => {
  const ka = camelot(a.t);
  const kb = camelot(b.t);
  if (!ka || !kb) return 0.3;
  const step = Math.min(Math.abs(ka.n - kb.n), 12 - Math.abs(ka.n - kb.n));
  if (step === 0) return 0;
  return step === 1 && ka.minor === kb.minor ? 0.1 : 1;
};

// Open with the strongest picks, then walk to whatever flows best from the previous track (similar sound, close
// tempo, compatible key, no jump in energy) while keeping strong picks early. The opening is by strength alone, no
// more than two from one taste: most days only the first few tracks of a playlist get played (of the picks in
// places 1-3 a third were, of those in 11-15 an eighth), so that is where the surest ones go.
export const sequence = (picks: Candidate[], lead = Math.min(4, Math.floor(picks.length / 3))) => {
  if (picks.length < 3) return picks;
  const maxScore = Math.max(...picks.map((p) => p.score!));
  const left = [...picks].sort((a, b) => b.score! - a.score!);
  const out: Candidate[] = [];
  while (out.length < Math.max(1, lead)) {
    const next = left.find((c) => c.cluster === undefined || c.cluster < 0 || out.filter((o) => o.cluster === c.cluster).length < 2) ?? left[0];
    out.push(next);
    left.splice(left.indexOf(next), 1);
  }
  while (left.length) {
    const prev = out[out.length - 1];
    const pos = out.length / picks.length;
    let top = left[0];
    let topV = -Infinity;
    for (const c of left) {
      const sim = prev.vec && c.vec ? dot(prev.vec, c.vec) : 0.4;
      const tempo = prev.t.bpm && c.t.bpm ? Math.min(1, Math.abs(prev.t.bpm - c.t.bpm) / 40) : 0.3;
      // Same cluster back to back is fine, but not three in a row
      const run = out.length >= 2 && out[out.length - 2].cluster === prev.cluster && prev.cluster === c.cluster ? 0.15 : 0;
      const lift = prev.mood && c.mood ? Math.abs(prev.mood.e - c.mood.e) : 0.15;
      const v = 0.45 * sim + (0.45 - 0.25 * pos) * (c.score! / maxScore) - 0.15 * tempo - 0.08 * keyClash(prev, c) - 0.2 * lift - run;
      if (v > topV) (topV = v), (top = c);
    }
    out.push(top);
    left.splice(left.indexOf(top), 1);
  }
  return out;
};
