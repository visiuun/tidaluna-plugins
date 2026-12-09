// What music sounds like, from TIDAL's own genres for each track (the OpenAPI v2 `genres` relationship, read with the
// track's details; the same source the TidalGenres plugin shows). They are curated per release and cover nearly every
// track, from broad ("Electronic", "Pop") to close ("Deep House", "UK Garage", "Afro House"). An artist's sound is
// what TIDAL files their songs under, summed over every song of theirs we've read.
import { tracks } from "./db";
import { normTag } from "./tagspace";
import type { Track } from "./types";

// Common spellings that mean the same genre
const ALIASES: Record<string, string> = {
  rap: "hip hop",
  hiphop: "hip hop",
  "hip hop rap": "hip hop",
  rnb: "r&b",
  "r and b": "r&b",
  "rhythm and blues": "r&b",
  synthpop: "synth pop",
  electronica: "electronic",
  "drum n bass": "drum and bass",
  "drum & bass": "drum and bass",
  dnb: "drum and bass",
  "d&b": "drum and bass",
  "2 step garage": "uk garage",
  "2 step": "uk garage",
  lofi: "lo fi",
  kpop: "k pop",
  jpop: "j pop",
  soundtracks: "soundtrack",
};
export const canonGenre = (g: string) => {
  const n = normTag(g);
  return ALIASES[n] ?? n;
};

// Broad labels that are true but say little: a group of songs is named after them only when nothing closer fits
export const BROAD = new Set(["pop", "rock", "electronic", "dance", "hip hop", "alternative", "indie", "r&b", "soul", "jazz", "classical", "country", "folk", "metal", "latin", "world music", "singer songwriter", "instrumental", "vocal", "easy listening", "adult contemporary", "soundtrack"]);
const NOT_A_SOUND = new Set(["", "unknown", "other", "children's music", "childrens music"]);

/** A track's own genres, as TIDAL files it ("Hip Hop/Rap" is one genre, said two ways) */
export const trackGenres = (t: Pick<Track, "genres"> | undefined): string[] => {
  const out = new Set<string>();
  for (const g of t?.genres ?? []) for (const part of g.split("/")) {
    const key = canonGenre(part);
    if (!NOT_A_SOUND.has(key)) out.add(key);
  }
  return [...out];
};

// ------------------ INDEX ------------------
// Built over every track whose details we have, again when that set changes
type Index = { size: number; of: object; at: number; df: Map<string, number>; n: number; artists: Map<string, Map<string, number>> };
let index: Index | null = null;
const build = (): Index => {
  // (counting the tracks is the costly part of the check: done at most every couple of seconds)
  if (index && index.of === tracks && Date.now() - index.at < 2000) return index;
  const size = Object.keys(tracks).length;
  if (index && index.of === tracks && index.size === size) {
    index.at = Date.now();
    return index;
  }
  const df = new Map<string, number>();
  const artists = new Map<string, Map<string, number>>();
  let n = 0;
  for (const id in tracks) {
    const t = tracks[id];
    const gs = trackGenres(t);
    if (!gs.length) continue;
    n++;
    for (const g of gs) df.set(g, (df.get(g) ?? 0) + 1);
    t.artists.forEach((a, i) => {
      const m = artists.get(a.id) ?? new Map<string, number>();
      const w = i === 0 ? 1 : 0.5;
      for (const g of gs) m.set(g, (m.get(g) ?? 0) + w / gs.length);
      artists.set(a.id, m);
    });
  }
  return (index = { size, of: tracks, at: Date.now(), df, n, artists });
};

/** How much a genre says: "electronic" (half of everything) little, "afro house" a lot. Capped, so one rare filing can't take over */
export const genreWeight = (g: string) => {
  const { df, n } = build();
  if (n < 30) return 1;
  return Math.min(4, Math.log(1 + n / (1 + (df.get(g) ?? 0))));
};

/** An artist's sound: the share of their songs (that we've read) TIDAL files under each genre */
export const artistGenres = (artistId: string): [string, number][] => {
  const m = build().artists.get(artistId);
  if (!m) return [];
  let total = 0;
  for (const v of m.values()) total += v;
  return [...m.entries()].map(([g, v]): [string, number] => [g, v / (total || 1)]).sort((a, b) => b[1] - a[1]);
};

/** The genres that describe a track, with weights: its own first, then what its artists usually are */
export const describeTrack = (t: Track): Map<string, number> => {
  const mix = new Map<string, number>();
  const add = (g: string, w: number) => mix.set(g, (mix.get(g) ?? 0) + w);
  const own = trackGenres(t);
  for (const g of own) add(g, 1 / own.length);
  // The artists' usual sound fills in (or stands in, when TIDAL has no genre for this track)
  const artistShare = own.length ? 0.5 : 1;
  t.artists.slice(0, 4).forEach((a, i) => {
    const share = i === 0 ? 1 : 0.35 / Math.max(1, t.artists.length - 1);
    for (const [g, w] of artistGenres(a.id)) add(g, artistShare * share * w);
  });
  return mix;
};

// ------------------ NAMES ------------------
/**
 * The genres a group of tracks is best named by, best first: what most of it is filed under, from more than one
 * artist, with closer names ahead of broad ones that are just as true ("deep house" before "electronic")
 */
export const genreRanking = (trackWeights: Map<string, number>): [string, number][] => {
  const score = new Map<string, number>();
  const support = new Map<string, Set<string>>();
  let total = 0;
  for (const [id, w] of trackWeights) {
    const t = tracks[id];
    if (!t || w <= 0) continue;
    total += w;
    const lead = t.artists[0]?.id ?? id;
    let gs = trackGenres(t);
    if (!gs.length) gs = artistGenres(lead).slice(0, 2).map(([g]) => g);
    for (const g of gs) {
      score.set(g, (score.get(g) ?? 0) + w);
      const s = support.get(g) ?? new Set<string>();
      s.add(lead);
      support.set(g, s);
    }
  }
  if (!total) return [];
  const artistsIn = new Set([...support.values()].flatMap((s) => [...s])).size;
  const minSupport = artistsIn >= 4 ? 2 : 1;
  const hasSpecific = [...score.entries()].some(([g, s]) => !BROAD.has(g) && s / total >= 0.2 && (support.get(g)?.size ?? 0) >= minSupport);
  return [...score.entries()]
    .filter(([g]) => (support.get(g)?.size ?? 0) >= minSupport)
    .map(([g, s]): [string, number] => [g, (s / total) * (BROAD.has(g) && hasSpecific ? 0.3 : 1)])
    .filter(([, s]) => s >= 0.08)
    .sort((a, b) => b[1] - a[1]);
};

/** A name for a group of tracks: its two best genres, "house / deep house" (`avoid`: first names other groups already have) */
export const labelFor = (trackWeights: Map<string, number>, avoid: Set<string> = new Set()) => {
  const ranked = genreRanking(trackWeights).map(([g]) => g);
  const first = ranked.find((g) => !avoid.has(g)) ?? ranked[0];
  if (!first) return "";
  const second = ranked.find((g) => g !== first && !g.includes(first) && !first.includes(g));
  return second ? `${first} / ${second}` : first;
};
