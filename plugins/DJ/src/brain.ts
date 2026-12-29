// What the DJ plays. Music comes in sets of a few tracks around one idea: what you have on repeat, a month
// from your past, one of your genres, an artist, things you haven't heard yet. The taste data is
// TrueTaste's when that plugin is installed (read-only, from its files); otherwise the DJ reads your
// likes, recently played and listening history from TIDAL itself.
//
// TrueTaste does the measuring (what you play to the end, what you skip, what you give a thumbs up or
// down, how its own picks went); the DJ measures nothing itself and goes by what TrueTaste has found:
//   - every pick leans away from songs you keep cutting short and artists you keep skipping, and
//     towards songs you finish and songs you gave a thumbs up (see `songFit`, `artistFit`)
//   - new music is ranked by the model TrueTaste has trained on how its own picks went with you
//   - a taste you have been playing more of lately comes up more often, one you have cooled on less;
//     and while your taste is on the move, the sets about now count for more than those about the past
//   - "your usual": what you actually play at this hour on this kind of day
// Without TrueTaste none of that is known, and the DJ picks as it always has.
import * as api from "../../TrueTaste/src/api";
import { artists, loadAll, state, tracks } from "../../TrueTaste/src/db";
import { labelFor } from "../../TrueTaste/src/genres";
import { buildProfile, VERSION_RE, versionText, type Profile } from "../../TrueTaste/src/profile";
import { clusterSeeds, scoreCandidates, type Candidate, type Cluster } from "../../TrueTaste/src/rank";
import genreList from "file://../../TrueTaste/assets/genres.txt";
import { bare, matches, meant, plain, readings, type Found as FoundSong, type Named } from "./named";
import { dot, normalize, normTag, tagVector } from "../../TrueTaste/src/tagspace";
import type { Track } from "../../TrueTaste/src/types";
import { trackVector } from "../../TrueTaste/src/vectors";
import { settings } from "./config";
import { log, warn } from "./log";
import { readDoc, writeDoc } from "./native";
import { speakable, type Taste, type TrackFacts } from "./talk/script";
import { nativeReady } from "./access";
import { putOff } from "./later";
import { versionsOf } from "./versions";
import { within } from "./audio/source";

export type { Track };
export type Kind = "more" | "onRepeat" | "recentLikes" | "throwback" | "taste" | "discovery" | "artist" | "forgotten" | "mood" | "dailyMix" | "usual" | "request";
export type Facts = {
  month?: string;
  year?: number;
  season?: string;
  genre?: string;
  artist?: string;
  daypart?: string;
  /** For "your usual": the kind of day it is the usual of */
  weekend?: boolean;
  /** New music that was ranked by the model TrueTaste trained on how its picks went with you */
  byTrueTaste?: boolean;
  query?: string;
  mood?: string;
  /** What TIDAL's playlist AI called what it put together for a request */
  aiTitle?: string;
  /** How a request was understood */
  matched?: "artist" | "vibe" | "radio" | "year" | "playlist" | "song";
};
export type Segment = { kind: Kind; key: string; title: string; tracks: Track[]; facts: Facts; anchor?: Anchor };
/** The sound the DJ is staying with until it's asked for something else */
export type Anchor = {
  label: string;
  vec: Float32Array | null;
  seedId?: string;
  /** For a request: the tracks TIDAL's playlist AI gave for it, and the prompt to ask for more */
  pool?: string[];
  prompt?: string;
};
export type Command = { command: "stop" | "skip" | "quiet" | "chatty" };

const DAY = 864e5;
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

// ------------------ MEMORY ------------------
// What the DJ has played and talked about, so sets don't repeat themselves
type Memory = { played: Record<string, number>; themes: { key: string; at: number }[]; sessions: number; lastSessionAt: number; scratchPlaylist?: string };
let memory: Memory = { played: {}, themes: [], sessions: 0, lastSessionAt: 0 };
/** What was kept from before has been read (see load): until then nothing is written over it */
let remembered = false;
const saveMemory = putOff(() => {
  if (!remembered) return void initBrain().then(saveMemory, () => {});
  const cutoff = Date.now() - 30 * DAY;
  for (const [id, at] of Object.entries(memory.played)) if (at < cutoff) delete memory.played[id];
  memory.themes = memory.themes.filter((t) => t.at > cutoff).slice(-60);
  writeDoc("memory", JSON.stringify(memory)).catch(() => {});
}, 4000);
/** (every version of the song the DJ knows of: the one that was picked is played in its best version, see versions.ts) */
export const markPlayed = (id: string) => {
  for (const v of versionsOf(id)) memory.played[v] = Date.now();
  saveMemory();
};
export const sessionCount = () => memory.sessions;
export const lastSessionAt = () => memory.lastSessionAt;
export const markSession = () => {
  memory.sessions++;
  memory.lastSessionAt = Date.now();
  saveMemory();
};
const rememberTheme = (key: string) => {
  memory.themes.push({ key, at: Date.now() });
  saveMemory();
};
const themeAge = (key: string) => {
  const last = [...memory.themes].reverse().find((t) => t.key === key);
  return last ? Date.now() - last.at : Infinity;
};

// ------------------ TASTE ------------------
let profile: Profile | undefined;
let clusters: Cluster[] = [];
/** What you love and what you cut short, as points in the space TrueTaste describes music in: what its ranker compares a new song against */
let lovedPoints: { id: string; w: number; v: Float32Array }[] = [];
let skippedPoints: { w: number; v: Float32Array }[] = [];
let blocked: api.Blocks = { tracks: new Set(), artists: new Set() };
const vectors = new Map<string, Float32Array | null>();
const vectorOf = (id: string) => {
  if (!vectors.has(id)) vectors.set(id, trackVector(id));
  return vectors.get(id) ?? null;
};
let ownTracks: Record<string, Track> = {};
const saveTracks = putOff(() => {
  if (!remembered) return void initBrain().then(saveTracks, () => {});
  const ids = Object.keys(ownTracks);
  for (const id of ids.slice(0, Math.max(0, ids.length - 3000))) delete ownTracks[id];
  writeDoc("tracks", JSON.stringify(ownTracks)).catch(() => {});
}, 8000);

/** Track details for ids we don't have yet (kept in the DJ's own cache; TrueTaste's files are never written) */
export const ensureTracks = async (ids: string[]) => {
  const missing = [...new Set(ids)].filter((id) => !trackInfo(id));
  if (!missing.length) return;
  for (let i = 0; i < missing.length; i += 60) {
    const batch = await within(api.hydrateTracks(missing.slice(i, i + 60)), 10_000, "TIDAL didn't answer").catch((err) => {
      if (api.isAbort(err)) throw err;
      warn("Couldn't read track details", err);
      return [] as Track[];
    });
    for (const t of batch) {
      tracks[t.id] = t;
      ownTracks[t.id] = t;
      for (const a of t.artists) artists[a.id] ??= { name: a.name };
    }
  }
  saveTracks();
};

/** Details of a track the DJ has read (see ensureTracks) */
export const trackInfo = (id: string): Track | undefined => tracks[id] ?? ownTracks[id];

// How often each track was played and when last, from the listens that were counted (not skips)
type Listens = { n: number; last: number; /** times started, and of those heard to the end */ starts: number; whole: number; first: number; /** the first was from Your Daily Discovery */ daily: boolean };
let listens: { of: number; by: Map<string, Listens> } | undefined;
const listensOf = (id: string) => {
  if (!listens || listens.of !== state.events.length) {
    const by = new Map<string, Listens>();
    for (const e of state.events) {
      const l = by.get(e.id) ?? { n: 0, last: 0, starts: 0, whole: 0, first: Infinity, daily: false };
      l.starts++;
      if (e.kind === "complete") l.whole++;
      if (e.t < l.first) {
        l.first = e.t;
        l.daily = !!e.dd;
      }
      if (e.kind !== "skip") {
        l.n++;
        if (e.t > l.last) l.last = e.t;
      }
      by.set(e.id, l);
    }
    listens = { of: state.events.length, by };
  }
  return listens.by.get(id);
};
/** Which of your tastes each track belongs to, by name */
let tasteOf: { of: Cluster[]; by: Map<string, string> } | undefined;
const tasteLabel = (id: string) => {
  if (!tasteOf || tasteOf.of !== clusters) {
    const by = new Map<string, string>();
    for (const c of clusters) if (c.label) for (const m of c.members) by.set(m.id, c.label);
    tasteOf = { of: clusters, by };
  }
  return tasteOf.by.get(id);
};

/**
 * What you like, in a few words, for the DJ to talk about: your tastes by how much of your music they
 * are. TrueTaste's own reading of them (with which way each is going, and how far your taste has moved)
 * when that plugin is there with data; otherwise the groups your liked tracks fall into.
 */
export const tasteNotes = (): Taste | undefined => {
  const named = (label: string) => !!label && /^[\p{Script=Latin}\p{N} &'-]{3,24}$/u.test(label);
  const run = state.lastRun;
  if (trueTaste && run?.clusters?.length && Date.now() - run.at < 10 * DAY) {
    // (TrueTaste names a taste by its two nearest sounds, "house / deep house": the first is the one to say)
    const top = run.clusters
      .map((c) => ({ label: c.label.split(" / ")[0], share: c.share, trend: c.trend }))
      .filter((c) => named(c.label))
      .sort((a, b) => b.share - a.share)
      .slice(0, 3);
    if (top.length) return { fromTrueTaste: true, listens: state.events.length, top, drift: run.drift };
  }
  const total = clusters.reduce((s, c) => s + c.weight, 0);
  const top = clusters
    .filter((c) => named(c.label))
    .sort((a, b) => b.weight - a.weight)
    .slice(0, 3)
    .map((c) => ({ label: c.label, share: total ? c.weight / total : 0 }));
  return top.length ? { fromTrueTaste: trueTaste, listens: state.events.length, top } : undefined;
};

/**
 * What's worth a word when a song is introduced: when it came out and on what, what it is to you (liked
 * and since when, how often and when last played, a month it was among your most played, how much of
 * its artist you have), how long and how fast it is, and how it sits next to the song before it (`prev`).
 * Only what is known: anything doubtful is left out.
 */
export const trackFacts = (t: Track, prev?: Track): TrackFacts => {
  const now = Date.now();
  const released = /^(\d{4})(?:-(\d{2})-(\d{2}))?/.exec(t.album?.releaseDate ?? "");
  const year = released && Number(released[1]) > 1900 ? Number(released[1]) : undefined;
  // (the first of January is what a release with only a year on it is dated: not a day to quote)
  const dated = !!year && !!released?.[2] && !(released[2] === "01" && released[3] === "01");
  const album = t.album?.title ? speakable(t.album.title) : "";
  const title = speakable(t.title);
  const onAlbum = (x: Track) => (x.album?.title && speakable(x.album.title).toLowerCase() !== speakable(x.title).toLowerCase() ? x.album.id : undefined);
  const lead = t.artists[0]?.id;
  const heard = listensOf(t.id);
  // (TIDAL's own "recently played" has no real times: it only says a song is not one to call long unplayed)
  const recently = Math.max(state.recentTracks?.[t.id] ?? 0, memory.played[t.id] ?? 0);
  const last = Math.max(heard?.last ?? 0, memory.played[t.id] ?? 0);
  const month = (state.historyMonths ?? [])
    .filter((m) => /MONTHLY/.test(m.type) && now - m.at > 60 * DAY)
    .map((m) => ({ m, rank: m.tracks.indexOf(t.id) }))
    .filter((x) => x.rank >= 0 && x.rank < 15)
    .sort((x, y) => x.rank - y.rank)[0]?.m;
  const likedAt = state.likes?.[t.id];
  const library = state.libraryArtists ?? {};
  const knowsArtists = Object.keys(library).length > 20;
  const fresh = !!profile && !profile.known.has(t.id);
  const prevYear = Number(prev?.album?.releaseDate?.slice(0, 4));
  // (which version of the song it is: its title's brackets are not read out, so this is where that is said)
  const naming = `${t.version ?? ""} ${t.title}`.toLowerCase();
  const version = /\bremix\b|\brmx\b/.test(naming)
    ? "remix"
    : /\blive\b/.test(naming)
      ? "live"
      : /acoustic|unplugged/.test(naming)
        ? "acoustic"
        : /remaster/.test(naming)
          ? "remaster"
          : /extended/.test(naming)
            ? "extended"
            : /instrumental/.test(naming)
              ? "instrumental"
              : /sped up|speed up/.test(naming)
                ? "sped up"
                : /slowed/.test(naming)
                  ? "slowed"
                  : undefined;
  // What TrueTaste knows about it and its artist (only when TrueTaste is there with data)
  const tt = trueTaste && !!profile;
  const skipRate = tt && lead ? profile!.artistSkipRate.get(lead) : undefined;
  const found = tt ? state.recommended?.[t.id]?.at : undefined;
  return {
    explicit: t.explicit || undefined,
    version,
    genre: tasteLabel(t.id),
    thumbsUp: tt && state.feedback?.[t.id]?.v === 1,
    foundAt: found && now - found > DAY ? found : undefined,
    daily: tt && !!heard?.daily && heard.n >= 1,
    finishes: tt && heard && heard.starts >= 3 ? (heard.whole === heard.starts ? "always" : heard.whole / heard.starts <= 0.34 ? "rarely" : undefined) : undefined,
    artistSkips: skipRate === undefined ? undefined : skipRate >= 0.6 ? "often" : skipRate <= 0.05 ? "never" : undefined,
    topArtist: tt && !!lead && (profile!.artistAffinity.get(lead) ?? 0) >= 0.7,
    favArtist: tt && !!lead && profile!.favArtists.has(lead),
    usualBpm: profile?.bpm && profile.bpm.std > 0 ? profile.bpm.mean : undefined,
    year,
    date: dated ? [year!, Number(released![2]) - 1, Number(released![3])] : undefined,
    album: album && album.length <= 34 && /\p{Script=Latin}{2}/u.test(album) && album.toLowerCase() !== title.toLowerCase() && !/\b(single|ep)$/i.test(album) ? album : undefined,
    liked: !!profile && (profile.seeds.get(t.id) ?? 0) >= 0.5,
    likedAt: likedAt && likedAt > 1e11 && now - likedAt > 3 * DAY ? likedAt : undefined,
    fresh,
    plays: heard?.n,
    lastPlayed: last > 1e11 && now - recently > 21 * DAY ? last : undefined,
    topMonth: month ? { month: MONTHS[new Date(month.at).getMonth()], year: new Date(month.at).getFullYear() } : undefined,
    artistSongs: lead && knowsArtists ? library[lead] : undefined,
    newArtist: fresh && knowsArtists && !!lead && !library[lead] && !state.recentArtists?.[lead],
    seconds: t.duration,
    bpm: t.bpm,
    prev: prev ? { year: prevYear > 1900 ? prevYear : undefined, bpm: prev.bpm, sameAlbum: !!onAlbum(prev) && onAlbum(prev) === onAlbum(t) } : undefined,
  };
};

const parse = <T>(json: string | null, fallback: T): T => {
  try {
    return json ? (JSON.parse(json) ?? fallback) : fallback;
  } catch {
    return fallback;
  }
};

/** Your library straight from TIDAL, for when TrueTaste's data isn't there (or is stale) */
const lightSync = async () => {
  const cached = parse<{ at?: number; likes?: Record<string, number>; recent?: Record<string, number>; months?: typeof state.historyMonths } | null>(await readDoc("library"), null);
  if (cached?.at && Date.now() - cached.at < 12 * 3600e3) {
    for (const [id, at] of Object.entries(cached.likes ?? {})) state.likes[id] ??= at;
    for (const [id, at] of Object.entries(cached.recent ?? {})) state.recentTracks[id] ??= at;
    if (!state.historyMonths?.length && cached.months?.length) state.historyMonths = cached.months;
    return;
  }
  const now = Date.now();
  const likes: Record<string, number> = {};
  const recent: Record<string, number> = {};
  const favs = await api.favoriteTracks(5000).catch((err) => (warn("Couldn't read your liked tracks", err), []));
  for (const f of favs) likes[f.id] = f.addedAt || now;
  const activity = await api.recentActivity(200).catch(() => null);
  activity?.tracks.forEach((t, i) => (recent[t.id] = now - i * 2 * 3600e3));
  for (const [id, at] of Object.entries(likes)) state.likes[id] ??= at;
  for (const [id, at] of Object.entries(recent)) state.recentTracks[id] ??= at;
  let months = state.historyMonths ?? [];
  if (!months.length) {
    // "My Most Listened" per month: what throwbacks are made of
    const history = await api.historyMixes(state.historyRefs ?? []).catch(() => [] as api.HistoryMix[]);
    months = [];
    for (const mix of history.slice(0, 30)) {
      if (!/ALLTIME/.test(mix.mixType) && mix.at === undefined) continue;
      const list = await api.mixTracks(mix.id).catch(() => [] as api.LibraryTrack[]);
      months.push({ id: mix.id, type: mix.mixType, at: mix.at ?? now, tracks: list.map((t) => t.id) });
    }
    if (months.length) state.historyMonths = months.sort((a, b) => b.at - a.at);
  }
  await writeDoc("library", JSON.stringify({ at: now, likes, recent, months })).catch(() => {});
  log(`Read your library from TIDAL: ${favs.length} liked, ${Object.keys(recent).length} recently played, ${months.length} months of history`);
};

let ready: Promise<void> | undefined;
let loadedAt = 0;
/** TrueTaste is installed and has been keeping its data up to date: what it has gathered may be spoken of */
let trueTaste = false;
/** The DJ is going by what TrueTaste has measured (known once the taste has been loaded) */
export const poweredByTrueTaste = () => trueTaste;
/** Loads (or refreshes) everything the DJ knows about your taste */
export const initBrain = (force = false) => {
  // (read again every hour: what TrueTaste has learned in the meantime, from what you played, skipped
  // and gave a thumbs up or down, is then what the DJ goes by)
  if (force || (loadedAt && Date.now() - loadedAt > 3600e3)) ready = undefined;
  return (ready ??= load().catch((err) => {
    ready = undefined;
    throw err;
  }));
};

const load = async () => {
  // (TrueTaste's files are read through a native file of the DJ's own: not before Luna has been asked, see access.ts)
  await nativeReady();
  const t0 = Date.now();
  api.setRequestGap(110);
  await loadAll();
  if (!remembered) {
    // (a song may have been picked up before this: what was learned of it, and that it was played, goes with what was kept)
    ownTracks = { ...parse(await readDoc("tracks"), {} as Record<string, Track>), ...ownTracks };
    const kept = { played: {}, themes: [], sessions: 0, lastSessionAt: 0, ...parse(await readDoc("memory"), {} as Partial<Memory>) } as Memory;
    memory = { ...kept, played: { ...kept.played, ...memory.played }, themes: [...kept.themes, ...memory.themes], sessions: kept.sessions + memory.sessions, lastSessionAt: Math.max(kept.lastSessionAt, memory.lastSessionAt) };
    remembered = true;
  }
  for (const [id, t] of Object.entries(ownTracks)) tracks[id] ??= t;
  const fromTrueTaste = !!state.librarySyncAt && Date.now() - state.librarySyncAt < 3 * DAY;
  trueTaste = fromTrueTaste && state.events.length >= 30;
  if (!fromTrueTaste) await lightSync();
  blocked = await api.blocks().catch(() => blocked);

  profile = buildProfile();
  const top = [...profile.seeds.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 400)
    .map(([id]) => id);
  const lately = [...profile.parts.entries()]
    .sort((a, b) => b[1].now + b[1].fast - (a[1].now + a[1].fast))
    .slice(0, 150)
    .map(([id]) => id);
  await ensureTracks([...top, ...lately]);
  // Artist-level taste needs the track details just read
  profile = buildProfile();

  vectors.clear();
  const points = top
    .map((id) => ({ id, w: profile!.seeds.get(id) ?? 0.1, v: vectorOf(id) }))
    .filter((p): p is { id: string; w: number; v: Float32Array } => !!p.v);
  clusters = clusterSeeds(points);
  lovedPoints = points;
  skippedPoints = [...profile.negatives.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 200)
    .map(([id, w]) => ({ w, v: vectorOf(id) }))
    .filter((p): p is { w: number; v: Float32Array } => !!p.v);
  // Named by the genres TIDAL files their songs under (TrueTaste's names), no two tastes by the same one if another fits
  const named = new Set<string>();
  for (const c of clusters) {
    c.label = labelFor(new Map(c.members.map((m) => [m.id, m.w])), named).split(" / ")[0];
    if (c.label) named.add(c.label);
  }
  loadedAt = Date.now();
  if (trueTaste) {
    const skippers = [...profile.artistSkipRate.values()].filter((r) => r >= 0.5).length;
    log(
      `Going by TrueTaste: ${state.events.length} listens measured, ${profile.negatives.size} songs you cut short, ${skippers} artists you mostly skip, ${Object.values(state.feedback ?? {}).filter((f) => f.v === 1).length} thumbs up; its ranker has learned from ${state.trainedExamples ?? 0} of its own picks`,
    );
  }
  log(
    `Taste loaded in ${((Date.now() - t0) / 1000).toFixed(1)}s (${fromTrueTaste ? "from TrueTaste" : "from TIDAL"}): ${profile.seeds.size} tracks you like, ${state.events.length} tracked listens, ${state.historyMonths?.length ?? 0} history months, ${clusters.length} tastes [${clusters.map((c) => c.label || "?").join(", ")}]`,
  );
};

// ------------------ PICKING ------------------
const leadArtist = (t: Track) => t.artists[0]?.id ?? t.id;
const recentlyPlayed = (id: string, within = 20 * 3600e3) => Date.now() - (memory.played[id] ?? 0) < within;

const eligible = (t: Track | undefined, allowRecent = false): t is Track => {
  // Long tracks are left out: decoded audio is held in memory, and TIDAL is a 32-bit app
  if (!t || !t.available || t.duration < 80 || t.duration > 480) return false;
  if (!settings.allowExplicit && t.explicit) return false;
  if (blocked.tracks.has(t.id) || t.artists.some((a) => blocked.artists.has(a.id))) return false;
  if (state.feedback?.[t.id]?.v === -1) return false;
  if (VERSION_RE.junk.test(versionText(t))) return false;
  if (!allowRecent && recentlyPlayed(t.id)) return false;
  return true;
};

// How well a song sits with what TrueTaste has measured of your listening (1: nothing known, or no
// TrueTaste). By the song itself: one you keep cutting short counts for less, one you play to the end
// and one you gave a thumbs up for more. By its artist: one whose songs you mostly skip seldom comes up.
// What you ask for by name is never held back by this (`asked`).
let asked = 0;
const songFit = (id: string) => {
  const p = profile;
  if (!p || asked) return 1;
  let f = 1;
  const cut = p.negatives.get(id);
  if (cut) f *= 1 - 0.85 * Math.min(1, cut);
  if (state.feedback?.[id]?.v === 1) f *= 1.5;
  const heard = listensOf(id);
  if (heard && heard.starts >= 3) f *= 0.55 + 0.9 * (heard.whole / heard.starts);
  return f;
};
const artistFit = (t: Track) => {
  const p = profile;
  if (!p || asked) return 1;
  if (t.artists.some((a) => p.dislikedArtists.has(a.id))) return 0.1;
  const rate = p.artistSkipRate.get(leadArtist(t));
  return rate !== undefined && rate > 0.3 ? 1 - 0.75 * ((rate - 0.3) / 0.7) : 1;
};

type Weighted = { id: string; w: number };
const shuffleWeighted = (pool: Weighted[]) => {
  // Efraimidis-Spirakis: one pass weighted sampling without replacement
  return pool
    .filter((p) => p.w > 0)
    .map((p) => ({ id: p.id, k: Math.pow(Math.random(), 1 / p.w) }))
    .sort((a, b) => b.k - a.k)
    .map((p) => p.id);
};

/** n tracks from a weighted pool: no artist twice, nothing played in the last day */
const pick = async (pool: Weighted[], n: number, opts: { sameArtist?: boolean; exclude?: Set<string> } = {}) => {
  const order = shuffleWeighted(pool.filter((p) => !opts.exclude?.has(p.id)).map((p) => ({ id: p.id, w: p.w * songFit(p.id) })));
  const out: Track[] = [];
  const usedArtists = new Set<string>();
  for (let i = 0; i < order.length && out.length < n; i += 12) {
    const batch = order.slice(i, i + 12);
    await ensureTracks(batch);
    for (const id of batch) {
      const t = tracks[id];
      if (!eligible(t)) continue;
      if (!opts.sameArtist && usedArtists.has(leadArtist(t))) continue;
      // (an artist you mostly skip is passed over, the more surely the more you skip them; not in a set that is all theirs)
      if (!opts.sameArtist && Math.random() > artistFit(t)) continue;
      usedArtists.add(leadArtist(t));
      out.push(t);
      if (out.length >= n) break;
    }
  }
  return out;
};

// ------------------ FLOW ------------------
const KEY_INDEX: Record<string, number> = { C: 0, CSHARP: 1, DB: 1, D: 2, DSHARP: 3, EB: 3, E: 4, F: 5, FSHARP: 6, GB: 6, G: 7, GSHARP: 8, AB: 8, A: 9, ASHARP: 10, BB: 10, B: 11 };
export const keyOf = (t: Track): { tonic: number; mode: "major" | "minor" } | undefined => {
  const tonic = KEY_INDEX[(t.key ?? "").toUpperCase().replace(/[^A-Z]/g, "")];
  if (tonic === undefined || !t.keyScale) return undefined;
  return { tonic, mode: /MINOR/i.test(t.keyScale) ? "minor" : "major" };
};
const camelot = (t: Track) => {
  const k = keyOf(t);
  if (!k) return undefined;
  const n = k.mode === "major" ? ((k.tonic * 7) % 12) + 8 : (((k.tonic + 3) * 7) % 12) + 8;
  return { n: ((n - 1) % 12) + 1, major: k.mode === "major" };
};
const stepCost = (a: Track, b: Track) => {
  let cost = 0;
  if (a.bpm && b.bpm) {
    let r = Math.abs(Math.log2(b.bpm / a.bpm));
    r = Math.min(r, Math.abs(r - 1)); // double/half time mixes too
    cost += Math.min(1.5, r * 9); // ~8% apart costs 1
  } else cost += 0.6;
  const ka = camelot(a);
  const kb = camelot(b);
  if (ka && kb) {
    const d = Math.min((ka.n - kb.n + 12) % 12, (kb.n - ka.n + 12) % 12);
    cost += ka.major === kb.major ? (d <= 1 ? 0 : 0.35) : d === 0 ? 0 : 0.35;
  } else cost += 0.15;
  return cost;
};
/** Orders a set so each track mixes into the next: closest tempos and compatible keys */
const flow = (list: Track[], after?: Track) => {
  if (list.length < 3 || list.length > 7) return list;
  let best = list;
  let bestCost = Infinity;
  const permute = (rest: Track[], done: Track[], cost: number) => {
    if (cost >= bestCost) return;
    if (!rest.length) {
      bestCost = cost;
      best = done;
      return;
    }
    rest.forEach((t, i) => {
      const prev = done[done.length - 1] ?? after;
      permute([...rest.slice(0, i), ...rest.slice(i + 1)], [...done, t], cost + (prev ? stepCost(prev, t) * (done.length ? 1 : 0.3) : 0));
    });
  };
  permute(list, [], 0);
  return best;
};

// ------------------ SETS ------------------
const size = () => Math.max(3, Math.min(8, Math.round(settings.setLength)));
const daypart = (h = new Date().getHours()) => (h < 5 ? "late night" : h < 12 ? "morning" : h < 17 ? "afternoon" : h < 22 ? "evening" : "late night");
const seasonOf = (d: Date) => ["winter", "winter", "spring", "spring", "spring", "summer", "summer", "summer", "autumn", "autumn", "autumn", "winter"][d.getMonth()];

/**
 * From a wider pick, the run of n tracks that mixes best: starting from each candidate, keep adding the
 * closest match in tempo and key, and take the smoothest chain. Sets end up coherent enough to blend
 * without every set sounding the same, since the candidates themselves were drawn at random.
 */
const bestChain = (list: Track[], n: number, after?: Track) => {
  if (list.length <= n) return flow(list, after);
  let best: Track[] = list.slice(0, n);
  let bestCost = Infinity;
  for (const start of list) {
    const chain = [start];
    let cost = after ? stepCost(after, start) * 0.3 : 0;
    const rest = new Set(list);
    rest.delete(start);
    while (chain.length < n) {
      let next: Track | undefined;
      let nextCost = Infinity;
      for (const t of rest) {
        const c = stepCost(chain[chain.length - 1], t);
        if (c < nextCost) {
          nextCost = c;
          next = t;
        }
      }
      if (!next) break;
      chain.push(next);
      rest.delete(next);
      cost += nextCost;
    }
    if (chain.length === n && cost < bestCost) {
      bestCost = cost;
      best = chain;
    }
  }
  return flow(best, after);
};

type Builder = () => Promise<Segment | null>;
const make = (kind: Kind, key: string, title: string, list: Track[], facts: Facts, after?: Track): Segment | null =>
  list.length >= Math.min(3, size()) ? { kind, key, title, tracks: bestChain(list, size(), after), facts } : null;
/** How many candidates to draw for a set of size() */
const wide = () => size() * 2 + 2;

let lastTrack: Track | undefined;

const onRepeat: Builder = async () => {
  const p = profile!;
  const pool: Weighted[] = [];
  for (const [id, c] of p.parts) {
    const w = 0.65 * c.now + 0.45 * c.fast;
    if (w > 0.12 && !p.negatives.has(id)) pool.push({ id, w: w * w });
  }
  if (pool.length < 6) return null;
  return make("onRepeat", "onRepeat", "On repeat lately", await pick(pool, wide()), {}, lastTrack);
};

const recentLikes: Builder = async () => {
  const now = Date.now();
  const pool = Object.entries(state.likes)
    .filter(([id, at]) => now - at < 60 * DAY && !((state.unlikes[id] ?? 0) > at))
    .map(([id, at]) => ({ id, w: Math.pow(0.5, (now - at) / (25 * DAY)) + 0.1 }));
  if (pool.length < 5) return null;
  return make("recentLikes", "recentLikes", "Recently liked", await pick(pool, wide()), {}, lastTrack);
};

const throwback: Builder = async () => {
  const now = Date.now();
  const p = profile!;
  // A month from your listening history, at least five months back
  const months = (state.historyMonths ?? []).filter((m) => /MONTHLY/.test(m.type) && now - m.at > 150 * DAY && m.tracks.length >= 8);
  const fresh = months.filter((m) => themeAge(`throwback:${m.id}`) > 5 * DAY);
  const m = (fresh.length ? fresh : months)[Math.floor(Math.random() * (fresh.length || months.length))];
  if (m) {
    const d = new Date(m.at);
    // Favour the ones you haven't been playing lately: that's what makes it a throwback
    const pool = m.tracks.map((id, rank) => ({ id, w: (1 - (0.6 * rank) / m.tracks.length) * (1 - 0.8 * (p.parts.get(id)?.now ?? 0)) }));
    const list = await pick(pool, wide());
    return make("throwback", `throwback:${m.id}`, `Throwback: ${MONTHS[d.getMonth()]} ${d.getFullYear()}`, list, { month: MONTHS[d.getMonth()], year: d.getFullYear(), season: seasonOf(d) }, lastTrack);
  }
  // No history mixes: tracks you liked long ago, grouped by season
  const groups = new Map<string, { ids: string[]; d: Date }>();
  for (const [id, at] of Object.entries(state.likes)) {
    if (now - at < 300 * DAY || at < 1e11) continue;
    const d = new Date(at);
    const key = `${seasonOf(d)} ${d.getMonth() === 11 ? d.getFullYear() + 1 : d.getFullYear()}`;
    const g = groups.get(key) ?? { ids: [], d };
    g.ids.push(id);
    groups.set(key, g);
  }
  const usable = [...groups.entries()].filter(([key, g]) => g.ids.length >= 8 && themeAge(`throwback:${key}`) > 5 * DAY);
  if (!usable.length) return null;
  const [key, g] = usable[Math.floor(Math.random() * usable.length)];
  const list = await pick(
    g.ids.map((id) => ({ id, w: 1 })),
    wide(),
  );
  const year = Number(key.split(" ")[1]);
  return make("throwback", `throwback:${key}`, `Throwback: ${key}`, list, { season: key.split(" ")[0], year }, lastTrack);
};

const taste: Builder = async () => {
  const named = clusters.filter((c) => c.label && c.members.length >= 6);
  if (!named.length) return null;
  // (one you have been playing more of lately, by TrueTaste's reckoning, comes up more often; one you have cooled on, less)
  const trend = (label: string) => {
    const found = trueTaste ? state.lastRun?.clusters?.find((x) => x.label.split(" / ").includes(label)) : undefined;
    return Math.max(0.5, Math.min(1.8, 1 + 3 * (found?.trend ?? 0)));
  };
  const options = named.map((c) => ({ c, w: Math.pow(c.weight, 0.6) * trend(c.label) * (themeAge(`taste:${c.label}`) < 4 * 3600e3 ? 0.05 : 1) }));
  const total = options.reduce((s, o) => s + o.w, 0);
  let r = Math.random() * total;
  const c = (options.find((o) => (r -= o.w) <= 0) ?? options[0]).c;
  const list = await pick(
    c.members.map((m) => ({ id: m.id, w: m.w })),
    wide(),
  );
  return make("taste", `taste:${c.label}`, `Your ${c.label} side`, list, { genre: c.label }, lastTrack);
};

const forgotten: Builder = async () => {
  const p = profile!;
  const now = Date.now();
  const lastHeard = new Map<string, number>();
  for (const e of state.events) lastHeard.set(e.id, Math.max(lastHeard.get(e.id) ?? 0, e.t));
  const pool: Weighted[] = [];
  for (const [id, c] of p.parts) {
    if (c.slow + c.lib < 0.35 || c.fast > 0.08 || c.now > 0.02 || p.negatives.has(id)) continue;
    if (now - (lastHeard.get(id) ?? 0) < 45 * DAY || now - (state.recentTracks[id] ?? 0) < 45 * DAY) continue;
    pool.push({ id, w: c.slow + 0.5 * c.lib });
  }
  if (pool.length < 10) return null;
  return make("forgotten", "forgotten", "Lost favourites", await pick(pool, wide()), {}, lastTrack);
};

const artistSpotlight: Builder = async () => {
  const p = profile!;
  const top = [...p.artistAffinity.entries()]
    .filter(([a]) => !p.dislikedArtists.has(a) && !blocked.artists.has(a) && artists[a]?.name && themeAge(`artist:${a}`) > 3 * DAY)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 14);
  if (!top.length) return null;
  const [artistId] = top[Math.floor(Math.pow(Math.random(), 1.6) * top.length)];
  const name = artists[artistId].name;
  const loved: Weighted[] = [];
  for (const [id, w] of p.seeds) if (tracks[id]?.artists.some((a) => a.id === artistId)) loved.push({ id, w });
  const topTracks = await api.artistTopTracks(artistId, 12).catch(() => [] as string[]);
  const unheard = topTracks.filter((id) => !p.known.has(id)).map((id, i) => ({ id, w: 1 / (1 + i / 4) }));
  const n = size();
  const newOnes = await pick(unheard, Math.min(2, Math.max(1, Math.round(n * 0.3))), { sameArtist: true });
  const used = new Set(newOnes.map((t) => t.id));
  const familiar = await pick(loved.length >= 2 ? loved : topTracks.map((id, i) => ({ id, w: 1 / (1 + i / 4) })), n - newOnes.length, { sameArtist: true, exclude: used });
  // Same song under another release shouldn't appear twice
  const seen = new Set<string>();
  const list = [...familiar, ...newOnes].filter((t) => {
    const k = t.title.toLowerCase().replace(/\(.*?\)/g, "").trim();
    return seen.has(k) ? false : (seen.add(k), true);
  });
  return make("artist", `artist:${artistId}`, `Spotlight: ${name}`, list, { artist: name }, lastTrack);
};

const MOODS: Record<string, { tags: string[]; title: string; mood: string; bpm?: [number, number] }> = {
  morning: { tags: ["mellow", "acoustic", "chill", "dreamy", "warm"], title: "Easing into the day", mood: "something easy" },
  afternoon: { tags: ["upbeat", "groovy", "happy", "energetic"], title: "Afternoon energy", mood: "something with a bit of energy" },
  evening: { tags: ["groovy", "romantic", "atmospheric", "chill"], title: "Evening mood", mood: "something for the evening" },
  "late night": { tags: ["atmospheric", "dark", "hypnotic", "dreamy", "chill"], title: "Late night", mood: "late night music" },
};
const vibeVector = (words: string[]) => {
  let out: Float32Array | null = null;
  for (const w of words) {
    const v = tagVector(w);
    if (!v) continue;
    normalize(v);
    out ??= new Float32Array(v.length);
    for (let i = 0; i < v.length; i++) out[i] += v[i];
  }
  return out && normalize(out);
};
/** Tracks you like, ranked by how well they fit a vibe (relative to your library's average, so it isn't just your biggest genre) */
const byVibe = (qv: Float32Array, ids: Iterable<string>) => {
  const scored: { id: string; s: number }[] = [];
  let mean = 0;
  for (const id of ids) {
    const v = vectorOf(id);
    if (!v) continue;
    const s = dot(v, qv);
    mean += s;
    scored.push({ id, s });
  }
  mean /= Math.max(1, scored.length);
  return scored.map((x) => ({ id: x.id, s: x.s - mean })).sort((a, b) => b.s - a.s);
};

const moodSet: Builder = async () => {
  const part = daypart();
  const m = MOODS[part];
  const qv = vibeVector(m.tags);
  if (!qv || themeAge(`mood:${part}`) < 3 * 3600e3) return null;
  const ranked = byVibe(qv, profile!.seeds.keys());
  if (ranked.length < 30) return null;
  const pool = ranked.slice(0, Math.max(20, Math.round(ranked.length * 0.15))).map((x, i) => ({ id: x.id, w: 1 / (1 + i / 15) }));
  return make("mood", `mood:${part}`, m.title, await pick(pool, wide()), { daypart: part, mood: m.mood }, lastTrack);
};

// New music: gathered once in a while from several places, then ranked against your taste
type Found = Weighted & { /** where it was found (the names TrueTaste's ranker knows its sources by) */ sources: Set<string> };
let discoveryPool: { at: number; ids: Found[] } | undefined;
const gatherDiscovery = async () => {
  if (discoveryPool && Date.now() - discoveryPool.at < 2 * 3600e3 && discoveryPool.ids.length > 10) return discoveryPool.ids;
  const p = profile!;
  const found = new Map<string, Found>();
  const add = (id: string, w: number, source: string) => {
    if (p.known.has(id)) return;
    const f = found.get(id) ?? { id, w: 0, sources: new Set<string>() };
    f.w += w;
    f.sources.add(source);
    found.set(id, f);
  };
  // TrueTaste's own picks for today come first: they're already ranked for you
  if (state.playlistId) for (const t of await api.playlistTracks(state.playlistId, 100).catch(() => [])) add(t.id, 2, "truetaste");
  const mixes = await api.myMixes().catch(() => [] as api.MixRef[]);
  for (const mix of mixes) {
    const w = /DISCOVERY/.test(mix.mixType) ? 1.2 : /NEW_RELEASE/.test(mix.mixType) ? 1 : 0;
    if (!w) continue;
    const source = /DISCOVERY/.test(mix.mixType) ? "tidal-dd" : "tidal-newrel";
    (await api.mixItems(mix.id).catch(() => [] as string[])).forEach((id, i) => add(id, w / (1 + i / 30), source));
  }
  const seeds = shuffleWeighted([...p.parts.entries()].map(([id, c]) => ({ id, w: c.now + c.fast + 0.2 * c.slow }))).slice(0, 3);
  for (const s of seeds) (await api.similarTracks(s).catch(() => [] as string[])).forEach((id, i) => add(id, 0.9 / (1 + i / 12), `similar:${s}`));
  const ids = [...found.values()];
  discoveryPool = { at: Date.now(), ids };
  return ids;
};
const discovery: Builder = async () => {
  const pool = await gatherDiscovery();
  if (pool.length < 5) return null;
  const p = profile!;
  // Drop artists you skip or 👎, then let the pool's own ranking decide
  const candidates = shuffleWeighted(pool).slice(0, 40);
  await ensureTracks(candidates);
  const ok = candidates.filter((id) => {
    const t = tracks[id];
    if (!eligible(t) || t.ai) return false;
    if (t.artists.some((a) => p.dislikedArtists.has(a.id) || (p.artistSkipRate.get(a.id) ?? 0) >= 0.75)) return false;
    // (a kind of version you never play: live, acoustic, sped up...)
    const v = versionText(t);
    if ((VERSION_RE.live.test(v) && p.versionTaste.live < 0.02) || (VERSION_RE.acoustic.test(v) && p.versionTaste.acoustic < 0.02) || (VERSION_RE.altered.test(v) && p.versionTaste.altered < 0.02)) return false;
    return true;
  });
  // With TrueTaste there: ranked by its model, the one it has trained on how its own picks went with you
  // (how close a song is to what you love and how far from what you skip, the artist, the tempo and
  // how well known you like your music, each counted the way your listening has taught it to count them)
  let weighted: Weighted[] = ok.map((id, i) => ({ id, w: 1 / (1 + i / 10) }));
  let byTrueTaste = false;
  if (trueTaste && lovedPoints.length >= 20) {
    try {
      const where = new Map(pool.map((f) => [f.id, f]));
      const cands: Candidate[] = ok.map((id) => ({ t: tracks[id], vec: vectorOf(id), graph: where.get(id)?.w ?? 0, sources: where.get(id)?.sources ?? new Set<string>() }));
      scoreCandidates(cands, p, lovedPoints, skippedPoints, clusters, Math.max(0, Math.min(1, settings.discovery / 100)));
      const ranked = cands.filter((c) => Number.isFinite(c.score)).sort((a, b) => b.score! - a.score!);
      if (ranked.length >= 5) {
        weighted = ranked.map((c) => ({ id: c.t.id, w: c.score! * c.score! + 0.002 }));
        byTrueTaste = (state.trainedExamples ?? 0) >= 10;
        log(`New music ranked by TrueTaste's model (trained on ${state.trainedExamples ?? 0} of its picks): ${ranked.slice(0, 4).map((c) => `${c.t.artists[0]?.name} - ${c.t.title} ${(100 * c.score!).toFixed(0)}%`).join(", ")}; last: ${(100 * ranked[ranked.length - 1].score!).toFixed(0)}%`);
      }
    } catch (err) {
      warn("Couldn't rank the new music with TrueTaste's model", err);
    }
  }
  const list = await pick(weighted, wide());
  return make("discovery", "discovery", "New for you", list, byTrueTaste ? { byTrueTaste } : {}, lastTrack);
};

let dailyMixes: { title: string; ids: string[] }[] | undefined;
const dailyMix: Builder = async () => {
  if (!dailyMixes) {
    dailyMixes = [];
    for (const mix of (await api.myMixes().catch(() => [] as api.MixRef[])).filter((m) => /DAILY_MIX/.test(m.mixType)).slice(0, 6)) {
      const ids = await api.mixItems(mix.id).catch(() => [] as string[]);
      if (ids.length >= 8) dailyMixes.push({ title: mix.title ?? "your mix", ids });
    }
  }
  const options = dailyMixes.filter((m) => themeAge(`mix:${m.title}`) > 6 * 3600e3);
  const m = options[Math.floor(Math.random() * options.length)];
  if (!m) return null;
  const list = await pick(
    m.ids.map((id, i) => ({ id, w: 1 / (1 + i / 40) })),
    wide(),
  );
  return make("dailyMix", `mix:${m.title}`, m.title, list, {}, lastTrack);
};

// What you actually play at this hour on this kind of day (a working day or the weekend), going by the
// listens TrueTaste has measured over the last half year: the nearer the hour and the more of a song
// you played, the more it counts
const usual: Builder = () => usualSet();
/** `asked`: you asked for it, so it comes even if it came not long ago */
const usualSet = async (asked = false): Promise<Segment | null> => {
  if (!trueTaste) return null;
  const now = new Date();
  const hour = now.getHours() + now.getMinutes() / 60;
  const weekend = now.getDay() === 0 || now.getDay() === 6;
  const key = `usual:${weekend ? "weekend" : "week"}:${Math.floor(hour / 3)}`;
  if (!asked && themeAge(key) < 6 * 3600e3) return null;
  const since = now.getTime() - 180 * DAY;
  const played = new Map<string, number>();
  for (const e of state.events) {
    if (e.t < since || e.kind === "skip") continue;
    const d = new Date(e.t);
    if ((d.getDay() === 0 || d.getDay() === 6) !== weekend) continue;
    const apart = Math.abs(d.getHours() + d.getMinutes() / 60 - hour);
    const hours = Math.min(apart, 24 - apart);
    if (hours > 2) continue;
    played.set(e.id, (played.get(e.id) ?? 0) + Math.min(1, e.ratio) * (1 - hours / 3));
  }
  if (played.size < 25) return null;
  const part = daypart();
  const list = await pick(
    [...played.entries()].map(([id, w]) => ({ id, w })),
    wide(),
  );
  return make("usual", key, `Your ${weekend ? "weekend" : "weekday"} ${part} usual`, list, { daypart: part, weekend }, lastTrack);
};

type Themed = Exclude<Kind, "request" | "more">;
const BUILDERS: Record<Themed, Builder> = { onRepeat, recentLikes, throwback, taste, discovery, artist: artistSpotlight, forgotten, mood: moodSet, dailyMix, usual };

/**
 * The next set. Opens with what you've been playing lately, then moves between your past, your genres,
 * artists and new music, never the same kind twice in a row.
 */
export const nextSegment = async (history: Segment[], avoidKind?: Kind): Promise<Segment> => {
  await initBrain();
  lastTrack = history[history.length - 1]?.tracks.at(-1);
  const last = history[history.length - 1]?.kind;
  const recentKinds = history.slice(-3).map((s) => s.kind);
  const d = Math.max(0, Math.min(1, settings.discovery / 100));
  const weights: Record<Themed, number> = {
    onRepeat: 1.1,
    recentLikes: 0.7,
    throwback: 1.2,
    taste: 1.3,
    forgotten: 0.8,
    artist: 0.8,
    mood: 0.7,
    discovery: 0.4 + 3.2 * d,
    dailyMix: 0.25 + 0.5 * d,
    usual: 1,
  };
  // While your taste is on the move (TrueTaste measures how far what you play now is from what you
  // played before), the sets about now count for more and those about the past for less
  const drift = trueTaste ? Math.max(0, Math.min(1, state.lastRun?.drift ?? 0)) : 0;
  if (drift > 0.05) {
    weights.onRepeat *= 1 + 0.8 * drift;
    weights.recentLikes *= 1 + 0.6 * drift;
    weights.throwback *= 1 - 0.5 * drift;
    weights.forgotten *= 1 - 0.5 * drift;
  }
  let order: Themed[];
  if (!history.length) order = ["onRepeat", "recentLikes", "taste", "mood", "dailyMix", "discovery", "throwback", "artist", "forgotten", "usual"];
  else {
    const pool = (Object.keys(weights) as Themed[]).map((k) => ({ id: k, w: weights[k] * (k === last || k === avoidKind ? 0 : recentKinds.includes(k) ? 0.35 : 1) }));
    order = shuffleWeighted(pool) as Themed[];
    // Whatever was excluded is still better than nothing
    for (const k of Object.keys(weights) as Themed[]) if (!order.includes(k)) order.push(k);
  }
  for (const kind of order) {
    try {
      const seg = await BUILDERS[kind]();
      if (seg) {
        rememberTheme(seg.key);
        log(`Next set: ${seg.title} [${seg.tracks.map((t) => `${t.artists[0]?.name} - ${t.title}${t.bpm ? ` (${Math.round(t.bpm)})` : ""}`).join(" | ")}]`);
        return seg;
      }
    } catch (err) {
      if (api.isAbort(err)) throw err;
      warn(`Couldn't build a "${kind}" set`, err);
    }
  }
  throw new Error("Couldn't find anything to play. Like a few tracks or listen for a while first, then try again");
};

// ------------------ UNDERSTANDING REQUESTS ------------------
// "Brazilian funk", "kawaii music", "something for a rainy Sunday": knowing what those mean takes a
// language model that knows the catalogue. TIDAL has one: its own AI playlist generator, which fills a
// playlist from a prompt. For each request the DJ makes a temporary unlisted playlist, lets TIDAL fill
// it, reads the tracks and deletes it again. Search and tags were tried first and get these wrong far
// too often.
const OPENAPI = "https://openapi.tidal.com/v2/";
const jsonApi = async () => ({ ...(await window.luna.lib!.TidalApi.getAuthHeaders()), "Content-Type": "application/vnd.api+json", accept: "application/vnd.api+json" });
const deletePlaylist = async (id: string) => {
  const res = await fetch(`${OPENAPI}playlists/${id}`, { method: "DELETE", headers: await jsonApi() });
  if (!res.ok && res.status !== 404) throw new Error(`HTTP ${res.status}`);
};

let aiBusy: Promise<unknown> = Promise.resolve();
export type Progress = (stage: string) => void;
/** Tracks TIDAL's playlist AI picks for a prompt, most fitting first, and what it named the result. Takes 15-30 seconds */
const aiTracks = (prompt: string, progress?: Progress): Promise<{ ids: string[]; title?: string }> => {
  const job = aiBusy.then(async () => {
    progress?.("Asking TIDAL's AI");
    const headers = await jsonApi();
    // A temporary playlist left behind by a run that was cut short
    if (memory.scratchPlaylist) {
      await deletePlaylist(memory.scratchPlaylist).catch(() => {});
      memory.scratchPlaylist = undefined;
    }
    const playlist = await api.createPlaylist("DJ request (temporary)", "Made by the DJ plugin to understand a request. It deletes this itself; safe to delete.");
    memory.scratchPlaylist = playlist;
    saveMemory();
    try {
      const res = await fetch(`${OPENAPI}playlistGenerations`, {
        method: "POST",
        headers: { ...headers, "Idempotency-Key": crypto.randomUUID() },
        body: JSON.stringify({ data: { type: "playlistGenerations", attributes: { prompt }, relationships: { playlist: { data: { id: playlist, type: "playlists" } } } } }),
      });
      if (!res.ok) throw new Error(`TIDAL's playlist AI said HTTP ${res.status}: ${(await res.text().catch(() => "")).slice(0, 160)}`);
      const id = (await res.json())?.data?.id;
      if (!id) throw new Error("TIDAL's playlist AI returned nothing");
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 1200));
        const poll = await fetch(`${OPENAPI}playlistGenerations/${id}`, { headers });
        const attrs = poll.ok ? (await poll.json())?.data?.attributes : undefined;
        const status = String(attrs?.status ?? "");
        const pr = attrs?.progress;
        if (pr?.targetTrackCount) progress?.(`TIDAL's AI is picking tracks (${pr.selectedTrackCount ?? 0} of ${pr.targetTrackCount})`);
        else progress?.("TIDAL's AI is thinking");
        if (attrs?.progress?.playlistReady) break;
        if (status && !/OK|PENDING|PROCESSING/.test(status)) throw new Error(`TIDAL's playlist AI: ${status}`);
      }
      progress?.("Reading what it picked");
      // TIDAL names the playlist after what it understood ("Baile Funk Essentials"): the DJ uses that
      const named = await api.v2(`playlists/${playlist}`).catch(() => undefined);
      const data = Array.isArray(named?.data) ? named?.data[0] : named?.data;
      const name = String(data?.attributes?.name ?? "");
      return { ids: (await api.playlistTracks(playlist, 100)).map((t) => t.id), title: name && !/^DJ request/.test(name) ? name : undefined };
    } finally {
      await deletePlaylist(playlist)
        .then(() => {
          memory.scratchPlaylist = undefined;
          saveMemory();
        })
        .catch((err) => warn("Couldn't delete the temporary request playlist", err));
    }
  });
  aiBusy = job.catch(() => {});
  return job;
};

// ------------------ STAYING WITH A SOUND ------------------
const nearestLabel = (vec: Float32Array | null) => {
  if (!vec) return "";
  let best = "";
  let bestSim = 0.45;
  for (const c of clusters) {
    const s = dot(c.centroid, vec);
    if (c.label && s > bestSim) {
      bestSim = s;
      best = c.label;
    }
  }
  return best;
};

/** The sound of one track (the one playing when the DJ was started) */
export const anchorFromTrack = async (id: string): Promise<Anchor> => {
  await initBrain();
  await ensureTracks([id]);
  const vec = vectorOf(id);
  const t = tracks[id];
  return { label: nearestLabel(vec) || t?.genres[0]?.toLowerCase() || "", vec, seedId: id };
};

/** The sound of a set (after "switch it up" or a request, the DJ stays with what it moved to) */
export const anchorFromSegment = (seg: Segment): Anchor => {
  if (seg.anchor) return seg.anchor;
  let sum: Float32Array | null = null;
  for (const t of seg.tracks) {
    const v = vectorOf(t.id);
    if (!v) continue;
    sum ??= new Float32Array(v.length);
    for (let i = 0; i < v.length; i++) sum[i] += v[i];
  }
  const vec = sum && normalize(sum);
  const f = seg.facts;
  const label = f.genre ?? (seg.kind === "request" ? (f.matched === "artist" ? "" : f.mood) : undefined) ?? nearestLabel(vec);
  return { label: label || "", vec, seedId: seg.tracks[seg.tracks.length - 1]?.id };
};

/**
 * What a set that continues a sound is called. The sound the session is staying with never changes, so
 * naming every set after it gave "More house" for hours. A set is named after what's actually in it: its
 * own sub-genre when TIDAL's genres for its songs say so, and when that's the same as last time, whatever else is
 * true of it (its decade, that it's new to you, that it's faster or slower than the last one).
 */
const nameSet = (list: Track[], anchor: Anchor, history: Segment[]) => {
  const tags = labelFor(new Map(list.map((t) => [t.id, 1]))).split(" / ").filter(Boolean);
  const sound = tags[0] || anchor.label || "";
  if (!sound) return { title: "More like this", sound: undefined };
  const cap = (v: string) => v.charAt(0).toUpperCase() + v.slice(1);
  const second = tags[1] && tags[1] !== sound && !tags[1].includes(sound) && !sound.includes(tags[1]) ? tags[1] : undefined;
  const prev = history[history.length - 1];
  const tempo = (ts: Track[]) => {
    const v = ts.map((t) => t.bpm).filter((x): x is number => !!x);
    return v.length >= 2 ? v.reduce((x, y) => x + y, 0) / v.length : 0;
  };
  const years = list.map((t) => Number(t.album?.releaseDate?.slice(0, 4))).filter((y) => y > 1900);
  const decades = new Map<number, number>();
  for (const y of years) decades.set(Math.floor(y / 10) * 10, (decades.get(Math.floor(y / 10) * 10) ?? 0) + 1);
  const [decade, inDecade] = [...decades.entries()].sort((x, y) => y[1] - x[1])[0] ?? [0, 0];
  const fresh = profile ? list.filter((t) => !profile!.known.has(t.id)).length : 0;
  const now = tempo(list);
  const before = prev ? tempo(prev.tracks) : 0;

  const options: string[] = [];
  // A different sound from the last set: its name says it all
  if (sound !== prev?.facts.genre) options.push(second ? `${cap(sound)} and ${second}` : cap(sound));
  if (decade && decade <= 2010 && years.length >= 3 && inDecade >= years.length * 0.7) options.push(`${decade >= 2000 ? decade : String(decade).slice(2)}s ${sound}`);
  if (list.length >= 3 && fresh >= list.length * 0.7) options.push(`${cap(sound)} you haven't heard`);
  if (now && before && now - before >= 3) options.push(`${cap(sound)}, picking up the pace`);
  if (now && before && before - now >= 3) options.push(`${cap(sound)}, easing off`);
  if (second) options.push(`${cap(sound)} and ${second}`);
  options.push(`More ${sound}`, `Staying with ${sound}`, `Deeper into ${sound}`);
  const used = new Set(history.slice(-3).map((h) => h.title));
  return { title: options.find((o) => !used.has(o)) ?? options[0], sound };
};

/** More of the same sound: mostly music you know that sits close to it, plus some you don't */
export const continueSegment = async (anchor: Anchor, history: Segment[]): Promise<Segment> => {
  // (more of what was asked for is still what was asked for)
  if (!anchor.pool) return keepGoing(anchor, history);
  asked++;
  try {
    return await keepGoing(anchor, history);
  } finally {
    asked--;
  }
};
const keepGoing = async (anchor: Anchor, history: Segment[]): Promise<Segment> => {
  await initBrain();
  const p = profile!;
  lastTrack = history[history.length - 1]?.tracks.at(-1);
  const n = size();
  const newCount = Math.min(n, Math.round(n * Math.max(0, Math.min(1, settings.discovery / 100))));
  const seedId = lastTrack?.id ?? anchor.seedId;
  const sim = (id: string) => {
    const v = anchor.vec && vectorOf(id);
    return v ? dot(v, anchor.vec!) : 0;
  };

  // Staying with a request: more of what TIDAL's playlist AI gave for it, asking again when it runs low
  if (anchor.pool) {
    const unplayed = () => anchor.pool!.filter((id) => !recentlyPlayed(id) && !history.some((h) => h.tracks.some((t) => t.id === id)));
    if (unplayed().length < n + 2 && anchor.prompt) {
      const more = await aiTracks(`${anchor.prompt} (more like that, different songs)`).catch((err) => (warn("Couldn't ask TIDAL's playlist AI for more", err), { ids: [] as string[] }));
      anchor.pool = [...new Set([...anchor.pool, ...more.ids])];
    }
    let list = await pick(
      unplayed().map((id, i) => ({ id, w: 1 / (1 + i / 20) })),
      wide(),
    );
    // Nothing left of it: what TIDAL's listeners play next to the last track
    if (list.length < 3 && seedId) {
      const ids = (await api.trackMixItems(seedId).catch(() => [] as string[])).slice(0, 60);
      list = await pick(
        ids.map((id, i) => ({ id, w: 1 / (1 + i / 15) })),
        wide(),
      );
    }
    if (list.length < 2) throw new Error("nothing left for this request");
    const chosen = bestChain(list, n, lastTrack);
    const named = nameSet(chosen, anchor, history);
    const seg: Segment = { kind: "more", key: `more:${anchor.label}`, title: named.title, tracks: chosen, facts: { genre: named.sound }, anchor };
    log(`Next set: ${seg.title} [${seg.tracks.map((t) => `${t.artists[0]?.name} - ${t.title}${t.bpm ? ` (${Math.round(t.bpm)})` : ""}`).join(" | ")}]`);
    return seg;
  }

  let familiar: Track[] = [];
  if (anchor.vec && n - newCount > 0) {
    const ranked: { id: string; s: number }[] = [];
    for (const id of p.seeds.keys()) {
      const s = sim(id);
      if (s > 0.55) ranked.push({ id, s });
    }
    ranked.sort((a, b) => b.s - a.s);
    familiar = await pick(
      ranked.slice(0, 150).map((x, i) => ({ id: x.id, w: (p.seeds.get(x.id) ?? 0.1) + 1 / (1 + i / 30) })),
      (n - newCount) * 2 + 2,
    );
  }
  // What TIDAL's listeners play next to this: fills the "new" share, and everything when your library has nothing close
  const wantNew = Math.max(newCount, n - familiar.length);
  let fresh: Track[] = [];
  if (wantNew > 0 && seedId) {
    const ids = [...(await api.similarTracks(seedId).catch(() => [] as string[])), ...(await api.trackMixItems(seedId).catch(() => [] as string[])).slice(0, 50)];
    const pool = [...new Set(ids)].filter((id) => !p.known.has(id) || familiar.length === 0).map((id, i) => ({ id, w: 1 / (1 + i / 15) }));
    fresh = (await pick(pool, wantNew + 3, { exclude: new Set(familiar.map((t) => t.id)) })).filter((t) => !t.ai);
    // Keep the ones closest to the sound, when they can be placed
    if (anchor.vec) fresh.sort((a, b) => sim(b.id) - sim(a.id));
    fresh = fresh.slice(0, wantNew);
  }
  const list = [...bestChain(familiar, Math.max(0, n - fresh.length), lastTrack), ...fresh];
  if (list.length < 2) throw new Error("nothing close to this sound");
  const ordered = flow(list, lastTrack);
  const named = nameSet(ordered, anchor, history);
  const seg: Segment = { kind: "more", key: `more:${anchor.label}`, title: named.title, tracks: ordered, facts: { genre: named.sound }, anchor };
  log(`Next set: ${seg.title} [${seg.tracks.map((t) => `${t.artists[0]?.name} - ${t.title}${t.bpm ? ` (${Math.round(t.bpm)})` : ""}`).join(" | ")}]`);
  return seg;
};

// ------------------ MASHUPS ------------------
type MusicKey = { tonic: number; mode: "major" | "minor" };
const camelotOf = (k: MusicKey) => {
  const n = k.mode === "major" ? ((k.tonic * 7) % 12) + 8 : (((k.tonic + 3) * 7) % 12) + 8;
  return { n: ((n - 1) % 12) + 1, major: k.mode === "major" };
};
const baseTitle = (t: Track) =>
  api.normName(
    t.title
      .replace(/\s*[([].*$/, "")
      .replace(/\s+-\s+.*$/, ""),
  );

/** How far a song would have to be moved to go with another: its singer `semitones` up or down, and the song itself played `speed` times as fast */
type MashMove = { semitones: number; speed: number; /** how much is done to it (0: nothing) */ cost: number; /** its singer is moved in pitch, on its own */ voice?: boolean };
/**
 * The furthest a song the DJ picks for a mashup is moved: it is played up to 6% faster or slower (a record
 * player's range: nothing is cut out of it and nothing repeated, it sounds like itself), and the singer
 * that rides on the other song's band is moved up to two semitones into that band's key, alone (see the
 * ways in mashMatch in mixer.page.js)
 */
const MASH_SEMITONES = 2;
const MASH_SPEED = 0.06;
/**
 * How `t` could be brought to `bpm` and into one of `keys` (the same key or its relative), with the least
 * done to it: played at that tempo, and its singer moved by however many semitones the keys are apart. A
 * tempo twice or half as fast counts as the same beat: TIDAL has drum and bass at 87 as often as at 174,
 * and a voice at half the beat sits on it just as well. Without a key to go by (TIDAL has none for it, or
 * for the song that is playing), only the tempo counts.
 * (Before, a song was brought into key by its speed, 6% of tempo a semitone, and had to come within 1.2%
 * of the tempo that way: of the songs around a house record at 126, that left the ones at 125 to 127 in
 * its own key.)
 */
const mashMove = (t: Track, bpm: number, keys: MusicKey[]): (MashMove & { keyed: boolean }) | undefined => {
  if (!t.bpm) return undefined;
  let speed = bpm / t.bpm;
  while (speed > Math.SQRT2) speed /= 2;
  while (speed < Math.SQRT1_2) speed *= 2;
  // (TIDAL's tempos are whole numbers: half a beat a minute either way is within what it says)
  const off = Math.max(0, Math.abs(speed - 1) - 0.5 / t.bpm);
  if (off > MASH_SPEED) return undefined;
  const kb = keyOf(t);
  const mine = keys.map(camelotOf);
  const keyed = !!kb && mine.length > 0;
  let best: (MashMove & { keyed: boolean }) | undefined;
  for (let k = -MASH_SEMITONES; k <= MASH_SEMITONES; k++) {
    if (!keyed && k) continue;
    if (keyed) {
      const c = camelotOf({ tonic: (((kb!.tonic + k) % 12) + 12) % 12, mode: kb!.mode });
      if (!mine.some((m) => m.n === c.n)) continue;
    }
    const cost = 2.5 * off + 0.2 * Math.abs(k);
    if (!best || cost < best.cost) best = { semitones: k, speed, keyed, cost, voice: k !== 0 };
  }
  return best;
};

/**
 * Songs that could be mashed up with `a`: the same vibe (what TIDAL's listeners play next to it and
 * next to the songs closest to it, and your own music that sits close to it), at a tempo and in a key
 * from which they can be brought to this one's (see mashMove). Best first: the ones that need the least
 * done to them, and are closest to it. This goes by what TIDAL says about each track; whether two
 * really fit is then measured on the audio.
 *   bpm: a's tempo as measured; keys: a's key as TIDAL has it and as measured (either will do)
 * (It used to take only songs within 1% of the tempo and in the very same key: of a hundred songs
 * around a pop song, that left two, one, or none.)
 */
/**
 * The songs TIDAL plays next to `a` (and next to the three closest to it), with their details read: what a mashup of
 * it is looked for among. Asking TIDAL for all that takes a quarter of a minute, so it is done while the song plays
 * (see warmMashup), not when a mashup is asked for. The last few songs' are kept.
 */
const pools = new Map<string, Promise<Map<string, number>>>();
const poolFor = (a: Track) => {
  let job = pools.get(a.id);
  if (job) return job;
  job = (async () => {
    const pool = new Map<string, number>();
    const add = (id: string, w: number) => id !== a.id && pool.set(id, Math.max(pool.get(id) ?? 0, w));
    const [similar, radio] = await Promise.all([api.similarTracks(a.id).catch(() => [] as string[]), api.trackMixItems(a.id).catch(() => [] as string[])]);
    similar.forEach((id, i) => add(id, 1 / (1 + i / 20)));
    radio.forEach((id, i) => add(id, 0.9 / (1 + i / 40)));
    // ...and one step further out: what is played next to the three closest to it
    const further = await Promise.all(similar.slice(0, 3).map((id) => api.similarTracks(id).catch(() => [] as string[])));
    for (const list of further) list.forEach((id, i) => add(id, 0.6 / (1 + i / 20)));
    await ensureTracks([...pool.keys()]);
    return pool;
  })();
  pools.set(a.id, job);
  // (one that failed is asked for again next time)
  job.catch(() => pools.get(a.id) === job && pools.delete(a.id));
  while (pools.size > 6) pools.delete(pools.keys().next().value!);
  return job;
};
/** Gets what a mashup of `a` is looked for among ready ahead, so that asking for one starts with the audio (see poolFor) */
export const warmMashup = (a: Track) => {
  void initBrain()
    .then(() => poolFor(a))
    .catch(() => {});
};

export const mashupCandidates = async (a: Track, bpm: number, keys: MusicKey[]): Promise<Track[]> => {
  await initBrain();
  const p = profile!;
  const pool = new Map(await poolFor(a));
  const add = (id: string, w: number) => id !== a.id && pool.set(id, Math.max(pool.get(id) ?? 0, w));
  // Your own music that can be brought to this tempo, as far as its details are known
  const va = vectorOf(a.id);
  if (va) {
    for (const id of p.seeds.keys()) {
      const t = tracks[id];
      if (!t || !mashMove(t, bpm, [])) continue;
      const v = vectorOf(id);
      const sim = v ? dot(v, va) : 0;
      if (sim > 0.4) add(id, 0.3 + 0.5 * sim);
    }
  }
  const title = baseTitle(a);
  const scored: { t: Track; s: number; move: MashMove }[] = [];
  for (const [id, source] of pool) {
    const t = tracks[id];
    if (!eligible(t, true) || t.ai || recentlyPlayed(id, 30 * 60e3)) continue;
    // (Another version of the same song is no mashup)
    if (baseTitle(t) === title && t.artists.some((x) => a.artists.some((y) => y.id === x.id))) continue;
    const move = mashMove(t, bpm, keys);
    if (!move) continue;
    const v = va && vectorOf(id);
    const sim = v ? Math.max(0, dot(v, va!)) : 0.3;
    const liked = p.seeds.has(id) ? 0.15 : 0;
    // (a key that is known to fit counts for more than one that is only hoped for)
    const ease = Math.max(0, 1 - move.cost);
    scored.push({ t, s: (move.keyed ? 1 : 0.5) * (0.5 * source + 0.5 * sim + liked) * (0.4 + 0.6 * ease), move });
  }
  scored.sort((x, y) => y.s - x.s);
  const out: Track[] = [];
  const moves: MashMove[] = [];
  const perArtist = new Map<string, number>();
  for (const { t, move } of scored) {
    const artist = leadArtist(t);
    if ((perArtist.get(artist) ?? 0) >= 2) continue;
    perArtist.set(artist, (perArtist.get(artist) ?? 0) + 1);
    out.push(t);
    moves.push(move);
    if (out.length >= 16) break;
  }
  log(
    `Mashup candidates for ${a.title} (${bpm.toFixed(1)} BPM${keys[0] ? `, ${camelotOf(keys[0]).n}${camelotOf(keys[0]).major ? "B" : "A"}` : ""}): ${
      out.length
        ? out.map((t, i) => `${t.artists[0]?.name} - ${t.title} (${t.bpm}${t.key ? `, ${t.key} ${t.keyScale?.toLowerCase() ?? ""}` : ""}; ${moves[i].semitones > 0 ? "+" : ""}${moves[i].semitones} st${moves[i].voice ? " by its singer" : ""}, played ${((moves[i].speed - 1) * 100).toFixed(1)}%)`).join(" | ")
        : "none"
    } [${scored.length} of ${pool.size} within reach]`,
  );
  return out;
};

type SearchedTrack = { id: number; title?: string; version?: string | null; popularity?: number; duration?: number; streamReady?: boolean; allowStreaming?: boolean; artists?: { name: string }[] };
/** What TIDAL's search finds for a request as it was typed and without what asks for it, and what your own music has by that name */
const searchSongs = async (text: string): Promise<FoundSong[]> => {
  const { names } = readings(text);
  const short = names[1] ?? names[0] ?? text.trim();
  const queries = [...new Set([short, short.replace(/ by /g, " "), names[0] ?? short])];
  const answers = await Promise.all(queries.map((query) => api.v1<{ items?: SearchedTrack[] }>("search/tracks", { query, limit: 20 }).catch(() => undefined)));
  if (answers.every((a) => !a)) throw new Error("TIDAL's search didn't answer");
  const out = new Map<string, FoundSong>();
  const yours = (id: string) => !!profile?.seeds.has(id);
  for (const res of answers)
    for (const t of res?.items ?? []) {
      const id = String(t.id);
      // (Long tracks are left out: decoded audio is held in memory)
      if (out.has(id) || t.streamReady === false || t.allowStreaming === false || !t.title || (t.duration !== undefined && (t.duration < 60 || t.duration > 600))) continue;
      out.set(id, { id, title: t.title, version: t.version ?? undefined, artists: (t.artists ?? []).map((a) => a.name), popularity: t.popularity, yours: yours(id) });
    }
  const said = plain(text);
  for (const id of profile?.seeds.keys() ?? []) {
    const t = tracks[id];
    if (!t?.available || out.has(id) || t.duration < 60 || t.duration > 600 || !said.includes(bare(t.title))) continue;
    out.set(id, { id, title: t.title, version: t.version, artists: t.artists.map((a) => a.name), popularity: t.popularity === undefined ? undefined : t.popularity * 100, yours: true });
  }
  return [...out.values()];
};
/** The first of these that can be played */
const playable = async (ids: string[]) => {
  for (let i = 0; i < ids.length; i += 8) {
    const some = ids.slice(i, i + 8);
    await ensureTracks(some);
    const t = some.map((id) => tracks[id]).find((x) => x?.available && x.duration >= 60 && x.duration <= 600);
    if (t) return t;
  }
};

/** A song named by the user: the one by that name, or else the best match TIDAL's search has for it */
export const findTrack = async (query: string, not?: string): Promise<Track | undefined> => {
  const found = (await searchSongs(query)).filter((f) => f.id !== not);
  return playable([...new Set([...matches(query, found).map((m) => m.found.id), ...found.map((f) => f.id)])]);
};

// ------------------ REQUESTS ------------------
let genreNames: Set<string> | undefined;
/** A real genre name ("drum and bass", "breakcore"), as opposed to an artist who happens to be called that */
const isGenre = (text: string) => (genreNames ??= new Set(genreList.split("\n").map(normTag))).has(normTag(text));

const STOP_WORDS = new Set("a an the some any play put on me my i im want wanna need give us can you could please dj hey ok okay to for of and with something stuff music songs song tracks track tunes like more make it lets let s now just really bit little listen hear feel feeling in mood vibe vibes playlist kind".split(" "));
const UP = /\b(upbeat|energy|energetic|hype|hyped|faster|pump|pumped|dance|dancing|party|workout|gym|run|running|banger|bangers|loud|harder)\b/;
const DOWN = /\b(chill|calm|calmer|relax|relaxing|slow|slower|mellow|quiet|quieter|sleep|sleepy|study|studying|focus|rainy|soft|softer|gentle|wind down|unwind)\b/;

const searchPlaylists = async (query: string) => {
  const res = await api.v1<{ items?: { uuid: string; title: string; numberOfTracks?: number }[] }>("search/playlists", { query, limit: 6 }).catch(() => undefined);
  return (res?.items ?? []).filter((p) => (p.numberOfTracks ?? 0) >= 15);
};

/** A typed request: a command, or a set built around what was asked for */
export const request = async (text: string, current?: Track, progress?: Progress): Promise<Segment | Command | null> => {
  // (what you ask for is what you get: your skipping habits don't hold any of it back)
  asked++;
  try {
    return await answer(text, current, progress);
  } finally {
    asked--;
  }
};
/** The words the genres' names are made of ("deep", "funk") */
let genreWords: Set<string> | undefined;
const isGenreWord = (w: string) => (genreWords ??= new Set(genreList.split("\n").flatMap((g) => plain(g).split(" ")).filter((x) => x.length > 2))).has(w) || isGenre(w);

/**
 * The song a request names, if it names one, and how sure that is ("something new" and "late night" are titles
 * too). TIDAL's playlist AI, which everything else goes to, answers a title with songs that go with it.
 */
const songNamed = async (text: string): Promise<{ track: Track; sure: boolean } | undefined> => {
  const found = matches(text, await searchSongs(text));
  const best = found[0];
  if (!best) return;
  // (most artists' names are a song's too, and the artist is who is meant then)
  let artist: number | undefined;
  if (best.how === "title") {
    const res = await api.v1<{ items?: { name: string; popularity?: number }[] }>("search/artists", { query: best.name, limit: 5 }).catch(() => undefined);
    const by = (res?.items ?? []).filter((a) => plain(a.name) === best.name).map((a) => a.popularity ?? 0);
    if (by.length) artist = Math.max(...by);
  }
  const how = meant(text, best, isGenreWord, artist);
  if (!how) return void log(`"${text.trim()}" is also a song (${best.found.artists[0]} - ${best.found.title}), but not taken for one`);
  // (the same song by the same artist, should this recording of it not play)
  const same = found.filter((m: Named) => m.name === best.name && m.how === best.how);
  const track = await playable([...new Set(same.map((m) => m.found.id))]);
  return track && { track, sure: how === "surely" };
};

/** A set that opens with the song asked for and goes on with what goes with it */
const songSet = async (song: Track, text: string, current?: Track): Promise<Segment> => {
  const n = size();
  const [similar, mix] = await Promise.all([api.similarTracks(song.id).catch(() => [] as string[]), api.trackMixItems(song.id).catch(() => [] as string[])]);
  const ids = [...new Set([...similar, ...mix.slice(0, 40)])];
  const rest = await pick(
    ids.map((id, i) => ({ id, w: 1 / (1 + i / 12) })),
    wide(),
    { exclude: new Set([song.id, ...(current ? [current.id] : [])]) },
  ).catch(() => [] as Track[]);
  // (another version of the song that was asked for isn't what comes after it)
  const others = rest.filter((t) => baseTitle(t) !== baseTitle(song));
  // (it is what is playing: more like it, then)
  if (song.id === current?.id && others.length >= 2) return { kind: "request", key: `request:song:${song.id}`, title: `You asked: ${song.title}`, tracks: bestChain(others, n, song), facts: { query: text.trim(), matched: "radio", artist: song.artists[0]?.name }, anchor: await anchorFromTrack(song.id) };
  return {
    kind: "request",
    key: `request:song:${song.id}`,
    title: `You asked: ${song.title}`,
    tracks: [song, ...bestChain(others, n - 1, song)],
    facts: { query: text.trim(), matched: "song", artist: song.artists[0]?.name },
    anchor: await anchorFromTrack(song.id),
  };
};

const answer = async (text: string, current?: Track, progress?: Progress): Promise<Segment | Command | null> => {
  const q = text.toLowerCase().replace(/[^\p{L}\p{N}' ]+/gu, " ").replace(/\s+/g, " ").trim();
  if (!q) return null;
  // ("stop" by itself, or with what is to stop. "Stop talking" isn't that, and "Bye Bye Bye" is a song)
  const off = /^(stop|quit|exit|bye|goodbye|turn (it |yourself )?off|that'?s (all|enough)|good ?night)\b/;
  if (new RegExp(`${off.source}( (it|now|please|playing|everything|for (now|today|tonight)|thanks|thank you|dj|(the |this )?(dj|music|session)))*$`).test(q)) return { command: "stop" };
  if (/^(skip|next)( (this|it|one|song|track))*$/.test(q) || /\bskip this\b/.test(q)) return { command: "skip" };
  if (/\b(less|stop|no|quit|without|zero)\b.{0,12}\b(talk|talking|chatter|chatting|chat|commentary|speaking|yapping)\b|\b(talk|chat|speak) less\b|\b(shut up|be quiet|just (the )?music)\b/.test(q)) return { command: "quiet" };
  if (/\b(more|start|bring back)\b.{0,12}\b(talk|talking|chatter|commentary)\b|\btalk (to me|more)\b/.test(q)) return { command: "chatty" };

  // (an order needs nothing of your music, and doesn't wait for it)
  await initBrain();
  const p = profile!;
  const n = size();
  const title = `You asked: ${text.trim()}`;
  const done = (list: Track[], facts: Facts): Segment | null => (list.length >= 2 ? { kind: "request", key: `request:${q}`, title, tracks: flow(list, current), facts: { query: text.trim(), ...facts } } : null);

  // A song by its name: that song, now, and on from there
  const named = await songNamed(text).catch((err) => void warn("Couldn't look for a song by that name", err));
  if (named?.sure) {
    log(`Request "${text.trim()}": the song ${named.track.artists[0]?.name} - ${named.track.title}`);
    return songSet(named.track, text, current);
  }
  if (off.test(q)) return { command: "stop" };

  // Things the DJ already knows how to do
  if (/\b(throwback|throwbacks|nostalgi\w*|old (stuff|songs|favou?rites)|back in the day|memory lane)\b/.test(q)) {
    const s = await throwback();
    if (s) return { ...s, facts: { ...s.facts, query: text.trim() } };
  }
  if (/\b(new (music|stuff|songs|releases|tracks)|something new|discover\w*|haven'?t heard|never heard|surprise me|unfamiliar)\b/.test(q)) {
    const s = await discovery();
    if (s) return { ...s, facts: { ...s.facts, query: text.trim() } };
  }
  if (/\b(the|my) usual\b|\bwhat i (usually|normally) (play|listen)/.test(q)) {
    const s = await usualSet(true);
    if (s) return { ...s, facts: { ...s.facts, query: text.trim() } };
  }
  if (/\b(favou?rites?|on repeat|most played|my top|what i('| ha)?ve been (playing|listening))\b/.test(q)) {
    const s = (await onRepeat()) ?? (await recentLikes());
    if (s) return { ...s, facts: { ...s.facts, query: text.trim() } };
  }
  if (current && /\b(more like this|like this (one|song|track)|similar to this|this vibe|keep this)\b/.test(q)) {
    const ids = [...(await api.similarTracks(current.id).catch(() => [] as string[])), ...(await api.trackMixItems(current.id).catch(() => [] as string[])).slice(0, 40)];
    const list = await pick(
      ids.map((id, i) => ({ id, w: 1 / (1 + i / 12) })),
      n,
      { exclude: new Set([current.id]) },
    );
    const s = done(list, { matched: "radio", artist: current.artists[0]?.name });
    if (s) return s;
  }
  // "songs I listened to in 2024"
  const year = /\b(19[5-9]\d|20[0-4]\d)\b/.exec(q);
  if (year && /\b(listened|played|was into|i liked|my)\b/.test(q)) {
    const y = Number(year[1]);
    const ids = new Map<string, number>();
    for (const m of state.historyMonths ?? []) if (new Date(m.at).getFullYear() === y && !/ALLTIME/.test(m.type)) m.tracks.forEach((id, i) => ids.set(id, Math.max(ids.get(id) ?? 0, 1 - (0.6 * i) / m.tracks.length)));
    for (const [id, at] of Object.entries(state.likes)) if (new Date(at).getFullYear() === y) ids.set(id, Math.max(ids.get(id) ?? 0, 0.5));
    const s = done(await pick([...ids.entries()].map(([id, w]) => ({ id, w })), n), { matched: "year", year: y });
    if (s) return s;
  }

  // (a well-known song whose name could be a mood as well: "Calm Down")
  if (named) {
    log(`Request "${text.trim()}": taken for the song ${named.track.artists[0]?.name} - ${named.track.title}`);
    return songSet(named.track, text, current);
  }

  // Everything else goes to TIDAL's playlist AI, which actually knows what "brazilian funk" is
  {
    const label = q
      .replace(/^(hey |ok |okay )?(dj )?(please )?(can you |could you )?((play|put on|i want|i wanna hear|give me|let'?s hear|queue|some|more|genre|me) )*/, "")
      .replace(/ (please|now|music|songs|stuff|tracks|tunes)$/, "")
      .trim();
    const relative = UP.test(q) || DOWN.test(q) || /\b(this|same|similar)\b/.test(q);
    const prompt = relative && current ? `${text.trim()}. For reference, what is playing now: "${current.title}" by ${current.artists[0]?.name ?? "unknown"}` : text.trim();
    const ai = await aiTracks(prompt, progress).catch((err) => (warn("TIDAL's playlist AI couldn't be used, falling back to matching words", err), { ids: [] as string[], title: undefined }));
    const ids = ai.ids;
    if (ids.length >= 3) {
      progress?.("Choosing where to start");
      // The first tracks are the most on-target: the opening set comes from the top of the list
      const list = await pick(
        ids.slice(0, Math.max(12, n * 2)).map((id, i) => ({ id, w: 1 / (1 + i / 6) })),
        wide(),
        { exclude: current ? new Set([current.id]) : undefined },
      );
      if (list.length >= 2) {
        const tracksPicked = bestChain(list, n, current);
        log(`Request "${text.trim()}": TIDAL's playlist AI gave ${ids.length} tracks`);
        return {
          kind: "request",
          key: `request:${q}`,
          title,
          tracks: tracksPicked,
          facts: { query: text.trim(), matched: "playlist", mood: label, aiTitle: ai.title },
          anchor: { label, vec: null, seedId: tracksPicked[tracksPicked.length - 1]?.id, pool: ids, prompt: text.trim() },
        };
      }
    }
  }

  // Fallbacks when TIDAL's playlist AI isn't available: matching the words of the request
  // What's being asked for, without the "play me some…"
  const words = q.split(" ").filter((w) => !STOP_WORDS.has(w) && w !== "genre");
  const subject = q
    .replace(/^(hey |ok |okay )?(dj )?(please )?(can you |could you )?((play|put on|i want|i wanna hear|give me|let'?s hear|queue|some|more|genre) )*/, "")
    .replace(/^(some|more|music by|songs by|stuff by|something by|by) /, "")
    .replace(/ (please|now|music|songs|stuff)$/, "")
    .trim();
  const genre = isGenre(subject) || isGenre(words.join(" "));
  const byArtist = /\b(by|artist)\b/.test(q);

  // An artist by name. Genres come first: "drum and bass" is a genre, even though an artist has that name
  if (subject && subject.split(" ").length <= 5 && (!genre || byArtist) && !(UP.test(q) || DOWN.test(q))) {
    const artistId = await api.searchArtist(subject).catch(() => undefined);
    if (artistId && !blocked.artists.has(artistId)) {
      const top = await api.artistTopTracks(artistId, 15).catch(() => [] as string[]);
      await ensureTracks(top.slice(0, 15));
      const name = tracks[top[0]]?.artists.find((a) => a.id === artistId)?.name ?? subject;
      const loved: Weighted[] = [];
      for (const [id, w] of p.seeds) if (tracks[id]?.artists.some((a) => a.id === artistId)) loved.push({ id, w: 1 + w });
      const pool = new Map<string, number>(top.map((id, i) => [id, 1 / (1 + i / 5)]));
      for (const l of loved) pool.set(l.id, (pool.get(l.id) ?? 0) + l.w);
      const list = await pick([...pool.entries()].map(([id, w]) => ({ id, w })), n, { sameArtist: true });
      const s = done(list, { matched: "artist", artist: name });
      if (s) return s;
    }
  }

  // A vibe: genre, mood or moment. Your own library first, then TIDAL's playlists for it
  const qv = vibeVector(words);
  const picks: Weighted[] = [];
  if (qv) {
    // A named genre has to really be that genre: only close matches from your library count
    const ranked = byVibe(qv, p.seeds.keys()).filter((x) => x.s > (genre ? 0.12 : 0.03));
    ranked.slice(0, 60).forEach((x, i) => picks.push({ id: x.id, w: (0.5 + x.s * 4) / (1 + i / 25) }));
  }
  const fromPlaylists: Weighted[] = [];
  if ((genre || picks.length < n * 3) && words.length) {
    for (const pl of (await searchPlaylists(genre ? subject : words.join(" "))).slice(0, 2)) {
      (await api.playlistTracks(pl.uuid, 80).catch(() => [])).forEach((t, i) => fromPlaylists.push({ id: t.id, w: 0.6 / (1 + i / 40) }));
    }
  }
  let pool = [...picks, ...fromPlaylists];
  // "More upbeat" / "calmer": lean on tempo too
  const up = UP.test(q);
  const down = DOWN.test(q);
  if ((up || down) && pool.length) {
    await ensureTracks(pool.slice(0, 80).map((x) => x.id));
    const ref = current?.bpm ?? p.bpm?.mean ?? 115;
    pool = pool.map((x) => {
      const bpm = tracks[x.id]?.bpm;
      if (!bpm) return x;
      const rel = (bpm - ref) / 30;
      return { id: x.id, w: x.w * Math.max(0.15, 1 + (up ? rel : -rel)) };
    });
  }
  if (pool.length) {
    const list = await pick(pool, n);
    const s = done(list, { matched: picks.length >= fromPlaylists.length ? "vibe" : "playlist", mood: genre ? subject : words.join(" ") });
    // The DJ stays with what was asked for, not with wherever these particular tracks happen to sit
    if (s) return { ...s, anchor: { label: genre ? subject : words.join(" "), vec: qv, seedId: s.tracks[s.tracks.length - 1]?.id } };
  }
  return null;
};

/** Short prompts offered as chips, fitted to the time of day and your taste */
export const suggestions = (): string[] => {
  const part = daypart();
  const out = ["Switch it up", part === "morning" ? "Something easy for the morning" : part === "late night" ? "Late night vibes" : "Make it more upbeat"];
  const genre = clusters.map((c) => c.label).filter(Boolean)[Math.floor(Math.random() * Math.max(1, Math.min(3, clusters.length)))];
  if (genre) out.push(`Some ${genre}`);
  out.push("Throwbacks", "Something new", "More like this");
  return out;
};

export const stopRequests = () => api.stopRequests();
