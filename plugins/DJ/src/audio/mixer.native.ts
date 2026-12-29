// Runs in the Electron main process: hosts the DJ's mixer in a hidden page with a process of its own
// (see mixer.page.js for why), relays calls to it, and serves it the audio. A track's stream is fetched
// and decrypted here, on its way to the mixer; nothing is written to disk.
import { createDecipheriv } from "crypto";
import os from "os";
import path from "path";
import { blobRoute } from "./stems.native";
import { fetchFile } from "./download";
import { mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from "fs/promises";
import { createHash as hashOf } from "crypto";
import { Agent as HttpsAgent } from "https";
import { dataDir } from "../store.native";
import { tryAccess } from "../nativeAccess";

// Through a variable so the build leaves it alone, and inside a try: TidaLunar may not hand out electron
const runtimeRequire = (id: string) => require(id);
let electronModule: any | null | undefined;
const getElectron = () => {
  if (electronModule !== undefined) return electronModule;
  try {
    const electron = runtimeRequire("electron");
    electronModule = typeof electron?.WebContentsView === "function" && electron?.session ? electron : null;
  } catch {
    electronModule = null;
  }
  return electronModule;
};

const HOST = "dj-mixer.invalid";
const PAGE_URL = `https://${HOST}/`;
const PARTITION = "visiuun-dj-mixer";

// ------------------ AUDIO ------------------
/** `cacheKey`: the track and quality, for the song cache (see SONG CACHE); `within`: how long there is to fetch it (ms), see fetchFile */
export type TrackSource = { urls: string[]; encryptionType?: string; keyId?: string; cacheKey?: string; within?: number };
const sources = new Map<string, TrackSource>();

// The key that unwraps each stream's own key (the same one TidaLuna's downloader uses)
const MASTER_KEY = Buffer.from("UIlTTEMmmLfGowo/UC60x2H45W6MdGgTRfo/umg4754=", "base64");
const decipherFor = (keyId: string) => {
  const wrapped = Buffer.from(keyId, "base64");
  const unwrap = createDecipheriv("aes-256-cbc", Uint8Array.from(MASTER_KEY), Uint8Array.from(wrapped.subarray(0, 16)));
  const plain = unwrap.update(Uint8Array.from(wrapped.subarray(16)));
  const iv = new Uint8Array(16);
  iv.set(plain.subarray(16, 24));
  return createDecipheriv("aes-128-ctr", Uint8Array.from(plain.subarray(0, 16)), iv);
};

// The addresses come from the page: only TIDAL's own servers are ever fetched from
const isTidalAudio = (address: string) => {
  try {
    const url = new URL(address);
    return url.protocol === "https:" && (url.hostname === "tidal.com" || url.hostname.endsWith(".tidal.com"));
  } catch {
    return false;
  }
};

// ------------------ SONG CACHE ------------------
// What TIDAL's servers sent for a track is kept on disk, as they sent it (encrypted where they encrypt it), so the
// next time the track is wanted (it comes round again, a mashup tries it again, TIDAL's page is reloaded) it is read
// from disk instead of fetched: a lossless track is tens of megabytes. It is keyed by the track and its quality (not
// by the key that comes with it: TIDAL wraps the same key afresh for every request, and the bytes on its servers are
// the same each time), and kept to CACHE_LIMIT in all, the ones used longest ago going first.
const CACHE_LIMIT = 1.5 * 1024 ** 3;
const cacheDir = () => path.join(dataDir(), "songs");
const cacheFile = (src: TrackSource) => (src.cacheKey ? path.join(cacheDir(), hashOf("sha1").update(`${src.cacheKey}|${src.encryptionType ?? ""}`).digest("hex") + ".bin") : undefined);
let pruning = false;
const pruneCache = async () => {
  if (pruning) return;
  pruning = true;
  try {
    const files = [];
    for (const name of await readdir(cacheDir()).catch(() => [] as string[])) {
      const file = path.join(cacheDir(), name);
      const st = await stat(file).catch(() => null);
      if (st) files.push({ file, size: st.size, used: st.mtimeMs });
    }
    let total = files.reduce((n, f) => n + f.size, 0);
    files.sort((a, b) => a.used - b.used);
    for (const f of files) {
      if (total <= CACHE_LIMIT) break;
      await rm(f.file, { force: true }).catch(() => {});
      total -= f.size;
    }
  } finally {
    pruning = false;
  }
};
const fetchAudio = async (src: TrackSource) => {
  const file = cacheFile(src);
  if (file) {
    const kept = await readFile(file).catch(() => null);
    if (kept && kept.byteLength > 0) {
      // (marked as just used: what goes first is what was used longest ago)
      const now = new Date();
      void utimes(file, now, now).catch(() => {});
      return decrypt(src, new Uint8Array(kept.buffer, kept.byteOffset, kept.byteLength));
    }
  }
  const raw = await download(src);
  if (file) {
    // (written aside and moved into place: a half-written file is never read)
    const tmp = `${file}.${Date.now()}.tmp`;
    void mkdir(cacheDir(), { recursive: true })
      .then(() => writeFile(tmp, raw))
      .then(() => rename(tmp, file))
      .then(pruneCache)
      .catch(() => rm(tmp, { force: true }).catch(() => {}));
  }
  return decrypt(src, raw);
};
/** How much the song cache holds (bytes, files) */
export const songCacheSize = async () => {
  let bytes = 0;
  let files = 0;
  for (const name of await readdir(cacheDir()).catch(() => [] as string[])) {
    const st = await stat(path.join(cacheDir(), name)).catch(() => null);
    if (st) {
      bytes += st.size;
      files++;
    }
  }
  return { bytes, files };
};
export const clearSongCache = async () => {
  await rm(cacheDir(), { recursive: true, force: true });
};
/** The track's bytes as TIDAL's servers send them */
const download = async (src: TrackSource) => {
  if (!src.urls.length || !src.urls.every(isTidalAudio)) throw new Error("Not a TIDAL audio address");
  // One file: asked for in parts, which is much the quicker where TIDAL's server has yet to get the song itself (see download.ts)
  if (src.urls.length === 1) return fetchFile(src.urls[0], src.within);
  const parts: Uint8Array[] = [];
  // DASH streams come as many small segments: a few at a time
  for (let i = 0; i < src.urls.length; i += 6) {
    const batch = await Promise.all(
      src.urls.slice(i, i + 6).map(async (url) => {
        // A dropped connection or a busy server is worth a second and third go; a refusal isn't
        for (let attempt = 0; ; attempt++) {
          try {
            // (a server that says nothing is not waited for without end)
            const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
            if (res.ok) return new Uint8Array(await res.arrayBuffer());
            if (attempt >= 2 || (res.status < 500 && res.status !== 429)) throw new Error(`TIDAL's server said HTTP ${res.status}`);
          } catch (err: any) {
            if (attempt >= 2 || /said HTTP/.test(String(err?.message))) throw err;
          }
          await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
        }
      }),
    );
    parts.push(...batch);
  }
  return parts.length === 1 ? parts[0] : new Uint8Array(Buffer.concat(parts));
};
/** The playable bytes: decrypted, where TIDAL encrypts them */
const decrypt = (src: TrackSource, data: Uint8Array) => {
  if (src.encryptionType === "OLD_AES" && src.keyId) {
    const d = decipherFor(src.keyId);
    return new Uint8Array(Buffer.concat([d.update(data), d.final()]));
  }
  if (src.encryptionType && src.encryptionType !== "NONE") throw new Error(`Unknown stream encryption ${src.encryptionType}`);
  return data;
};

let handlerInstalled = false;
const getSession = () => {
  const { session } = getElectron();
  const ses = session.fromPartition(PARTITION);
  if (handlerInstalled) return ses;
  if (ses.protocol.isProtocolHandled?.("https")) ses.protocol.unhandle("https");
  ses.protocol.handle("https", async (req: Request) => {
    const url = new URL(req.url);
    if (url.hostname !== HOST) return new Response(null, { status: 403 });
    if (url.pathname === "/") return new Response("<!doctype html><meta charset=utf-8><title>DJ mixer</title>", { headers: { "content-type": "text/html" } });
    // (A stretch of sound on its way to the vocal separator, or the voice on its way back)
    const blob = await blobRoute(req, url);
    if (blob) return blob;
    const token = url.pathname.match(/^\/track\/([\w-]+)$/)?.[1];
    const src = token && sources.get(token);
    if (!src) return new Response(null, { status: 404 });
    sources.delete(token!);
    try {
      const data = await fetchAudio(src);
      return new Response(data as BodyInit, { headers: { "content-type": "application/octet-stream", "content-length": String(data.byteLength) } });
    } catch (err: any) {
      return new Response(String(err?.message ?? err), { status: 502 });
    }
  });
  handlerInstalled = true;
  return ses;
};

// ------------------ THE PAGE ------------------
type Host = {
  id: number;
  view: any;
  ready: Promise<void>;
  died: Promise<never>;
  gone?: string;
  awake?: ReturnType<typeof setInterval>;
  /** stops watching TIDAL's page (see followPage) */
  unfollow?: () => void;
  /** which mixer page this is (see keyOf): a page is only carried over to a plugin that speaks the same one */
  key: string;
  /** what the session would need to pick this mixer up again, should TIDAL's page go ("": nothing worth carrying) */
  snapshot: string;
};
let host: Host | undefined;
let hostSeq = 0;

// ------------------ CARRIED OVER ------------------
// TIDAL's page can go while the music plays: its process dies (out of memory, mostly) or it is reloaded.
// TIDAL brings the page back by itself within seconds, and the mixer, a process of its own, has no reason
// to stop meanwhile: what is scheduled in it plays on. So it is not closed then but carried: kept, with
// what the session knew, until the DJ is loaded again in the new page and picks it up (see mixerAdopt),
// or closed after CARRY_MS if nobody does.
//
// Where it is kept has to outlive this file, which is run afresh whenever the plugin is loaded, in a
// sandbox of its own (its `process` and its globals are not the real ones, and what it reads off a
// module is wrapped). Electron's `app` object is the same for every load, and a property under a symbol
// is handed over as it is: that is where it is kept.
type Carried = { view: any; key: string; snapshot: string; since: number; timer: ReturnType<typeof setTimeout>; awake?: ReturnType<typeof setInterval> };
const CARRY_MS = 45000;
// (`live`: music is playing from a mixer that would be carried; `carriedAt`: when one last was. For whoever
// else looks after TIDAL's page, the Optimizer plugin for one: the music is not theirs to bring back then)
type Shelf = {
  carried?: Carried;
  quitting?: boolean;
  watchingQuit?: boolean;
  live?: boolean;
  carriedAt?: number;
  /** Stops keeping TIDAL's own player silent (see hush), and the volume its page last asked for meanwhile, and when */
  unhush?: () => void;
  volume?: number;
  volumeAt?: number;
};
const SHELF = Symbol.for("visiuun.dj.shelf");
const ownShelf: Shelf = {};
const shelf = (): Shelf => {
  const app = getElectron()?.app;
  if (!app) return ownShelf;
  return (app[SHELF] ??= {});
};
const keyOf = (pageSource: string) => {
  let h = 5381;
  for (let i = 0; i < pageSource.length; i++) h = ((h * 33) ^ pageSource.charCodeAt(i)) >>> 0;
  return `${pageSource.length}:${h}`;
};
/** Fades a mixer nobody drives any more and closes it */
const closeGently = (view: any) => {
  try {
    const contents = view.webContents;
    if (contents.isDestroyed()) return;
    contents.executeJavaScript(`window.__mixer && window.__mixer.call("killAll", { fade: 1.2 })`, true).catch(() => {});
    setTimeout(() => {
      try {
        detach(view);
        if (!contents.isDestroyed()) contents.close();
      } catch {}
    }, 1500);
  } catch {}
};
const dropCarried = (gently = false) => {
  const c = shelf().carried;
  if (!c) return;
  shelf().carried = undefined;
  clearTimeout(c.timer);
  clearInterval(c.awake);
  unhush(true);
  // (no DJ to play any more: TIDAL's player gets its exclusive mode back)
  void playerShared(false);
  if (gently) return closeGently(c.view);
  try {
    detach(c.view);
    if (!c.view.webContents.isDestroyed()) c.view.webContents.close();
  } catch {}
};
// TIDAL's own player has been playing the same song all along, silently: the page kept it at volume zero.
// The page that comes back knows nothing of that. It starts by turning the volume all the way up, then
// to where you have it, and after a reload it puts the song back on by itself: the song would be heard
// twice, the first moment of it at full volume, until the DJ is loaded and has TIDAL silent again.
// So while the mixer is carried, TIDAL's player is stopped, and kept at volume zero: whenever the page
// asks for a volume, zero is asked for straight after it. (Sent the way the page sends it; TIDAL only
// looks at where a message says it is from.) It ends when the DJ's session is back, which keeps TIDAL
// silent in its own way, or when the mixer is given up, and then TIDAL gets the volume it last asked for.
const tellPlayer = (command: object) => {
  try {
    getElectron()?.ipcMain?.emit("player.message", { senderFrame: { url: "https://desktop.tidal.com/" }, visiuunDj: true }, JSON.stringify(command));
  } catch {}
};
const hush = () => {
  const s = shelf();
  tellPlayer({ command: "media.stop" });
  if (s.unhush) return;
  const ipc = getElectron()?.ipcMain;
  if (!ipc?.on) return;
  const heard = (event: any, message: unknown) => {
    try {
      if (event?.visiuunDj) return;
      const m = JSON.parse(String(message));
      if (m?.command !== "media.volume") return;
      shelf().volume = Number(m.volume);
      shelf().volumeAt = Date.now();
      if (Number(m.volume) > 0) tellPlayer({ command: "media.volume", volume: 0 });
    } catch {}
  };
  ipc.on("player.message", heard);
  s.volume = undefined;
  s.unhush = () => {
    try {
      ipc.off("player.message", heard);
    } catch {}
  };
};
/**
 * `restore`: TIDAL's player gets the volume its page last asked for (nobody else is going to give it one).
 * Not before the page has been quiet about it for three seconds: the full volume a page starts with is
 * followed by the real one a moment later, and it is that one the player is to get.
 */
const SETTLED_MS = 3000;
const unhush = (restore: boolean) => {
  const s = shelf();
  const stop = s.unhush;
  if (!stop) return;
  s.unhush = undefined;
  const finish = () => {
    try {
      stop();
      const now = shelf();
      // (not if TIDAL's player is being kept silent again meanwhile)
      if (restore && !now.unhush && now.volume !== undefined && Number.isFinite(now.volume)) tellPlayer({ command: "media.volume", volume: now.volume });
      if (!now.unhush) now.volume = undefined;
    } catch {}
  };
  const age = Date.now() - (s.volumeAt ?? 0);
  if (!restore || age >= SETTLED_MS) finish();
  else setTimeout(finish, SETTLED_MS - age);
};

// Every time the plugin is (re)loaded this file runs again with fresh variables, so "the open mixer" can't
// just be a variable here: a new copy of the plugin must be able to close a mixer an earlier copy left
// playing, or it would carry on underneath TIDAL's own player. Mixer pages are found by their address.
// (All but one that is being carried over: that one is its own business, see dropCarried)
const closeAllMixers = () => {
  try {
    const carried = shelf().carried?.view?.webContents;
    for (const contents of getElectron()?.webContents?.getAllWebContents?.() ?? []) {
      try {
        if (!contents.isDestroyed() && contents !== carried && String(contents.getURL()).startsWith(PAGE_URL)) contents.close();
      } catch {}
    }
  } catch {}
};

// A page that isn't shown anywhere is treated by the system as background work: on Windows 11 its
// process is put in efficiency mode, where analysing a track took 10-20 s instead of about one. So the
// mixer's page sits in TIDAL's window as a single transparent pixel, which makes it foreground.
const tidalWindow = () => {
  try {
    const windows = getElectron()?.BrowserWindow?.getAllWindows?.() ?? [];
    return windows.find((w: any) => !w.isDestroyed() && /tidal\.com/.test(String(w.webContents?.getURL?.() ?? ""))) ?? windows.find((w: any) => !w.isDestroyed());
  } catch {
    return undefined;
  }
};
const attach = (view: any) => {
  try {
    const win = tidalWindow();
    if (!win?.contentView?.addChildView) return;
    view.setBackgroundColor?.("#00000000");
    win.contentView.addChildView(view);
    view.setBounds({ x: 0, y: 0, width: 1, height: 1 });
  } catch {}
};
const detach = (view: any) => {
  try {
    for (const win of getElectron()?.BrowserWindow?.getAllWindows?.() ?? []) {
      try {
        if (!win.isDestroyed()) win.contentView?.removeChildView?.(view);
      } catch {}
    }
  } catch {}
};

// Being created with background throttling off isn't enough: the page still ends up treated as hidden
// (it reports itself as such), and its process is then run at about a fifth of the speed. Measured: the
// same loop took 500 ms in the mixer's page and 100 ms in TIDAL's, and a blend took so long to work out
// that it was scheduled seconds after it should have started. Saying it again on the page itself brings
// it straight back to full speed, so that is done once it has loaded and repeated while it lives.
const keepAwake = (contents: any) => {
  try {
    if (contents.isDestroyed()) return;
    contents.setBackgroundThrottling(false);
    // (Normal, not above it: the sound itself is made by a thread the system puts first whatever this says, and what
    // else the page does, taking songs in and measuring them, was put before the game being played in front of TIDAL)
    os.setPriority(contents.getOSProcessId(), os.constants.priority.PRIORITY_NORMAL);
  } catch {}
};

/** The page whose address starts with `address` gives way to everything else on the computer: a vocal separator on the processor uses all of it, and a game in front of TIDAL must not notice */
export const stepBack = async (address: string) => {
  try {
    for (const contents of getElectron()?.webContents?.getAllWebContents?.() ?? [])
      if (!contents.isDestroyed() && /^https:\/\/dj-[a-z]+\.invalid\//.test(address) && String(contents.getURL()).startsWith(address)) os.setPriority(contents.getOSProcessId(), os.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch {}
};

// The mixer is driven from TIDAL's page. When that page goes (it reloads, or its process dies, which a
// page holding a couple of gigabytes does now and then), nothing is left to drive the mixer or to stop
// it. With music playing it is carried over to the page that comes back (see CARRIED OVER); otherwise,
// or when TIDAL itself is closing, the mixer goes when the page does.
const pageGone = (created: Host) => {
  if (host !== created) return;
  const s = shelf();
  let alive = false;
  try {
    alive = !created.gone && !created.view.webContents.isDestroyed();
  } catch {}
  if (!created.snapshot || s.quitting || !alive) return closeHost();
  // Carried: no longer this file's mixer, but not closed
  host = undefined;
  sources.clear();
  created.unfollow?.();
  dropCarried();
  s.carried = { view: created.view, key: created.key, snapshot: created.snapshot, since: Date.now(), awake: created.awake, timer: setTimeout(() => dropCarried(true), CARRY_MS) };
  s.carriedAt = Date.now();
  s.live = false;
  hush();
};
const watchQuit = () => {
  const s = shelf();
  if (s.watchingQuit) return;
  s.watchingQuit = true;
  try {
    // (TIDAL is closing: its window going is not a page to wait for)
    getElectron()?.app?.on("before-quit", () => {
      s.quitting = true;
      dropCarried();
    });
  } catch {}
};
const followPage = (created: Host) => {
  try {
    watchQuit();
    const page = tidalWindow()?.webContents;
    if (!page?.on) return;
    const gone = () => pageGone(created);
    const navigated = (details: any, _url?: string, inPlace?: boolean, mainFrame?: boolean) => {
      if ((details?.isMainFrame ?? mainFrame) && !(details?.isSameDocument ?? inPlace)) gone();
    };
    page.on("render-process-gone", gone);
    page.on("destroyed", gone);
    page.on("did-start-navigation", navigated);
    created.unfollow = () => {
      try {
        page.off("render-process-gone", gone);
        page.off("destroyed", gone);
        page.off("did-start-navigation", navigated);
      } catch {}
    };
  } catch {}
};

const closeHost = () => {
  const current = host;
  host = undefined;
  if (current) {
    shelf().live = false;
    // (a mixer that was picked up and is closed before its session was running: TIDAL's player is let go of)
    unhush(true);
  }
  sources.clear();
  clearInterval(current?.awake);
  current?.unfollow?.();
  try {
    if (current) detach(current.view);
    if (current && !current.view.webContents.isDestroyed()) current.view.webContents.close();
  } catch {}
  closeAllMixers();
};

/** A host around a mixer page: one just made (see openHost) or one carried over (see mixerAdopt) */
const hostFor = (view: any, key: string): Host => {
  const contents = view.webContents;
  let markDead!: (err: Error) => void;
  const died = new Promise<never>((_, reject) => (markDead = reject));
  died.catch(() => {});
  const created: Host = { id: ++hostSeq, view, ready: null!, died, key, snapshot: "" };
  contents.on("render-process-gone", (_: unknown, details: { reason: string }) => {
    clearInterval(created.awake);
    created.gone = details.reason;
    markDead(new Error(`The DJ's mixer stopped (${details.reason})`));
    if (host === created) closeHost();
  });
  // (Closed by something other than this module: just as gone. Left as "still there", the session kept
  // waiting for a mixer that would never answer, with TIDAL's own player muted: silence)
  contents.once("destroyed", () => {
    clearInterval(created.awake);
    created.gone ??= "closed";
    markDead(new Error("The DJ's mixer was closed"));
    if (host === created) closeHost();
  });
  return created;
};

const openHost = (pageSource: string): Host => {
  const { WebContentsView } = getElectron();
  const view = new WebContentsView({
    webPreferences: {
      session: getSession(),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      spellcheck: false,
      // It has no window to click in: audio must be allowed to start on its own
      autoplayPolicy: "no-user-gesture-required",
    },
  });
  const contents = view.webContents;
  attach(view);
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-navigate", (event: any) => event.preventDefault());
  const created = hostFor(view, keyOf(pageSource));
  const { died } = created;
  created.ready = Promise.race([
    (async () => {
      await contents.loadURL(PAGE_URL);
      // A page nobody can see gets background priority from the system; this one is making the sound
      keepAwake(contents);
      created.awake = setInterval(() => (contents.isDestroyed() ? clearInterval(created.awake) : keepAwake(contents)), 10000);
      await contents.executeJavaScript(pageSource, true);
    })(),
    died,
  ]);
  created.ready.catch(() => host === created && closeHost());
  followPage(created);
  return created;
};

// ------------------ API (called from TIDAL's page) ------------------
/**
 * Opens a fresh mixer (closing any earlier one) and returns its id. Calls and the close carry that id: a
 * session that is still winding down can then neither drive nor close the mixer of the one that replaced it
 * (that happened: the new session was left with no mixer while TIDAL's own player stayed muted).
 */
export const mixerOpen = async (pageSource: string) => {
  if (!getElectron()) throw new Error("The DJ's mixer can't run in this version of TidaLuna");
  dropCarried();
  closeHost();
  const created = (host = openHost(pageSource));
  await created.ready;
  return created.id;
};

/** Where the mixer page can fetch a track's audio from. One use */
export const mixerTrackUrl = async (token: string, source: TrackSource) => {
  sources.set(token, source);
  return `${PAGE_URL}track/${token}`;
};

/** Calls the mixer; the reply is JSON (see mixer.page.js) */
export const mixerCall = async (method: string, argsJson: string, id?: number): Promise<string> => {
  const current = host;
  if (!current || (id !== undefined && current.id !== id)) return JSON.stringify({ ok: false, error: "The DJ's mixer isn't running", gone: true });
  try {
    await current.ready;
    return (await Promise.race([current.view.webContents.executeJavaScript(`window.__mixer.call(${JSON.stringify(method)}, ${argsJson})`, true), current.died])) as string;
  } catch (err: any) {
    return JSON.stringify({ ok: false, error: String(err?.message ?? err), gone: !host || host !== current || !!current.gone });
  }
};

/** Closes the mixer with this id, if it's still the open one. Without an id: whatever is open, and one that was being carried over */
export const mixerClose = async (id?: number) => {
  if (id !== undefined && host && host.id !== id) return;
  if (id === undefined) dropCarried();
  closeHost();
};

/**
 * What the session would need to pick this mixer up again if TIDAL's page went right now (see CARRIED
 * OVER). Sent whenever it changes; "": nothing worth carrying (nothing playing, or the session is ending).
 */
export const mixerCarry = async (snapshot: string, id: number) => {
  if (!host || host.id !== id) return;
  host.snapshot = snapshot;
  shelf().live = !!snapshot;
  // (a session that says so is running, and has TIDAL's player silent itself)
  if (snapshot) unhush(false);
};

/**
 * A mixer left playing by the page that went, if there is one and it is the same mixer page as
 * `pageSource` (an update of the plugin in between changes what the page understands: that one is closed).
 * Returns what its session knew, and for how long it has been on its own (ms).
 */
export const mixerCarried = async (pageSource: string): Promise<{ snapshot: string; alone: number } | null> => {
  const c = shelf().carried;
  if (!c) return null;
  let alive = false;
  try {
    alive = !c.view.webContents.isDestroyed() && !c.view.webContents.isCrashed();
  } catch {}
  if (!alive || c.key !== keyOf(pageSource)) {
    dropCarried(alive);
    return null;
  }
  return { snapshot: c.snapshot, alone: Date.now() - c.since };
};

/** Takes the carried mixer as this page's own: it is driven from here from now on. Returns its id (see mixerOpen) */
export const mixerAdopt = async () => {
  const c = shelf().carried;
  if (!c) throw new Error("There is no mixer to pick up");
  // (anything else that is open goes first, while the carried one is still marked as such: see closeAllMixers)
  closeHost();
  shelf().carried = undefined;
  clearTimeout(c.timer);
  clearInterval(c.awake);
  // The page fetches its audio from this file's own handler (the one an earlier load put there knows nothing of this load's tracks)
  getSession();
  const created = hostFor(c.view, c.key);
  created.ready = Promise.resolve();
  const contents = c.view.webContents;
  // (TIDAL makes a new window when its page has died: the mixer's pixel moves into it)
  detach(c.view);
  attach(c.view);
  keepAwake(contents);
  created.awake = setInterval(() => (contents.isDestroyed() ? clearInterval(created.awake) : keepAwake(contents)), 10000);
  // The session that knew this mixer is gone, but what it knew still holds until the new one says otherwise
  created.snapshot = c.snapshot;
  shelf().live = true;
  host = created;
  followPage(created);
  return created.id;
};

// ------------------ TIDAL'S PLAYER IN SHARED MODE ------------------
// In exclusive mode TIDAL's player keeps the output device to itself and pays no heed to its volume: the
// mixer is then heard nowhere (or on another device, alongside TIDAL's own player at full volume). Asking
// TIDAL's page to switch modes doesn't hold: the page, or a plugin that keeps settings applied, puts exclusive
// mode straight back. So the switch is made where the page's commands reach the player: while the DJ plays,
// a device chosen in exclusive mode is opened in shared mode instead. The page goes on showing exclusive
// mode as on, and when the DJ stops the player gets the device the way the page last asked for it.
// The hook stays on TIDAL's Player class for the life of the app (a plugin reload finds it by its mark);
// what it does is decided by the state on the shelf, which every load shares.
type ShareState = { on: boolean; wanted?: string; hooked?: boolean };
const SHARE = Symbol.for("visiuun.dj.playerShare");
const shareState = (): ShareState => {
  const app = getElectron()?.app;
  if (!app) return { on: false };
  return (app[SHARE] ??= { on: false });
};
const MARK = Symbol.for("visiuun.dj.sendHook");
const hookPlayer = (state: ShareState) => {
  if (state.hooked) return true;
  const app = getElectron()?.app;
  if (!app) return false;
  const file = path.join(path.dirname(String(app.getAppPath())), "original.asar", "app", "main", "playback", "player", "Player.js");
  // (read through descriptors: Luna hands out its modules wrapped, and calling through the wrapper would ask
  // you about TIDAL's own code; the descriptors give the real class)
  const mod = runtimeRequire(file);
  const cls = Object.getOwnPropertyDescriptor(mod, "default")?.value;
  const proto = cls && Object.getOwnPropertyDescriptor(cls, "prototype")?.value;
  const orig = proto && Object.getOwnPropertyDescriptor(proto, "send")?.value;
  if (typeof orig !== "function") return false;
  if (!orig[MARK]) {
    const send = function (this: unknown, message: string) {
      try {
        const s = shareState();
        const m = JSON.parse(String(message));
        if (m?.command === "media.device.select") {
          if (s.on && m.options?.mode === "exclusive") {
            s.wanted = String(message);
            message = JSON.stringify({ ...m, options: { ...m.options, mode: "shared" } });
          } else s.wanted = undefined;
        }
      } catch {}
      return orig.call(this, message);
    };
    (send as any)[MARK] = true;
    Object.defineProperty(proto, "send", { value: send, writable: true, configurable: true });
  }
  state.hooked = true;
  return true;
};
/**
 * `on`: TIDAL's player is kept in shared mode (and `select`, the page's own choice of device, is made again,
 * which opens it shared). Off: the device the page last chose in exclusive mode is opened exclusively again.
 * Returns whether the player is held in shared mode.
 */
export const playerShared = async (on: boolean, select?: string) => {
  try {
    const s = shareState();
    if (!hookPlayer(s)) return false;
    if (on) {
      s.on = true;
      if (select) tellPlayer(JSON.parse(select));
      return true;
    }
    if (!s.on) return false;
    s.on = false;
    const wanted = s.wanted;
    s.wanted = undefined;
    if (wanted) tellPlayer(JSON.parse(wanted));
    return false;
  } catch {
    return false;
  }
};

// ------------------ LUNA'S QUESTIONS ------------------
/** Has Luna ask now, all at once, about every module this file uses (see access.ts): false if one was blocked */
export const askAccess = async () =>
  tryAccess([
    () => stat(dataDir()),
    () => new HttpsAgent(),
    () => os.platform(),
    () => runtimeRequire("electron").app.getVersion(),
  ]);
