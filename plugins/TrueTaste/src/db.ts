// In-memory working set, persisted to disk (store.native.ts) with debounced writes
import type { LunaUnload } from "@luna/core";
import { safeTimeout } from "@luna/lib";
import { unloads } from "./index.safe";
import { appendLog, readDoc, writeDoc } from "./store.native";
import { emptyState, type ArtistInfo, type State, type Track } from "./types";

const MAX_EVENTS = 20000;
const MAX_TRACKS = 16000;
const MAX_ARTISTS = 8000;

export let state: State = emptyState();
export let tracks: Record<string, Track> = {};
export let artists: Record<string, ArtistInfo> = {};

const parse = <T>(json: string | null, fallback: T): T => {
  if (!json) return fallback;
  try {
    return JSON.parse(json) ?? fallback;
  } catch {
    return fallback;
  }
};

export const loadAll = async () => {
  const [s, t, a] = await Promise.all([readDoc("state"), readDoc("tracks"), readDoc("artists")]);
  state = { ...emptyState(), ...parse(s, {}) };
  // Earlier builds recorded plugin reloads as instant skips
  state.events = state.events.filter((e) => e.ms >= 1500);
  tracks = parse(t, {});
  artists = parse(a, {});
  // (Last.fm's artist tags from versions before 1.3.0: the sound now comes from TIDAL's genres)
  for (const info of Object.values(artists)) if (info.tags || info.tagsAt) (delete info.tags, delete info.tagsAt);
};

// ------------------ BACKUP ------------------
// Everything TrueTaste has learned in one file: listens, 👍/👎, history, the trained ranker, caches
const BACKUP_FORMAT = "truetaste-backup";

export const exportData = (settings: object) =>
  JSON.stringify({ format: BACKUP_FORMAT, version: 1, exportedAt: new Date().toISOString(), settings, state, tracks, artists });

/** Replaces all data with a backup's. Returns the backup's settings so the caller can apply them */
export const importData = (json: string) => {
  const data = JSON.parse(json);
  if (data?.format !== BACKUP_FORMAT || typeof data.state !== "object" || data.state === null) throw new Error("This isn't a TrueTaste backup file");
  state = { ...emptyState(), ...data.state };
  tracks = data.tracks ?? {};
  artists = data.artists ?? {};
  markDirty("state", "tracks", "artists");
  return (data.settings ?? {}) as Record<string, unknown>;
};

export const resetAll = () => {
  state = emptyState();
  tracks = {};
  artists = {};
};

// ------------------ PRUNING ------------------
const keepNewest = <V>(obj: Record<string, V>, max: number, time: (v: V) => number) => {
  const keys = Object.keys(obj);
  if (keys.length <= max) return obj;
  keys.sort((a, b) => time(obj[b]) - time(obj[a]));
  const out: Record<string, V> = {};
  for (const k of keys.slice(0, max)) out[k] = obj[k];
  return out;
};

const prune = () => {
  if (state.events.length > MAX_EVENTS) state.events = state.events.slice(-MAX_EVENTS);
  const monthAgo = Date.now() - 60 * 864e5;
  for (const [id, r] of Object.entries(state.recommended)) if (r.at < monthAgo) delete state.recommended[id];
  for (const [id, t] of Object.entries(state.seedsUsed)) if (t < monthAgo) delete state.seedsUsed[id];
  const yearAgo = Date.now() - 400 * 864e5;
  for (const [id, at] of Object.entries(state.playlistAdds ?? {})) if (at < yearAgo) delete state.playlistAdds[id];
  for (const [id, s] of Object.entries(state.shown ?? {})) if (s.at < yearAgo) delete state.shown[id];
  for (const [a, at] of Object.entries(state.pickArtists ?? {})) if (at < monthAgo) delete state.pickArtists[a];
  // The details of what you've reacted to stay first (the taste and mood models read them), then the newest
  if (Object.keys(tracks).length > MAX_TRACKS) {
    const need = new Set<string>([...state.events.map((e) => e.id), ...Object.keys(state.feedback ?? {}), ...Object.keys(state.recommended), ...Object.keys(state.playlistAdds ?? {})]);
    tracks = keepNewest(tracks, MAX_TRACKS, (t) => t.fetchedAt + (need.has(t.id) ? 1e12 : 0));
  }
  if (Object.keys(artists).length > MAX_ARTISTS) {
    // The artists of the tracks kept, then any others up to the limit
    const keep: Record<string, ArtistInfo> = {};
    for (const t of Object.values(tracks)) for (const a of t.artists) if (artists[a.id]) keep[a.id] = artists[a.id];
    let n = Object.keys(keep).length;
    for (const id in artists) if (!keep[id] && n < MAX_ARTISTS) (keep[id] = artists[id]), n++;
    artists = keep;
  }
};

// ------------------ SAVING ------------------
const dirty = new Set<"state" | "tracks" | "artists">();
// (cancelled on unload, which saves right away instead)
let saveTimer: LunaUnload | undefined;

export const markDirty = (...docs: ("state" | "tracks" | "artists")[]) => {
  for (const d of docs) dirty.add(d);
  saveTimer ??= safeTimeout(unloads, () => flush().catch(() => {}), 20000);
};

// One save at a time: two saves of the same document at once write the same temporary file, and on Windows the
// one that loses the race can delete the other's, so neither is kept
let saving: Promise<unknown> = Promise.resolve();
export const flush = async () => {
  saveTimer?.();
  saveTimer = undefined;
  if (dirty.size === 0) return;
  prune();
  const docs = { state, tracks, artists };
  const names = [...dirty];
  dirty.clear();
  const json = names.map((name) => [name, JSON.stringify(docs[name])] as const);
  const save = saving.catch(() => {}).then(() => Promise.all(json.map(([name, text]) => writeDoc(name, text))));
  saving = save;
  await save;
};

// ------------------ LOG ------------------
let logBuffer: string[] = [];
let logTimer: LunaUnload | undefined;
export const writeLog = (line: string) => {
  logBuffer.push(`[${new Date().toISOString()}] ${line}`);
  logTimer ??= safeTimeout(unloads, flushLog, 2000);
};
export const flushLog = () => {
  logTimer?.();
  logTimer = undefined;
  if (logBuffer.length === 0) return;
  const text = logBuffer.join("\n") + "\n";
  logBuffer = [];
  appendLog(text).catch((err) => console.warn("[TrueTaste] log write failed", err));
};
