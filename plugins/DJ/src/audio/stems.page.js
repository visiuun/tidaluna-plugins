// The hidden page that takes voices out of music for the DJ's mashups (see stems.native.ts, which opens
// it, and stems.js, which this text is put after and which does the work). It is handed sound as plain
// 16-bit stereo under an address of its own, and leaves the voice it found under another. For the full screen's
// instrument sliders it takes a stretch apart as well, with a network of its own: drums, bass and voice (see takeApart).
(() => {
  "use strict";
  if (window.__stems) return;
  const state = { stage: "idle", progress: 0 };
  let ort;
  let session;
  let loading;
  let backend = "wasm";
  let once;
  const hasGpu = async () => {
    if (window.__noCard) return false;
    try {
      // (a card that is only the processor pretending to be one is slower than the processor itself)
      const adapter = await navigator.gpu?.requestAdapter();
      return !!adapter && !(adapter.info?.isFallbackAdapter ?? adapter.isFallbackAdapter);
    } catch {
      return false;
    }
  };
  // The runtime on the processor: on most of it, not all (the music is playing meanwhile)
  let cpu;
  const onProcessor = () =>
    (cpu ??= (async () => {
      const o = await import(location.origin + "/lib/ort.wasm.min.mjs");
      o.env.wasm.wasmPaths = location.origin + "/lib/";
      o.env.wasm.numThreads = self.crossOriginIsolated ? Math.max(2, Math.min(8, (navigator.hardwareConcurrency || 4) - 2)) : 1;
      return o;
    })().catch((err) => {
      cpu = undefined;
      throw err;
    }));
  const ready = () =>
    (loading ??= (async () => {
      const t0 = performance.now();
      state.stage = "loading";
      const res = await fetch("/lib/model.onnx");
      if (!res.ok) throw new Error((await res.text().catch(() => "")) || "Couldn't get the separation model (HTTP " + res.status + ")");
      const model = new Uint8Array(await res.arrayBuffer());
      // On the graphics card where there is one (about 30 times faster, and the processor is left to the
      // music), else on most of the processor, not all of it: the music is playing meanwhile
      if (await hasGpu()) {
        try {
          ort = await import(location.origin + "/lib/ort.webgpu.min.mjs");
          ort.env.wasm.wasmPaths = location.origin + "/lib/";
          ort.env.wasm.numThreads = 1;
          session = await ort.InferenceSession.create(model, { executionProviders: ["webgpu"], graphOptimizationLevel: "all" });
          // (its first run sets the card up, some seconds: done now, not in the middle of a mashup)
          const n = Stems.SHAPE.reduce((a, b) => a * b, 1);
          const warm = () => session.run({ [session.inputNames[0]]: new ort.Tensor("float32", new Float32Array(n), Stems.SHAPE) });
          await warm();
          // (...and its second is how fast it is from then on, which is what a mashup is planned by)
          const t = performance.now();
          await warm();
          once = Math.round(performance.now() - t);
          if (once > 7000) throw new Error("it takes " + once + " ms a piece");
          backend = "webgpu";
        } catch (err) {
          console.warn("Vocal separator: the graphics card didn't work out, using the processor", err);
          session = undefined;
        }
      }
      if (!session) {
        ort = await onProcessor();
        session = await ort.InferenceSession.create(model, { executionProviders: ["wasm"], graphOptimizationLevel: "all" });
        backend = "wasm";
      }
      state.stage = "ready";
      return { threads: ort.env.wasm.numThreads, ms: Math.round(performance.now() - t0), backend, run: once };
    })().catch((err) => {
      loading = undefined;
      state.stage = "idle";
      throw err;
    }));
  const run = async (picture) => {
    const out = await session.run({ [session.inputNames[0]]: new ort.Tensor("float32", picture, Stems.SHAPE) });
    return out[session.outputNames[0]].data;
  };
  // (The network's answer comes out a touch quiet: measured against a known voice, by this much)
  const LEVEL = 1.02;
  let queue = Promise.resolve();
  const separate = (job) => {
    const mine = queue.then(async () => {
      await ready();
      const t0 = performance.now();
      const res = await fetch("/blob/" + job);
      if (!res.ok) throw new Error("The sound to separate isn't there (" + job + ")");
      const pcm = new Int16Array(await res.arrayBuffer());
      const n = pcm.length >> 1;
      const left = new Float32Array(n);
      const right = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        left[i] = pcm[2 * i] / 32768;
        right[i] = pcm[2 * i + 1] / 32768;
      }
      state.stage = "separating";
      state.progress = 0;
      try {
        const voice = await Stems.separate(left, right, run, LEVEL, (p) => (state.progress = p));
        const out = new Int16Array(2 * n);
        for (let i = 0; i < n; i++) {
          out[2 * i] = Math.max(-32768, Math.min(32767, Math.round(voice.left[i] * 32768)));
          out[2 * i + 1] = Math.max(-32768, Math.min(32767, Math.round(voice.right[i] * 32768)));
        }
        const put = await fetch("/blob/" + job + ".v", { method: "POST", body: out.buffer });
        if (!put.ok) throw new Error("Couldn't hand the voice back");
      } finally {
        state.stage = "ready";
      }
      return { ms: Math.round(performance.now() - t0), seconds: n / 44100, threads: ort.env.wasm.numThreads, backend };
    });
    queue = mine.catch(() => {});
    return mine;
  };
  // ------------------ A SONG TAKEN APART ------------------
  // The network that does it (an SCNet, 43 MB: see stems.js) runs on the graphics card where there is one, with a
  // newer runtime than the voice's (1.31, fetched for this): eleven seconds of song take a little over two there, and
  // the voice's runtime (1.20) takes seventeen on the same card. Without a card it runs on the processor, where they
  // take three or four and 1.3 GB of memory. A 32-bit TIDAL (Windows') has no such room: there is no way then, and that is said.
  let parts;
  let partsLoading;
  /** Whether a page may have the memory the network needs on the processor (a 32-bit one may have 1 GB and no more) */
  const roomOnProcessor = () => {
    try {
      new WebAssembly.Memory({ initial: 22000 });
      return true;
    } catch {
      return false;
    }
  };
  const partsReady = () =>
    (partsLoading ??= (async () => {
      const t0 = performance.now();
      const card = await hasGpu();
      if (!card && !roomOnProcessor()) return { unable: "no graphics card to use, and not the memory to do it on the processor", threads: 0, ms: 0, backend: "none" };
      const res = await fetch("/lib/parts.onnx");
      if (!res.ok) throw new Error((await res.text().catch(() => "")) || "Couldn't get the network that takes a song apart (HTTP " + res.status + ")");
      const model = new Uint8Array(await res.arrayBuffer());
      const shape = Stems.parts().SHAPE;
      if (card) {
        try {
          const o = await import(location.origin + "/lib/ort31.webgpu.min.mjs");
          o.env.wasm.wasmPaths = location.origin + "/lib/";
          o.env.wasm.numThreads = 1;
          const session = await o.InferenceSession.create(model, { executionProviders: ["webgpu"], graphOptimizationLevel: "all" });
          // (its first run sets the card up, some seconds: done now, not when a slider is moved)
          await session.run({ [session.inputNames[0]]: new o.Tensor("float32", new Float32Array(shape.reduce((a, b) => a * b, 1)), shape) });
          parts = { ort: o, session, backend: "webgpu" };
        } catch (err) {
          console.warn("Taking a song apart: the graphics card didn't work out", err);
          if (!roomOnProcessor()) return { unable: "the graphics card didn't work out (" + String((err && err.message) || err).slice(0, 120) + "), and there isn't the memory to do it on the processor", threads: 0, ms: 0, backend: "none" };
        }
      }
      if (!parts) {
        const o = await onProcessor();
        parts = { ort: o, session: await o.InferenceSession.create(model, { executionProviders: ["wasm"], graphOptimizationLevel: "all" }), backend: "wasm" };
      }
      return { threads: parts.ort.env.wasm.numThreads, ms: Math.round(performance.now() - t0), backend: parts.backend };
    })().catch((err) => {
      partsLoading = undefined;
      throw err;
    }));
  /**
   * Takes the sound left under `job` apart. Of what was handed over, `keep` samples from sample `lead` on are
   * answered for (the rest was there for the network to hear what is around them): their drums are left under
   * `job`.d, their bass under `job`.b and their voice under `job`.v. What else there is in the song is what is left
   * of it without those three.
   */
  const takeApart = (job, lead, keep) => {
    const mine = queue.then(async () => {
      const able = await partsReady();
      if (able.unable) throw new Error("A song can't be taken apart here: " + able.unable);
      const t0 = performance.now();
      const res = await fetch("/blob/" + job);
      if (!res.ok) throw new Error("The sound to take apart isn't there (" + job + ")");
      const pcm = new Int16Array(await res.arrayBuffer());
      const n = pcm.length >> 1;
      lead = Math.max(0, Math.min(n - 1, lead | 0));
      keep = Math.max(1, Math.min(n - lead, keep | 0));
      const left = new Float32Array(n);
      const right = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        left[i] = pcm[2 * i] / 32768;
        right[i] = pcm[2 * i + 1] / 32768;
      }
      const core = Stems.parts();
      const { ort: o, session: s } = parts;
      let net = 0;
      const run = async (picture) => {
        const t = performance.now();
        const answer = (await s.run({ [s.inputNames[0]]: new o.Tensor("float32", picture, core.SHAPE) }))[s.outputNames[0]].data;
        net += performance.now() - t;
        return answer;
      };
      const t1 = performance.now();
      // (the network's answers: drums, bass, the rest, voice. The rest isn't asked for: it is what is left of the song)
      const outs = await core.separateAll(left, right, run, 1, undefined, lead, keep, [0, 1, 3]);
      for (const [k, tag] of [[0, "d"], [1, "b"], [3, "v"]]) {
        const out = new Int16Array(2 * keep);
        const { left: l, right: r } = outs[k];
        for (let i = 0; i < keep; i++) {
          out[2 * i] = Math.max(-32768, Math.min(32767, Math.round(l[lead + i] * 32768)));
          out[2 * i + 1] = Math.max(-32768, Math.min(32767, Math.round(r[lead + i] * 32768)));
        }
        const put = await fetch("/blob/" + job + "." + tag, { method: "POST", body: out.buffer });
        if (!put.ok) throw new Error("Couldn't hand the parts back");
      }
      // (`net`: of that, the network itself; `got`: fetching the sound; the rest is sums and handing back)
      return { ms: Math.round(performance.now() - t0), net: Math.round(net), got: Math.round(t1 - t0), seconds: keep / 44100, threads: o.env.wasm.numThreads, backend: parts.backend };
    });
    queue = mine.catch(() => {});
    return mine;
  };
  window.__stems = { state, ready, separate, partsReady, takeApart };
})();
