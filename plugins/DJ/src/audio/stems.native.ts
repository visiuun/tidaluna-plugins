// Runs in the Electron main process. A mashup needs one song's voice without its band and another's
// band without its voice, and taking a voice out of a record is a neural network's job (see stems.js).
// Like the DJ's own voice, it runs in a hidden page with a process of its own: it needs most of a
// gigabyte while it works, which TIDAL's 32-bit page doesn't have to spare, and if it ever falls over
// it takes nothing with it. The page is closed when it has been idle for a while.
//
// The network (30 MB) and the runtime it runs on (onnxruntime-web, 11 MB) are downloaded once, kept in
// the DJ's data folder, and have to match the checksums below. So is the network that takes a song apart
// into drums, bass, voice and the rest for the full screen's instrument sliders (43 MB), the first time those are used,
// and where there is a graphics card the newer runtime that network is fast on (29 MB).
import { createHash } from "crypto";
import { createReadStream, createWriteStream } from "fs";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "fs/promises";
import { get as httpsGet } from "https";
import path from "path";
import { Readable } from "stream";
import { dataDir } from "../store.native";
import { Agent as HttpsAgent } from "https";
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

const HOST = "dj-stems.invalid";
const PAGE_URL = `https://${HOST}/`;
// (Kept on disk, for one thing: what the graphics card's driver makes of the networks. Made afresh every time this page
// was opened, which is for nearly every song, that took five seconds, and for two of them nothing on TIDAL's screen
// moved. Kept, it is one second and a tenth. The networks themselves are kept by this module)
const PARTITION = "persist:visiuun-dj-stems";
const ORT = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/";
const ORT_NEW = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/";
/** Everything the page may load, by the name it asks for it under: where it comes from and what it must be */
const FILES: Record<string, { url: string; sha256: string; type: string }> = {
  "ort.wasm.min.mjs": { url: `${ORT}ort.wasm.min.mjs`, sha256: "f53ed4792e758e7232f779d479eb8931b97ff3ab2e3b9a33ee00d1251ffdaad6", type: "text/javascript" },
  "ort-wasm-simd-threaded.mjs": { url: `${ORT}ort-wasm-simd-threaded.mjs`, sha256: "745eb7c0ce6f18a6aa521971b2877babc7ffb27eecb58ab3bc6e5ef4692672e8", type: "text/javascript" },
  "ort-wasm-simd-threaded.wasm": { url: `${ORT}ort-wasm-simd-threaded.wasm`, sha256: "207d02be4591c156b0a98f024f3d58005b5b04c92274d759fb390338c63559ea", type: "application/wasm" },
  // The same runtime with the graphics card (WebGPU): about 30 times faster at this network. Only fetched
  // where there is a graphics card to use (see THE GRAPHICS CARD)
  "ort.webgpu.min.mjs": { url: `${ORT}ort.webgpu.min.mjs`, sha256: "e1a0817ac08d5a6ade7f229754c2aecd444bff0bd22c259ca148a04b9f9e9f65", type: "text/javascript" },
  "ort-wasm-simd-threaded.jsep.mjs": { url: `${ORT}ort-wasm-simd-threaded.jsep.mjs`, sha256: "2fb14505d39926e4c544de8c57fe59a2f2bc74caba6f71890be9afecc5046758", type: "text/javascript" },
  "ort-wasm-simd-threaded.jsep.wasm": { url: `${ORT}ort-wasm-simd-threaded.jsep.wasm`, sha256: "185b0861a6cd6cbdfb057289338090436483cc59e10a7bc83bd167b15531a51b", type: "application/wasm" },
  // A newer runtime for the graphics card, for the network that takes a song apart only (parts.onnx below): it is
  // eight times faster at that one than the runtime above, which the voice stays on (it is what mashups were tuned with)
  "ort31.webgpu.min.mjs": { url: `${ORT_NEW}ort.webgpu.min.mjs`, sha256: "329cd956772397a1aedd668e911195d39afefb182f6fc14aafa4f08ac8d8f379", type: "text/javascript" },
  "ort-wasm-simd-threaded.asyncify.mjs": { url: `${ORT_NEW}ort-wasm-simd-threaded.asyncify.mjs`, sha256: "59cf781530e1a16df2a291d78798e3ec1152467edaec402d6f9599d85047c302", type: "text/javascript" },
  "ort-wasm-simd-threaded.asyncify.wasm": { url: `${ORT_NEW}ort-wasm-simd-threaded.asyncify.wasm`, sha256: "ca319e9539cd0f1e291cf56074760121eaf39650f5dbf84b6e52c07f4b2944ec", type: "application/wasm" },
  // UVR5's "MDX-Net 1 (9.7)" vocal model, from the project's own model repository
  "model.onnx": {
    url: "https://github.com/TRvlvr/model_repo/releases/download/all_public_uvr_models/UVR_MDXNET_1_9703.onnx",
    sha256: "229ad3bb96a037e89d8ed86732d6d3675856e6a07c3e3f02896eac01ec7ee4be",
    type: "application/octet-stream",
  },
  // SCNet (starrytong/SCNet, MIT: drums, bass, the rest and voice in one go), its MUSDB18-HQ weights as an ONNX file
  // this runtime can run (elicwhite/scnet-browser-onnx, at the commit named)
  "parts.onnx": {
    url: "https://huggingface.co/elicwhite/scnet-browser-onnx/resolve/3402761519775515d44f7eaa35e39333d55298e5/scnet_base.onnx",
    sha256: "29137273515c3f10dc69e22a84a63bfc09b71abdf27cf801da463e0644870ade",
    type: "application/octet-stream",
  },
};
// (GitHub hands a release file over to its storage hosts, and so does Hugging Face)
const isAllowed = (url: URL, redirected = false) =>
  url.protocol === "https:" &&
  (["cdn.jsdelivr.net", "github.com", "huggingface.co"].includes(url.hostname) || (redirected && /(^|\.)(githubusercontent\.com|hf\.co|huggingface\.co)$/.test(url.hostname)));
const IDLE_MS = 3 * 60_000;
const JOB_TIMEOUT_MS = 4 * 60_000;

// ------------------ SOUND ON ITS WAY BETWEEN PAGES ------------------
// The mixer's page hands a stretch of sound over and takes the voice back; both go through here as plain
// bytes (posted and fetched by the pages, each once). They are kept as files for the few seconds between:
// the mixer's side of this and the separator's are separate copies of this module with nothing in memory
// in common (a list kept on the global object was simply not there for the other one).
const blobDir = () => path.join(dataDir(), "handover");
const blobFile = (id: string) => path.join(blobDir(), `${id}.bin`);
export const putBlob = async (id: string, data: Uint8Array) => {
  await mkdir(blobDir(), { recursive: true });
  // (Whatever was left behind by something that never came back for it)
  const now = Date.now();
  for (const name of await readdir(blobDir()).catch(() => [] as string[])) {
    const file = path.join(blobDir(), name);
    const age = now - ((await stat(file).catch(() => null))?.mtimeMs ?? now);
    if (age > 5 * 60_000) await rm(file, { force: true });
  }
  await writeFile(blobFile(id), data);
};
export const takeBlob = async (id: string) => {
  try {
    const data = await readFile(blobFile(id));
    await rm(blobFile(id), { force: true });
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  } catch {
    return undefined;
  }
};
/** Answers a page's request for /blob/<id> (POST leaves one, GET picks it up); undefined if it is no such request */
export const blobRoute = async (req: Request, url: URL): Promise<Response | undefined> => {
  const id = url.pathname.match(/^\/blob\/([\w.-]{1,80})$/)?.[1];
  if (!id) return undefined;
  if (req.method === "POST") {
    await putBlob(id, new Uint8Array(await req.arrayBuffer()));
    return new Response("ok");
  }
  const data = await takeBlob(id);
  if (!data) return new Response(null, { status: 404 });
  return new Response(data as BodyInit, { headers: { "content-type": "application/octet-stream", "content-length": String(data.byteLength) } });
};

// ------------------ DOWNLOADS (kept on disk) ------------------
const modelDir = () => path.join(dataDir(), "models");
let downloading: { got: number; total: number } | undefined;
const downloadTo = (url: string, file: string, redirects = 6): Promise<number> =>
  new Promise((resolve, reject) => {
    httpsGet(url, { headers: { "user-agent": "Mozilla/5.0" } }, (res) => {
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume();
        if (redirects <= 0) return reject(new Error(`Too many redirects for ${url}`));
        const next = new URL(res.headers.location, url);
        if (!isAllowed(next, true)) return reject(new Error(`Download of ${url} was sent somewhere unexpected (${next.hostname})`));
        return resolve(downloadTo(next.href, file, redirects - 1));
      }
      if (status < 200 || status >= 300) {
        res.resume();
        return resolve(status);
      }
      const total = Number(res.headers["content-length"]) || 0;
      const progress = total > 5e6 ? (downloading = { got: 0, total }) : undefined;
      const done = () => {
        if (downloading === progress) downloading = undefined;
      };
      const out = createWriteStream(file);
      let received = 0;
      res.on("data", (chunk: Uint8Array) => {
        received += chunk.length;
        if (progress) progress.got = received;
      });
      res.on("error", (err) => (done(), out.destroy(), reject(err)));
      out.on("error", (err) => (done(), res.destroy(), reject(err)));
      out.on("finish", () => {
        done();
        if (total && received !== total) reject(new Error(`Download of ${url} was cut short`));
        else resolve(status);
      });
      res.pipe(out);
    }).on("error", reject);
  });
const sha256Of = (file: string) =>
  new Promise<string>((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(file)
      .on("data", (chunk) => hash.update(chunk))
      .on("error", reject)
      .on("end", () => resolve(hash.digest("hex")));
  });
const inflight = new Map<string, Promise<string>>();
/** The local copy of one of FILES, downloaded and checked first if it isn't there yet */
const localFile = (name: string) => {
  const running = inflight.get(name);
  if (running) return running;
  const job = (async () => {
    const spec = FILES[name];
    const file = path.join(modelDir(), `stems-${spec.sha256.slice(0, 16)}`);
    if (await stat(file).catch(() => null)) return file;
    await mkdir(modelDir(), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      const status = await downloadTo(spec.url, tmp);
      if (status < 200 || status >= 300) throw new Error(`Couldn't download ${name} (HTTP ${status})`);
      if ((await sha256Of(tmp)) !== spec.sha256) throw new Error(`The downloaded ${name} doesn't match its checksum`);
      await rename(tmp, file);
    } catch (err) {
      await rm(tmp, { force: true });
      throw err;
    }
    return file;
  })().finally(() => inflight.delete(name));
  inflight.set(name, job);
  return job;
};

// ------------------ THE PAGE ------------------
// Cross-origin isolated, which is what lets the network use several CPU threads
const ISOLATION = { "cross-origin-opener-policy": "same-origin", "cross-origin-embedder-policy": "require-corp" };
let handlerInstalled = false;
const getSession = () => {
  const { session } = getElectron();
  const ses = session.fromPartition(PARTITION);
  if (handlerInstalled) return ses;
  if (ses.protocol.isProtocolHandled?.("https")) ses.protocol.unhandle("https");
  ses.protocol.handle("https", async (req: Request) => {
    const url = new URL(req.url);
    if (url.hostname !== HOST) return new Response(null, { status: 403 });
    if (url.pathname === "/") return new Response("<!doctype html><meta charset=utf-8><title>DJ stems</title>", { headers: { "content-type": "text/html", ...ISOLATION } });
    try {
      const blob = await blobRoute(req, url);
      if (blob) return blob;
      const name = url.pathname.match(/^\/lib\/([\w.-]+)$/)?.[1];
      if (!name || !FILES[name]) return new Response(null, { status: 404 });
      const file = await localFile(name);
      const size = (await stat(file)).size;
      return new Response(Readable.toWeb(createReadStream(file)) as unknown as BodyInit, {
        headers: { "content-type": FILES[name].type, "content-length": String(size), "cross-origin-resource-policy": "same-origin", ...ISOLATION },
      });
    } catch (err: any) {
      return new Response(String(err?.message ?? err), { status: 502 });
    }
  });
  handlerInstalled = true;
  return ses;
};

type Host = { view: any; ready: Promise<void>; died: Promise<never>; awake?: ReturnType<typeof setInterval> };
let host: Host | undefined;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
let running = 0;

const closeHost = () => {
  clearTimeout(idleTimer);
  idleTimer = undefined;
  const current = host;
  host = undefined;
  clearInterval(current?.awake);
  try {
    if (current && !current.view.webContents.isDestroyed()) current.view.webContents.close();
  } catch {}
};
/** Pages left open by an earlier copy of the plugin (found by address: its variables are gone) */
const closeStrays = () => {
  try {
    for (const contents of getElectron()?.webContents?.getAllWebContents?.() ?? []) {
      try {
        if (!contents.isDestroyed() && String(contents.getURL()).startsWith(PAGE_URL) && contents !== host?.view.webContents) contents.close();
      } catch {}
    }
  } catch {}
};

const openHost = (pageSource: string): Host => {
  const { WebContentsView } = getElectron();
  const view = new WebContentsView({
    webPreferences: { session: getSession(), sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false, spellcheck: false },
  });
  const contents = view.webContents;
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-navigate", (event: any) => event.preventDefault());
  let markDead!: (err: Error) => void;
  const died = new Promise<never>((_, reject) => (markDead = reject));
  died.catch(() => {});
  const created: Host = { view, ready: null!, died };
  contents.on("render-process-gone", (_: unknown, details: { reason: string }) => {
    clearInterval(created.awake);
    markDead(new Error(`The vocal separator stopped (${details.reason})`));
    if (host === created) closeHost();
  });
  // (Said on the page itself and repeated: a hidden page is otherwise run at a fraction of the speed, see mixer.native.ts)
  const keepAwake = () => {
    try {
      if (contents.isDestroyed()) clearInterval(created.awake);
      else contents.setBackgroundThrottling(false);
    } catch {}
  };
  created.ready = Promise.race([
    (async () => {
      await contents.loadURL(PAGE_URL);
      keepAwake();
      created.awake = setInterval(keepAwake, 10000);
      await contents.executeJavaScript(pageSource, true);
    })(),
    died,
  ]);
  created.ready.catch(() => host === created && closeHost());
  return created;
};

// ------------------ THE GRAPHICS CARD ------------------
// On the graphics card a voice is taken out many times faster than on the processor, and everything else on the
// computer goes on as before. Chromium only lets a page use the card for this (WebGPU) when it is started with
// --enable-unsafe-webgpu, and TIDAL isn't: a mashup had the whole processor to itself for minutes, with games
// stuttering, on computers whose graphics chip would have done it in passing. The switch is read whenever the graphics
// process starts, so it is set here, and that process started again: TIDAL's picture blinks, once, and the sound
// (another process) doesn't notice. Done once while TIDAL is open, the first time it is needed, and only where the
// "Use the graphics card" setting is on (see Settings.tsx).
const CARD_SWITCH = "enable-unsafe-webgpu";
const CARD = Symbol.for("visiuun.dj.card");
/** `on`: pages may use the graphics card (if there is one that can). `switched`: that was done just now. `why`: why not */
export type Card = { on: boolean; switched?: boolean; why?: string };
const switchOn = async (): Promise<Card> => {
  const { app, WebContentsView } = getElectron();
  if (app.commandLine.hasSwitch(CARD_SWITCH)) return { on: true };
  // (TIDAL draws on the processor: there is no card to use, or a driver Chromium doesn't trust)
  const status = String(app.getGPUFeatureStatus?.()?.gpu_compositing ?? "");
  if (!status.startsWith("enabled")) return { on: false, why: `TIDAL doesn't draw on the graphics card (${status || "unknown"})` };
  app.commandLine.appendSwitch(CARD_SWITCH);
  const view = new WebContentsView({ webPreferences: { partition: PARTITION, sandbox: true, contextIsolation: true, nodeIntegration: false } });
  try {
    await new Promise<void>((resolve, reject) => {
      const done = () => {
        clearTimeout(timer);
        app.off("child-process-gone", gone);
      };
      const gone = (_: unknown, details: { type: string }) => {
        if (details.type !== "GPU") return;
        done();
        resolve();
      };
      const timer = setTimeout(() => (done(), reject(new Error("the graphics process didn't start again"))), 4000);
      app.on("child-process-gone", gone);
      // (Chromium's own address for ending its graphics process; it starts a new one by itself)
      view.webContents.loadURL("chrome://gpucrash").catch(() => {});
    });
    await new Promise((r) => setTimeout(r, 900));
    return { on: true, switched: true };
  } catch (err: any) {
    app.commandLine.removeSwitch?.(CARD_SWITCH);
    return { on: false, why: String(err?.message ?? err) };
  } finally {
    try {
      if (!view.webContents.isDestroyed()) view.webContents.close();
    } catch {}
  }
};
/** Sees to it that pages may use the graphics card (see above) */
export const stemsCard = async (): Promise<Card> => {
  const app = getElectron()?.app;
  if (!app) return { on: false, why: "not available in this version of TidaLuna" };
  // (once, whatever came of it: kept where a reload of the plugin finds it)
  const job: Promise<Card> = (app[CARD] ??= switchOn().catch((err) => ({ on: false, why: String(err?.message ?? err) })));
  const r = await job;
  const answer = { on: !!r.on, switched: !!r.switched, why: r.why };
  if (r.switched) app[CARD] = Promise.resolve({ on: true });
  return answer;
};

const withTimeout = <T>(promise: Promise<T>, ms: number, what: string) =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms / 1000}s`)), ms);
    promise.then(resolve, reject).finally(() => clearTimeout(timer));
  });

const inPage = async <T>(pageSource: string, code: string, what: string): Promise<T> => {
  if (!getElectron()) throw new Error("Mashups aren't available in this version of TidaLuna");
  clearTimeout(idleTimer);
  running++;
  if (!host) closeStrays();
  const current = (host ??= openHost(pageSource));
  try {
    await withTimeout(current.ready, JOB_TIMEOUT_MS, "Starting the vocal separator");
    return (await withTimeout(Promise.race([current.view.webContents.executeJavaScript(code, true), current.died]), JOB_TIMEOUT_MS, what)) as T;
  } catch (err) {
    if (host === current) closeHost();
    throw err;
  } finally {
    running--;
    if (running === 0 && host) {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(closeHost, IDLE_MS);
    }
  }
};

// ------------------ API (called from TIDAL's page) ------------------
/** Gets the separator ready: its files downloaded (once) and the network loaded */
export const stemsReady = (pageSource: string) => inPage<{ threads: number; ms: number; backend?: string; /** on the graphics card: how long one piece takes the network there (ms) */ run?: number }>(pageSource, "window.__stems.ready()", "Loading the vocal separator");

/** Takes the voice out of the sound left under `job` (see blobRoute); the voice is left under `${job}.v` */
export const stemsSeparate = (pageSource: string, job: string) =>
  inPage<{ ms: number; seconds: number; threads: number }>(pageSource, `window.__stems.separate(${JSON.stringify(String(job).replace(/[^\w.-]/g, ""))})`, "Separating the vocals");

/** Gets the network that takes a song apart ready (downloaded the first time: 43 MB, and 29 MB of runtime where there is a graphics card) */
export const stemsPartsReady = (pageSource: string) => inPage<{ threads: number; ms: number; backend?: string; /** why it can't be done on this computer, where it can't */ unable?: string }>(pageSource, "window.__stems.partsReady()", "Loading the network that takes a song apart");

/**
 * Takes the sound left under `job` apart: of it, `keep` samples from sample `lead` on are answered for, their drums
 * left under `${job}.d`, their bass under `${job}.b` and their voice under `${job}.v`
 */
export const stemsTakeApart = (pageSource: string, job: string, lead: number, keep: number) =>
  inPage<{ ms: number; seconds: number; threads: number; net?: number; backend?: string }>(pageSource, `window.__stems.takeApart(${JSON.stringify(String(job).replace(/[^\w.-]/g, ""))}, ${Math.round(Number(lead)) || 0}, ${Math.round(Number(keep)) || 0})`, "Taking the song apart");

/** How far along it is: downloading its files (0-100), or through the piece it is working on (0-1) */
export const stemsProgress = async () => {
  let page: { stage?: string; progress?: number } = {};
  try {
    if (host && !host.view.webContents.isDestroyed()) page = (await host.view.webContents.executeJavaScript("window.__stems ? { stage: window.__stems.state.stage, progress: window.__stems.state.progress } : {}", true)) ?? {};
  } catch {}
  return { ...page, downloading: downloading ? Math.round((downloading.got / Math.max(1, downloading.total)) * 100) : undefined };
};

export const stemsClose = async () => {
  closeHost();
  closeStrays();
};

// ------------------ LUNA'S QUESTIONS ------------------
/** Has Luna ask now, all at once, about every module this file uses (see access.ts): false if one was blocked */
export const askAccess = async () =>
  tryAccess([
    () => stat(dataDir()),
    () => new HttpsAgent(),
    () => runtimeRequire("electron").app.getVersion(),
  ]);
