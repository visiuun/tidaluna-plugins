// The mood of a track, and the mood you're in. TIDAL has no mood for most tracks (its tone tags are on one in a
// hundred), and where a genre lands next to mood words in the tag space turned out to say nothing true (folk came out
// livelier than techno). So this is plain knowledge: where each kind of music sits on two scales, how much it moves
// (energy: ambient 0.1, deep house 0.55, drum and bass 0.9) and how light or dark it is (brightness: disco 0.85,
// techno 0.25, death metal 0.05), with the track's own tempo and its major or minor key moving it from there.
import { tracks } from "./db";
import { BROAD, describeTrack } from "./genres";
import type { Reaction } from "./reactions";
import type { Track } from "./types";

export type Mood = { e: number; b: number };

// kind of music → [energy, brightness]. A genre not listed takes the longest entry found in its name
// ("melodic deep house" → "deep house"), then its words one by one.
const TABLE: Record<string, [number, number]> = {
  ambient: [0.08, 0.45], "chill out": [0.15, 0.6], chill: [0.2, 0.6], downtempo: [0.25, 0.5], "lo fi": [0.2, 0.5], "new age": [0.1, 0.6], meditation: [0.05, 0.6], sleep: [0.03, 0.55],
  classical: [0.2, 0.5], opera: [0.35, 0.45], orchestral: [0.35, 0.45], soundtrack: [0.3, 0.4], score: [0.3, 0.4], "easy listening": [0.2, 0.7], lounge: [0.25, 0.65],
  jazz: [0.35, 0.55], "smooth jazz": [0.25, 0.65], "bossa nova": [0.25, 0.7], blues: [0.4, 0.35], soul: [0.45, 0.6], "neo soul": [0.35, 0.55], "r&b": [0.45, 0.55], funk: [0.7, 0.8],
  disco: [0.75, 0.85], "nu disco": [0.7, 0.8], gospel: [0.55, 0.75], motown: [0.6, 0.8],
  pop: [0.6, 0.7], "dance pop": [0.75, 0.8], "synth pop": [0.65, 0.65], electropop: [0.7, 0.7], "indie pop": [0.5, 0.6], "k pop": [0.75, 0.8], "j pop": [0.7, 0.8], hyperpop: [0.9, 0.65],
  "bedroom pop": [0.35, 0.5], "dream pop": [0.3, 0.45], "art pop": [0.45, 0.45], "alternative pop": [0.5, 0.5], "adult contemporary": [0.35, 0.6], "french pop": [0.5, 0.6], "city pop": [0.55, 0.8],
  songwriter: [0.25, 0.4], singer: [0.25, 0.4], folk: [0.25, 0.5], acoustic: [0.2, 0.5], country: [0.45, 0.6], americana: [0.35, 0.5], bluegrass: [0.5, 0.65],
  rock: [0.7, 0.45], alternative: [0.55, 0.4], "alternative rock": [0.65, 0.4], indie: [0.5, 0.5], "indie rock": [0.6, 0.45], "hard rock": [0.85, 0.4], punk: [0.9, 0.45], "pop punk": [0.85, 0.65],
  emo: [0.7, 0.25], "post punk": [0.65, 0.25], shoegaze: [0.5, 0.3], grunge: [0.75, 0.2], metal: [0.95, 0.15], "death metal": [1, 0.05], "black metal": [1, 0.05], metalcore: [0.97, 0.15],
  hardcore: [0.97, 0.25], "progressive rock": [0.55, 0.45], psychedelic: [0.45, 0.5], "garage rock": [0.75, 0.5], "soft rock": [0.35, 0.6], "classic rock": [0.65, 0.55], "new wave": [0.65, 0.55],
  "hip hop": [0.65, 0.45], trap: [0.75, 0.3], drill: [0.8, 0.15], "boom bap": [0.55, 0.45], "alternative hip hop": [0.55, 0.45], "conscious hip hop": [0.5, 0.4], gangsta: [0.75, 0.25],
  "cloud rap": [0.4, 0.35], phonk: [0.85, 0.2], grime: [0.85, 0.25], "east coast hip hop": [0.65, 0.4], "west coast hip hop": [0.65, 0.55], "southern hip hop": [0.7, 0.45],
  "german hip hop": [0.7, 0.35], "emo rap": [0.5, 0.2], "jazz rap": [0.45, 0.55],
  electronic: [0.65, 0.5], dance: [0.78, 0.7], edm: [0.88, 0.7], house: [0.75, 0.65], "deep house": [0.55, 0.55], "tech house": [0.78, 0.5], "progressive house": [0.72, 0.6],
  "electro house": [0.88, 0.6], "future house": [0.8, 0.7], "bass house": [0.88, 0.45], "afro house": [0.68, 0.6], "soulful house": [0.62, 0.75], "minimal house": [0.55, 0.45],
  "organic house": [0.5, 0.55], "melodic house": [0.62, 0.5], "tropical house": [0.55, 0.8], tropical: [0.55, 0.8], "french house": [0.75, 0.75], "funky house": [0.78, 0.8], "acid house": [0.8, 0.45],
  "big room": [0.95, 0.6], electro: [0.8, 0.5], techno: [0.85, 0.25], "minimal techno": [0.7, 0.3], minimal: [0.6, 0.35], "melodic techno": [0.72, 0.35], "hard techno": [0.97, 0.15],
  industrial: [0.9, 0.1], ebm: [0.85, 0.15], trance: [0.85, 0.65], psytrance: [0.93, 0.45], "psy trance": [0.93, 0.45], hardstyle: [0.97, 0.4], "drum and bass": [0.92, 0.4], liquid: [0.7, 0.6],
  jungle: [0.9, 0.45], breakbeat: [0.8, 0.5], breaks: [0.8, 0.5], "uk garage": [0.72, 0.6], garage: [0.72, 0.6], "speed garage": [0.8, 0.55], bassline: [0.85, 0.5], dubstep: [0.88, 0.2],
  "future bass": [0.72, 0.65], bass: [0.82, 0.35], footwork: [0.85, 0.45], idm: [0.5, 0.35], experimental: [0.45, 0.3], "avant garde": [0.4, 0.3], glitch: [0.55, 0.35], synthwave: [0.6, 0.55],
  vaporwave: [0.25, 0.5], "future funk": [0.7, 0.85], chillwave: [0.3, 0.6], "trip hop": [0.3, 0.3], dub: [0.35, 0.45], "indie dance": [0.68, 0.6], "dance punk": [0.8, 0.55],
  latin: [0.7, 0.75], "latin pop": [0.7, 0.8], reggaeton: [0.8, 0.7], "urban latin": [0.8, 0.65], salsa: [0.8, 0.85], bachata: [0.55, 0.65], cumbia: [0.7, 0.8], brazilian: [0.65, 0.75],
  "baile funk": [0.9, 0.6], samba: [0.7, 0.85], mpb: [0.4, 0.6], "regional mexican": [0.55, 0.6], reggae: [0.45, 0.75], dancehall: [0.78, 0.7], ska: [0.75, 0.8], afrobeat: [0.7, 0.8],
  afrobeats: [0.7, 0.8], amapiano: [0.62, 0.65], african: [0.65, 0.7], caribbean: [0.65, 0.8], "world music": [0.5, 0.6], arabic: [0.55, 0.5], bollywood: [0.65, 0.7], indian: [0.55, 0.6],
  anime: [0.7, 0.7], vocaloid: [0.8, 0.7], "video game": [0.5, 0.6], christmas: [0.4, 0.8], holiday: [0.4, 0.8], instrumental: [0.35, 0.5], vocal: [0.4, 0.55],
  moombahton: [0.8, 0.65], "new jack swing": [0.65, 0.7], swing: [0.55, 0.75], musicals: [0.45, 0.65], futurepop: [0.75, 0.45], cuban: [0.65, 0.8], "middle eastern": [0.55, 0.5],
  "broken beat": [0.6, 0.55], electroclash: [0.75, 0.45], crunk: [0.9, 0.45], britpop: [0.65, 0.6], eurodance: [0.88, 0.8], "hi nrg": [0.92, 0.75], breakcore: [0.98, 0.25], shoegazing: [0.5, 0.3],
  christian: [0.45, 0.7], relaxation: [0.08, 0.6], workout: [0.9, 0.65], merengue: [0.8, 0.85], schlager: [0.6, 0.85], drumstep: [0.9, 0.3], noise: [0.8, 0.1], "movie soundtracks": [0.3, 0.4],
  darkwave: [0.55, 0.12], goth: [0.55, 0.12], "witch house": [0.5, 0.1], dark: [0.6, 0.1], sad: [0.2, 0.15], melodic: [0.55, 0.5], hard: [0.92, 0.3], deep: [0.5, 0.45],
};
const KEYS = Object.keys(TABLE).sort((a, b) => b.length - a.length);

const found = new Map<string, [number, number] | null>();
/** Where a genre (as genres.ts spells them) sits, or null if nothing in its name is known */
export const genreMood = (genre: string): [number, number] | null => {
  if (found.has(genre)) return found.get(genre)!;
  let hit: [number, number] | null = TABLE[genre] ?? null;
  if (!hit) {
    const padded = ` ${genre} `;
    const key = KEYS.find((k) => padded.includes(` ${k} `));
    hit = key ? TABLE[key] : null;
  }
  found.set(genre, hit);
  return hit;
};

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));
/**
 * The mood of a track: energy and brightness, 0-1. From what TIDAL files it under (and its artists' other songs), the
 * closer genres counting more than the broad ones, then its tempo (a quarter of the energy) and its key (minor a
 * little darker, major a little lighter). Null when nothing is known of it
 */
export const moodOf = (t: Track | undefined): Mood | null => {
  if (!t) return null;
  let e = 0;
  let b = 0;
  let mass = 0;
  for (const [g, w] of describeTrack(t)) {
    const m = genreMood(g);
    if (!m) continue;
    const k = w * (BROAD.has(g) ? 0.4 : 1);
    e += m[0] * k;
    b += m[1] * k;
    mass += k;
  }
  // (a tempo is only a guide: 140 can be a trap song at half speed or a techno track at full)
  const tempo = t.bpm ? clamp01((t.bpm - 80) / 80) : undefined;
  if (mass <= 0) {
    if (tempo === undefined) return null;
    e = tempo;
    b = 0.5;
  } else {
    e /= mass;
    b /= mass;
    if (tempo !== undefined) e = 0.75 * e + 0.25 * tempo;
  }
  if (t.keyScale === "MAJOR") b += 0.06;
  else if (t.keyScale === "MINOR") b -= 0.06;
  return { e: clamp01(e), b: clamp01(b) };
};

/**
 * A word for a mood, the way a person would say it. `average`: of many tracks at once (what you play, a playlist),
 * which always sits nearer the middle than any one of them, so less is asked before it is called lively or dark
 */
export const moodName = (m: Mood, average = false) => {
  const e = m.e >= (average ? 0.61 : 0.66) ? 2 : m.e <= (average ? 0.49 : 0.44) ? 0 : 1;
  const b = m.b >= (average ? 0.585 : 0.6) ? 2 : m.b <= (average ? 0.47 : 0.42) ? 0 : 1;
  return [
    ["moody", "laid-back", "mellow"],
    ["dark", "balanced", "feel-good"],
    ["intense", "driving", "upbeat"],
  ][e][b];
};

// ------------------ THE MOOD YOU'RE IN ------------------
const DAY = 864e5;
export type MoodSpread = Mood & { se: number; sb: number; n: number };
export type MoodProfile = {
  /** What you play, over months */
  usual: MoodSpread | null;
  /** What you've played the last days (a half-life of five): where the day's playlist leans in "follow my mood" */
  lately: MoodSpread | null;
};

const spread = (pairs: { m: Mood; w: number }[], min = 8): MoodSpread | null => {
  const W = pairs.reduce((s, p) => s + p.w, 0);
  if (pairs.length < min || W <= 0) return null;
  const e = pairs.reduce((s, p) => s + p.m.e * p.w, 0) / W;
  const b = pairs.reduce((s, p) => s + p.m.b * p.w, 0) / W;
  const se = Math.sqrt(pairs.reduce((s, p) => s + p.w * (p.m.e - e) ** 2, 0) / W);
  const sb = Math.sqrt(pairs.reduce((s, p) => s + p.w * (p.m.b - b) ** 2, 0) / W);
  return { e, b, se, sb, n: pairs.length };
};

/** The mood of what you stayed with (reactions that went well), as of `now`: nothing after it counts */
export const moodProfile = (all: Reaction[], now = Date.now()): MoodProfile => {
  const usual: { m: Mood; w: number }[] = [];
  const lately: { m: Mood; w: number }[] = [];
  for (const r of all) {
    if (r.t > now || r.v < 0.5 || r.kind === "like") continue;
    const m = moodOf(tracks[r.id]);
    if (!m) continue;
    const age = now - r.t;
    const w = r.v * r.w;
    usual.push({ m, w: w * Math.pow(0.5, age / (120 * DAY)) });
    if (age < 30 * DAY) lately.push({ m, w: w * Math.pow(0.5, age / (5 * DAY)) });
  }
  return { usual: spread(usual, 20), lately: spread(lately) };
};

export type MoodSetting = "auto" | "usual" | "upbeat" | "intense" | "mellow" | "moody";
/** What "the mood of the playlist" can be set to, with how the setting reads */
export const MOOD_CHOICES: { id: MoodSetting; name: string }[] = [
  { id: "auto", name: "Follow my mood (what I've been playing these days)" },
  { id: "usual", name: "My usual mix" },
  { id: "upbeat", name: "Upbeat: lively and bright" },
  { id: "intense", name: "Intense: lively and dark" },
  { id: "mellow", name: "Mellow: calm and warm" },
  { id: "moody", name: "Moody: calm and dark" },
];
const CORNERS: Record<string, Mood> = { upbeat: { e: 0.82, b: 0.75 }, intense: { e: 0.88, b: 0.25 }, mellow: { e: 0.3, b: 0.65 }, moody: { e: 0.32, b: 0.3 } };

export type MoodTarget = { at: Mood; se: number; sb: number; /** how hard the playlist is pulled towards it: up to 1 following your mood, 2.5 for one you asked for */ pull: number; name: string };
/**
 * Where the day's playlist should sit. Following your mood: where your last days' listening sits, pulling harder the
 * further that is from your usual. A mood asked for: that corner, moved a little towards what you play (so "mellow"
 * for someone who lives on techno is still their music), pulling hard
 */
export const moodTarget = (setting: MoodSetting, p: MoodProfile): MoodTarget | null => {
  const usual = p.usual;
  if (setting === "usual" || (!usual && !CORNERS[setting])) return null;
  if (CORNERS[setting]) {
    const c = CORNERS[setting];
    const at = usual ? { e: 0.75 * c.e + 0.25 * usual.e, b: 0.75 * c.b + 0.25 * usual.b } : c;
    return { at, se: 0.18, sb: 0.18, pull: 2.5, name: setting };
  }
  const lately = p.lately;
  if (!usual || !lately) return null;
  const moved = Math.hypot(lately.e - usual.e, lately.b - usual.b);
  return { at: { e: lately.e, b: lately.b }, se: Math.max(0.12, lately.se), sb: Math.max(0.12, lately.sb), pull: Math.max(0.25, Math.min(1, moved / 0.15)), name: moodName(lately, true) };
};

/** How the mood of your last days stands against your usual, in words ("calmer and darker than your usual"), or "" where it's the same */
export const moodShift = (p: MoodProfile) => {
  if (!p.usual || !p.lately) return "";
  const de = p.lately.e - p.usual.e;
  const db = p.lately.b - p.usual.b;
  const words = [Math.abs(de) >= 0.025 ? (de > 0 ? "livelier" : "calmer") : "", Math.abs(db) >= 0.025 ? (db > 0 ? "brighter" : "darker") : ""].filter(Boolean);
  return words.length ? `${words.join(" and ")} than your usual` : "";
};

/** How close a mood is to a target, 0-1 (1 on it; about 0.6 one of its spreads away) */
export const moodFit = (m: Mood | null, target: { at: Mood; se: number; sb: number } | null) => {
  if (!m || !target) return 0.5;
  return Math.exp(-((m.e - target.at.e) ** 2) / (2 * target.se ** 2) - (m.b - target.at.b) ** 2 / (2 * target.sb ** 2));
};
