import { safeInterval, safeTimeout } from "@luna/lib";
import { stopRequests, tapHomeFeed } from "./api";
import { settings } from "./config";
import { flush, flushLog, loadAll, markDirty, state, writeLog } from "./db";
import { bringUpToDate, discoveryDay, isRunning, runDiscovery, setLogger, setNotifier } from "./engine";
import { mountFeedbackButtons } from "./buttons";
import { playingOurPlaylist, startTracking } from "./history";
import { engagement, listenWeights } from "./reactions";
import { trace, unloads } from "./index.safe";
import { migrateLegacyData, removeLegacyModels } from "./store.native";

export { Settings } from "./Settings";
export { errSignal, trace, unloads } from "./index.safe";

setLogger((msg) => {
  trace.log(msg);
  writeLog(msg);
});
setNotifier((msg) => trace.msg.log(msg));

// Data from before the rename moves over, so nothing learned is lost
const migrated = await migrateLegacyData().catch((err) => (writeLog(`Migration from the old data folder failed: ${err}`), false));
if (migrated) writeLog("Moved your learned taste over from the old Daily Discovery data folder");
await loadAll();
// (data from older versions: the ranker refitted now, today's playlist made again soon)
bringUpToDate();
// Early builds downloaded an ONNX model (~50MB); the taste space is bundled now
removeLegacyModels().catch(() => {});
startTracking(unloads);
mountFeedbackButtons(unloads);
// Opening TIDAL's Home page hands us your "My Most Listened" months
unloads.add(
  tapHomeFeed((mixes) => {
    const refs = new Map((state.historyRefs ?? []).map((m) => [m.id, m]));
    const before = refs.size;
    for (const m of mixes) refs.set(m.id, { ...refs.get(m.id), ...m, at: m.at ?? refs.get(m.id)?.at });
    if (refs.size === before) return;
    state.historyRefs = [...refs.values()];
    // Read them on the next run
    state.librarySyncAt = 0;
    markDirty("state");
    writeLog(`Found ${refs.size - before} "My Most Listened" mixes on the Home page`);
  }),
);
writeLog(`Loaded: ${state.events.length} listens tracked, last playlist ${state.lastRun?.day ?? "never"}, next check in 45s`);

// ------------------ SCHEDULER ------------------
// Checks every 15 minutes whether today's playlist exists, or whether today's needs redoing because your
// taste moved. The first check waits for TIDAL to settle, so starting the app never competes with it.
const STARTUP_DELAY_MS = 45000;
const CHECK_EVERY_MS = 15 * 60000;
const HOUR = 3600e3;

// discoveryDay() rolls over at the refresh hour, so this also catches up on a day TIDAL was closed
const due = () => state.lastRun?.day !== discoveryDay();

/**
 * Active adaptation: don't wait for tomorrow when today's picks clearly aren't landing. At most every
 * 4 hours, and never within 3 hours of the last playlist.
 */
const adaptReason = () => {
  const run = state.lastRun;
  const now = Date.now();
  if (!run || now - run.at < 3 * HOUR || now - (state.lastAdaptAt ?? 0) < 4 * HOUR) return null;
  // (a skip made while flicking through the list counts for less: see reactions.ts)
  const sure = listenWeights();
  let sum = 0;
  let mass = 0;
  let picks = 0;
  state.events.forEach((e, i) => {
    if (!e.dd || e.t <= run.at) return;
    const v = engagement(e.ms, e.ratio);
    const w = v < 0 ? sure[i] : 1;
    sum += v * w;
    mass += w;
    picks++;
  });
  if (picks >= 5 && mass >= 3 && sum / mass < -0.15) return `you skipped most of today's picks (${picks} played)`;
  const downs = Object.values(state.feedback).filter((f) => f.v < 0 && f.at > run.at).length;
  if (downs >= 3) return `${downs} 👎 since the last playlist`;
  // Lots of fresh listening since the last playlist: worth re-reading where your taste is now
  const fresh = state.events.filter((e) => e.t > run.at && engagement(e.ms, e.ratio) > 0.5).length;
  if (fresh >= 60) return `${fresh} tracks played through since the last playlist`;
  return null;
};

const check = () => {
  if (!settings.enabled || isRunning()) return;
  if (due()) return void runDiscovery("daily").catch(() => {});
  // Never swap the playlist out from under you while you're listening to it
  if (playingOurPlaylist()) return;
  // An update changed how the playlist is made: today's is made again the new way (once it's made, this is cleared)
  if (state.remake) return void runDiscovery(`made again: ${state.remake}`).catch(() => {});
  const reason = adaptReason();
  if (!reason) return;
  state.lastAdaptAt = Date.now();
  markDirty("state");
  runDiscovery(`adapting: ${reason}`).catch(() => {});
};

safeTimeout(unloads, check, STARTUP_DELAY_MS);
safeInterval(unloads, check, CHECK_EVERY_MS);

unloads.add(() => {
  stopRequests();
  flushLog();
  flush().catch(() => {});
});
