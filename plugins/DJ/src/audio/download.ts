// A file from TIDAL's servers, asked for in parts. Runs in the Electron main process (see mixer.native.ts).
//
// A song the nearest of TIDAL's servers doesn't hold yet comes slowly when it is asked for in one go: a few
// megabytes at once, then some 200 KB a second (about what playing it needs), which is half a minute for a
// lossless song, and a second and a half once that server has it (measured 2026-12-22, from TIDAL and from a
// plain Node alike). Its parts, asked for at the same time, each come at once or nearly: the whole song in six
// to ten seconds, and no slower than before where the server has it.

/** How much of the file one request asks for */
const PART = 1024 * 1024;
/** How many requests are out at the same time */
const AT_ONCE = 24;
/** A part that has not come after this long is asked for a second time: whichever answer comes first is taken */
const AGAIN_AFTER = 2500;

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** The server's "no" to the request itself (not found, not allowed): asking again, or another way, changes nothing */
const refused = (err: unknown) => !!(err as { refusal?: boolean })?.refusal;

/** One request. A dropped connection or a busy server is worth a second and third go; a refusal isn't */
const ask = async (url: string, range?: [number, number], signal?: AbortSignal) => {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(url, { headers: range ? { Range: `bytes=${range[0]}-${range[1]}` } : undefined, signal });
      if (res.ok) return res;
      throw Object.assign(new Error(`TIDAL's server said HTTP ${res.status}`), { refusal: res.status < 500 && res.status !== 429 });
    } catch (err) {
      if (attempt >= 2 || signal?.aborted || refused(err)) throw err;
    }
    await pause(400 * (attempt + 1));
  }
};

/** The whole file in one request */
const whole = async (url: string) => new Uint8Array(await (await ask(url)).arrayBuffer());

/** Bytes `from`..`to` of it (both counted) */
const part = async (url: string, from: number, to: number, signal?: AbortSignal) => {
  const res = await ask(url, [from, to], signal);
  const data = new Uint8Array(await res.arrayBuffer());
  if (res.status !== 206 || data.byteLength !== to - from + 1) throw new Error("TIDAL's server sent something else than the part asked for");
  return data;
};

/** The same, asked for a second time when the first answer is slow in coming */
const partInTime = async (url: string, from: number, to: number) => {
  const first = new AbortController();
  const second = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const again = new Promise<Uint8Array>((resolve, reject) => {
    timer = setTimeout(() => part(url, from, to, second.signal).then(resolve, reject), AGAIN_AFTER);
  });
  try {
    return await new Promise<Uint8Array>((resolve, reject) => {
      // (the first to answer is taken; a failure only counts once both have failed)
      let failed = 0;
      const fail = (err: unknown) => void (++failed === 2 && reject(err));
      part(url, from, to, first.signal).then(resolve, fail);
      again.then(resolve, fail);
    });
  } finally {
    clearTimeout(timer);
    first.abort();
    second.abort();
  }
};

const inParts = async (url: string) => {
  const head = await ask(url, [0, PART - 1]);
  // (a server that takes no notice of the range sends the lot)
  if (head.status !== 206) return new Uint8Array(await head.arrayBuffer());
  const total = Number(/\/(\d+)\s*$/.exec(head.headers.get("content-range") ?? "")?.[1]);
  if (!Number.isFinite(total) || total <= 0) throw new Error("TIDAL's server didn't say how long the file is");
  const out = new Uint8Array(total);
  const ranges: [number, number][] = [];
  for (let at = PART; at < total; at += PART) ranges.push([at, Math.min(total, at + PART) - 1]);
  // (the rest is asked for as soon as the length is known: the first part's own bytes come meanwhile)
  const first = head.arrayBuffer().then((b) => {
    const data = new Uint8Array(b);
    if (data.byteLength !== Math.min(PART, total)) throw new Error("TIDAL's server sent something else than the part asked for");
    out.set(data, 0);
  });
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && next < ranges.length) {
      const [from, to] = ranges[next++];
      try {
        out.set(await partInTime(url, from, to), from);
      } catch (err) {
        // (the others take no more on)
        failed = true;
        throw err;
      }
    }
  };
  const workers = Array.from({ length: Math.min(AT_ONCE, ranges.length) }, worker);
  // (all of them heard out before one's failure is passed on: nothing is left running, and none fails unheard)
  const done = await Promise.allSettled([first, ...workers]);
  const bad = done.find((d) => d.status === "rejected") as PromiseRejectedResult | undefined;
  if (bad) throw bad.reason;
  return out;
};

/** The file at `url`, as the server has it */
export const fetchFile = async (url: string) => {
  try {
    return await inParts(url);
  } catch (err) {
    // (a refusal is a refusal however it is asked: anything else gets the one request that always worked)
    if (refused(err)) throw err;
    return whole(url);
  }
};
