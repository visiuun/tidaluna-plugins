// A file from TIDAL's servers, asked for in parts. Runs in the Electron main process (see mixer.native.ts).
//
// A song the nearest of TIDAL's servers doesn't hold yet comes slowly when it is asked for in one go: a few
// megabytes at once, then some 200 KB a second (about what playing it needs), which is half a minute for a
// lossless song, and a second and a half once that server has it (measured 2026-12-22, from TIDAL and from a
// plain Node alike). Its parts, asked for at the same time, each come at once or nearly: the whole song in six
// to ten seconds, and no slower than before where the server has it.
//
// On a slow line it is the line that is the limit, not the server, and there more requests bring nothing: asking a
// second time for every part that took over two and a half seconds, as this did at first, had nearly the whole song
// sent twice (at 1 MB a second a 35 MB song took 64 seconds, not 35: over a minute of "Getting ready"). So
// what has arrived of a part is kept, only what is missing is ever asked for again, and only from a server that
// has gone quiet; and there are only as many requests out as bring more.

/** How much of the file one request asks for */
const PART = 1024 * 1024;
/** How many requests are out at the same time: to begin with, and at the most */
const AT_FIRST = 6;
const AT_MOST = 24;
/** A request that has brought nothing for this long is given up, and what is missing asked for afresh (ms) */
const QUIET = 4000;
/** Nothing at all for this long, on any of them: the connection is gone, and that is said (it used to be waited for without end) */
const DEAD = 20_000;

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** The server's "no" to the request itself (not found, not allowed): asking again, or another way, changes nothing */
const refused = (err: unknown) => !!(err as { refusal?: boolean })?.refusal;
/** It would take longer than the caller has (see `within`) */
const TOO_SLOW = "too slow a connection";

type Progress = { total: number; got: number; at: number; done: boolean; /** the longest a request has taken to be answered so far (ms) */ answer?: number };

/** Bytes `from`..`to` (both counted; without `to`: all there is) into `take`, as they come. Resolves to how far it got: a request that goes quiet is given up */
const bring = async (url: string, from: number, to: number | undefined, take: (data: Uint8Array, at: number) => void, onHead?: (res: Response) => void, patience = 2 * QUIET, answered?: (ms: number) => void) => {
  const gone = new AbortController();
  const asked = Date.now();
  let quiet = setTimeout(() => gone.abort(), patience);
  const heard = () => {
    clearTimeout(quiet);
    quiet = setTimeout(() => gone.abort(), QUIET);
  };
  let at = from;
  try {
    const res = await fetch(url, { headers: to === undefined ? undefined : { Range: `bytes=${from}-${to}` }, signal: gone.signal });
    if (!res.ok) throw Object.assign(new Error(`TIDAL's server said HTTP ${res.status}`), { refusal: res.status < 500 && res.status !== 429 });
    // (a server that takes no notice of the range sends the lot, from the start)
    if (to !== undefined && res.status !== 206 && !onHead) throw new Error("TIDAL's server sent something else than the part asked for");
    onHead?.(res);
    answered?.(Date.now() - asked);
    heard();
    const reader = res.body!.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      heard();
      if (to !== undefined && res.status === 206 && at + value.byteLength > to + 1) throw new Error("TIDAL's server sent something else than the part asked for");
      take(value, at);
      at += value.byteLength;
    }
  } catch (err) {
    if (!gone.signal.aborted) throw Object.assign(err as Error, { reached: at });
  } finally {
    clearTimeout(quiet);
    // (nothing more is wanted of it, whichever way it ended)
    gone.abort();
  }
  return at;
};

/** All of bytes `from`..`to`, going on from where it got to whenever a request ends early */
const bringAll = async (url: string, from: number, to: number, take: (data: Uint8Array, at: number) => void, p: Progress) => {
  let at = from;
  for (let failed = 0, silent = 0; at <= to; ) {
    const before = at;
    try {
      // (the server's others have been answered in a moment, and this one isn't: asked again soon. Once: should it be the line, waiting is right)
      const patience = p.answer === undefined || silent ? 2 * QUIET : Math.min(2 * QUIET, Math.max(2500, 4 * p.answer));
      at = await bring(url, at, to, take, undefined, patience, (ms) => (p.answer = Math.max(p.answer ?? 0, ms)));
      if (at === before) silent++;
    } catch (err) {
      at = (err as { reached?: number }).reached ?? at;
      if (refused(err) || p.done) throw err;
      // (a dropped connection or a busy server is worth another go or two; so is one that has brought something since)
      if (at === before && ++failed > 3) throw err;
      await pause(400 * (failed + 1));
    }
    if (p.done) return;
  }
};

const inParts = async (url: string, p: Progress) => {
  let out: Uint8Array | undefined;
  let whole: Uint8Array[] | undefined;
  let length = 0;
  let had = 0;
  const take = (data: Uint8Array, at: number) => {
    p.got += data.byteLength;
    p.at = Date.now();
    if (whole) {
      whole.push(data);
      had += data.byteLength;
    } else out!.set(data, at);
  };
  let ready!: () => void;
  const known = new Promise<void>((r) => (ready = r));
  const first = (async () => {
    const reached = await bring(url, 0, PART - 1, take, (res) => {
      if (res.status !== 206) {
        whole = [];
        length = Number(res.headers.get("content-length")) || 0;
        return ready();
      }
      p.total = Number(/\/(\d+)\s*$/.exec(res.headers.get("content-range") ?? "")?.[1]) || 0;
      if (!p.total) throw new Error("TIDAL's server didn't say how long the file is");
      out = new Uint8Array(p.total);
      ready();
    }, undefined, (ms) => (p.answer = ms));
    if (whole) return;
    if (!out) throw new Error("TIDAL's server didn't answer");
    await bringAll(url, reached, Math.min(PART, p.total) - 1, take, p);
  })();
  await Promise.race([known, first]);
  if (whole) {
    await first;
    // (without its length there is no telling a file that was cut short)
    if (length && had === length) return new Uint8Array(Buffer.concat(whole));
    throw new Error("TIDAL's server sends the file in one go only");
  }
  const ranges: [number, number][] = [];
  for (let at = PART; at < p.total; at += PART) ranges.push([at, Math.min(p.total, at + PART) - 1]);
  // (as soon as the length is known: the first part's own bytes come meanwhile)
  await new Promise<void>((resolve, reject) => {
    let running = 0;
    let next = 0;
    let wanted = AT_FIRST;
    const settle = (job: Promise<void>) => {
      running++;
      job.then(
        () => {
          running--;
          more();
        },
        (err) => {
          clearInterval(watch);
          reject(err);
        },
      );
    };
    const more = () => {
      while (!p.done && running < wanted && next < ranges.length) settle(bringAll(url, ...ranges[next++], take, p));
      if (!running && next >= ranges.length) {
        clearInterval(watch);
        resolve();
      }
    };
    // More requests for as long as they bring more: where each is slow by itself they do, where the line is full they don't
    let had = p.got;
    let best = 0;
    const watch = setInterval(() => {
      if (p.done) return clearInterval(watch);
      const rate = p.got - had;
      had = p.got;
      if (rate > 1.15 * best && wanted < AT_MOST) {
        wanted = Math.min(AT_MOST, wanted + 6);
        more();
      }
      best = Math.max(best, rate);
    }, 500);
    settle(first);
    more();
  });
  return out!;
};

/** The whole file in one request: the way that always worked */
const inOne = async (url: string, p: Progress) => {
  for (let attempt = 0; ; attempt++) {
    const parts: Uint8Array[] = [];
    let length = 0;
    try {
      const got = await bring(
        url,
        0,
        undefined,
        (data) => {
          parts.push(data);
          p.got += data.byteLength;
          p.at = Date.now();
        },
        (res) => (length = Number(res.headers.get("content-length")) || 0),
      );
      if (got && (!length || got === length)) return new Uint8Array(Buffer.concat(parts));
      throw new Error("TIDAL's server stopped before the end of the file");
    } catch (err) {
      if (attempt >= 2 || refused(err) || p.done) throw err;
    }
    await pause(400 * (attempt + 1));
  }
};

/**
 * The file at `url`, as the server has it. `within`: how long the caller has for it (ms). Where it is plain after two
 * seconds that it will take longer than that, it fails with TOO_SLOW, and something smaller can be asked for instead
 */
export const fetchFile = async (url: string, within?: number) => {
  const began = Date.now();
  const p: Progress = { total: 0, got: 0, at: began, done: false };
  let watch: ReturnType<typeof setInterval> | undefined;
  const given = new Promise<never>((_, reject) => {
    watch = setInterval(() => {
      const now = Date.now();
      if (now - p.at > DEAD) return reject(new Error("TIDAL's server stopped answering"));
      if (!within || now - began < 2000) return;
      const whole = p.total && p.got ? ((now - began) * p.total) / p.got : Infinity;
      // (nearly there is nearly there)
      if (whole > within && whole - (now - began) > 2500 && (p.got || now - began > 5000)) reject(new Error(TOO_SLOW));
    }, 250);
  });
  given.catch(() => {});
  try {
    return await Promise.race([
      given,
      inParts(url, p).catch((err) => {
        // (a refusal is a refusal however it is asked)
        if (refused(err) || p.done) throw err;
        p.total = p.got = 0;
        return inOne(url, p);
      }),
    ]);
  } finally {
    p.done = true;
    clearInterval(watch);
  }
};
