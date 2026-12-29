// Whether what was typed into "Ask DJ" (or asked for as a mashup) is the name of a song, and which song.
// TIDAL's playlist AI is good at "brazilian funk" and bad at "Axel F": it answers a title with songs that
// go with it. So a request is held against what TIDAL's search finds for it first.
/** A song as the search gives it, best match first */
export type Found = { id: string; title: string; version?: string; artists: string[]; /** 0-100 */ popularity?: number; /** It is one of yours */ yours?: boolean };

/** Lower case, no accents, no punctuation, in any script */
export const plain = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/['’`´]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
/** A title without what is added to it: "(feat. …)", "[Remastered]", " - 2011 Remaster" */
export const bare = (title: string) => plain(title.replace(/(?!^)\s*[([].*$/, "").replace(/\s+-\s+.*$/, "")) || plain(title);

const LEAD =
  /^(?:(?:hey|hi|ok|okay|yo|dj|please|pls|just|now|can you|could you|would you|will you|i want to hear|i wanna hear|i want to listen to|i wanna listen to|i want|i wanna|i need|let me hear|lets hear|lets play|let us hear|give me|gimme|play me|play us|play|put on|throw on|queue up|queue|start with|start|spin|mix in|search for|search|find me|find|how about|listen to|to)\s+)+/;
const TAIL = /(?:\s+(?:please|pls|now|next|right now|for me|dj))+$/;
/** Said of one song: "the song Hello", "a track called …" */
const ONE = /^(?:(?:the|a|that|this)\s+)?(?:song|track|tune)\s+(?:(?:called|named|titled)\s+)?/;

/** The ways to read a request as a title: as it stands ("Play That Funky Music"), and without what asks for it */
export const readings = (text: string): { names: string[]; /** it is said to be one song, or put in quotes */ said: boolean } => {
  const quoted = /["“”«»„]([^"“”«»„]{1,80})["“”«»„]/.exec(text)?.[1];
  const all = plain(text);
  const short = all.replace(LEAD, "").replace(TAIL, "").trim();
  const one = short.replace(ONE, "").trim();
  // (what stands in the quotes, with what stands around it: "Hello" by Adele)
  const names = [all, short, one, quoted ? plain(quoted) : ""].filter((x, i, l) => x && l.indexOf(x) === i);
  return { names, said: !!quoted || (!!one && one !== short) };
};

/** Words that ask for a kind of music, a mood or a moment, not for a song (with the names of the genres, see isVibe) */
const VIBE = new Set(
  (
    "a an the some any play put on me my i im want wanna need give us can you could please dj hey ok okay to for of and or with without something anything stuff music songs song tracks track tunes tune like more less make it lets let s now just really bit little listen hear feel feeling feels in at mood moods vibe vibes vibey playlist mix set kind type style this that same similar one other another different good great best nice cool new old " +
    "upbeat energy energetic hype hyped faster fast pump pumped dance dancing party workout gym run running banger bangers loud harder hard chill chilled chilling calm calmer relax relaxed relaxing slow slower mellow quiet quieter sleep sleeping sleepy study studying focus focused rain rainy soft softer gentle wind down unwind up " +
    "happy happier sad sadder angry dark darker bright brighter romantic love sexy melancholic melancholy moody dreamy epic aggressive intense emotional heartbreak breakup nostalgic nostalgia fun funny weird " +
    "morning afternoon evening night nights late early midnight sunrise sunset summer winter autumn fall spring christmas halloween weekend friday saturday sunday monday day days today tonight drive driving road trip car beach cooking dinner coffee work working coding reading gaming shower cleaning " +
    "favourite favourites favorite favorites usual usually normally repeat top most played playing listening listened ive been throwback throwbacks memory lane back classic classics hit hits popular underground discover discovery surprise unfamiliar heard havent never ever year years " +
    "50s 60s 70s 80s 90s 2000s 2010s 2020s instrumental acoustic live remix remixes cover covers vocal vocals female male beat beats bass"
  ).split(/\s+/),
);

/** Whether every word of it could be asking for a kind of music */
const vibeOnly = (name: string, isGenreWord: (w: string) => boolean) => name.split(" ").every((w) => VIBE.has(w) || isGenreWord(w));

/** How many letters have to be changed, put in or left out to get from one to the other (up to `most`) */
const apart = (a: string, b: string, most: number) => {
  if (Math.abs(a.length - b.length) > most) return most + 1;
  let before2: number[] = [];
  let before = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(before[j] + 1, row[j - 1] + 1, before[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) row[j] = Math.min(row[j], before2[j - 2] + 1);
    }
    before2 = before;
    before = row;
  }
  return before[b.length];
};
/** The slips of the hand that are let pass in a name of this length */
const slips = (name: string) => (name.length < 5 ? 0 : name.length < 9 ? 1 : name.length < 16 ? 2 : 3);

/** What is left of `name` with `title` taken from its start or its end ("" where that is all of it, undefined where it is in neither place) */
const without = (name: string, title: string) => {
  if (name === title) return [""];
  const out: string[] = [];
  if (name.startsWith(title + " ")) out.push(name.slice(title.length + 1));
  if (name.endsWith(" " + title)) out.push(name.slice(0, -title.length - 1));
  return out;
};

const JOIN = new Set(["by", "from", "and", "feat", "ft", "featuring", "with", "x", "the", "version", "original"]);
const VERSION_WORDS = /\b(live|remix|mix|edit|acoustic|unplugged|sped up|slowed|nightcore|reverb|instrumental|karaoke|demo|cover|extended|remaster|remastered|tiktok|8d|vip|bootleg|piano|version)\b/g;

/** What makes a recording another one than the song itself (as in TrueTaste's VERSION_RE, which can't be had without all of its memory) */
const OTHER = [/\blive\b|\bin concert\b|\bunplugged\b/, /\bremix\b|\bmix\)|\brework\b|\bbootleg\b|\bvip\b/, /\bacoustic\b|\bpiano version\b|\bstripped\b/, /\bsped up\b|\bslowed\b|\b8d\b|\bnightcore\b|\breverb\b/, /\bkaraoke\b|\binstrumental\b|\bmade famous by\b|\bin the style of\b|\btribute\b|\blullaby\b|\bringtone\b|\bcover\b|\boriginally performed\b/];

type How = "artist" | "title" | "near" | "start";
export type Named = { found: Found; how: How; /** the title as it was asked for */ name: string };

/**
 * The songs among `found` that are what was typed, best first: by title and artist, by title alone, by a title
 * with a slip of the hand in it, or by how a long title starts.
 */
export const matches = (text: string, found: Found[]): Named[] => {
  const { names } = readings(text);
  const out: (Named & { score: number })[] = [];
  found.forEach((f, rank) => {
    const titles = [bare(f.title), plain(f.title), plain(`${f.title} ${f.version ?? ""}`)].filter((x, i, l) => x && l.indexOf(x) === i);
    const by = new Set(f.artists.flatMap((a) => plain(a).split(" ")));
    let how: How | undefined;
    let name = "";
    const better = (h: How, n: string) => {
      const order: How[] = ["artist", "title", "near", "start"];
      if (!how || order.indexOf(h) < order.indexOf(how)) (how = h), (name = n);
    };
    for (const n of names) {
      // (the version asked for by name: "Axel F remix")
      const plainName = n.replace(VERSION_WORDS, " ").replace(/\s+/g, " ").trim() || n;
      for (const t of titles) {
        for (const x of n === plainName ? [n] : [n, plainName]) {
          for (const rest of without(x, t)) {
            if (!rest) better("title", t);
            else if (rest.split(" ").every((w) => by.has(w) || JOIN.has(w)) && rest.split(" ").some((w) => by.has(w))) better("artist", t);
          }
          // (the words after "by" are the artist, whatever slip there is in the title)
          const cut = x.lastIndexOf(" by ");
          if (cut > 0 && x.slice(cut + 4).split(" ").every((w) => by.has(w) || JOIN.has(w)) && apart(x.slice(0, cut), t, slips(t)) <= slips(t)) better("artist", t);
          if (rank < 6 && apart(x, t, slips(t)) <= slips(t)) better("near", t);
          if (rank < 6 && x.split(" ").length >= 3 && t.startsWith(x + " ")) better("start", t);
        }
      }
    }
    if (!how) return;
    // Another version than the plain one only where it is asked for
    const what = `${f.title} ${f.version ?? ""}`.toLowerCase();
    const asked = names[0];
    const other = OTHER.filter((re) => re.test(what) && !re.test(asked)).length;
    const wanted = (asked.match(VERSION_WORDS) ?? []).filter((w) => what.includes(w)).length;
    const score = { artist: 300, title: 200, near: 100, start: 60 }[how] + (f.popularity ?? 30) + (f.yours ? 40 : 0) - 2 * rank - 70 * other + 60 * wanted;
    out.push({ found: f, how, name, score });
  });
  return out.sort((a, b) => b.score - a.score);
};

/**
 * Whether what was typed asks for this song, or only happens to be called the same. "Jazz", "late night" and
 * "something new" are titles too, and so is the name of many an artist.
 * `artist`: how well known the artist by exactly this name is (0-100), where there is one.
 */
export const meant = (text: string, m: Named, isGenreWord: (w: string) => boolean, artist?: number): "surely" | "maybe" | false => {
  const { said } = readings(text);
  const known = m.found.popularity ?? 0;
  if (m.how === "artist" || said) return "surely";
  const words = m.name.split(" ").length;
  if (vibeOnly(m.name, isGenreWord)) return m.how === "title" && words > 1 && known >= 55 ? "maybe" : false;
  if (m.how !== "title") return known >= 25 || m.found.yours ? "surely" : false;
  if (artist !== undefined && artist >= known - 5) return false;
  if (m.found.yours || words >= 3) return "surely";
  return known >= (words > 1 ? 12 : 25) ? "surely" : false;
};
