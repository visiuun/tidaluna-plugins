import { redux } from "@luna/lib";
import { LunaButtonSetting, LunaNumberSetting, LunaSelectItem, LunaSelectSetting, LunaSettings, LunaSwitchSetting } from "@luna/ui";
import React from "react";
import { settings, type PluginSettings } from "./config";
import { exportData, flush, importData, markDirty, resetAll, state } from "./db";
import { bringUpToDate, getStatus, KEEPERS_NAME, onStatus, runDiscovery } from "./engine";
import { MOOD_CHOICES, type MoodSetting } from "./mood";
import { FEATURES, pickStats, whatCounts } from "./rank";
import { clearProfile, getDataDir, openBackup, saveBackup } from "./store.native";
import { genreTastes } from "./taste";

export { settings };

const ago = (t: number) => {
  const m = Math.round((Date.now() - t) / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 24 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
};

const box: React.CSSProperties = { padding: "12px 14px", borderRadius: 8, background: "rgba(255,255,255,0.05)", fontSize: 13, lineHeight: 1.6 };
const head: React.CSSProperties = { marginTop: 12, fontWeight: 600 };
const dim: React.CSSProperties = { opacity: 0.75 };
const ACCENT = "#33ffee";

// What each thing the ranker weighs is, the way you'd say it
const MEASURES: Record<(typeof FEATURES)[number], string> = {
  bias: "",
  sem: "sounding like what you love",
  cluster: "sitting in the middle of one of your tastes",
  neg: "resembling what you skip",
  graph: "how strongly TIDAL links it to your songs",
  sources: "several sources agreeing",
  artistAff: "artists you already like",
  newArtist: "artists new to you",
  skipRate: "artists you tend to skip",
  popFit: "your usual popularity",
  bpmFit: "your usual tempo",
  fresh: "recent releases",
  tidalPick: "TIDAL's own discovery picks",
  noVec: "tracks TIDAL has no genre for",
  feel: "the feel of what you love",
  like: "genres you stay with",
  depth: "deep cuts over chart songs",
  newness: "newer music",
  explFit: "explicit or clean, like what you stay with",
  mood: "the mood of your last days",
  radio: "track radio finds",
  simArtist: "finds from similar artists",
  daily: "TIDAL's daily mixes",
  follow: "follow-ups to picks you loved",
};

/** One line of the mood picture: where your usual, your last days and today's playlist sit between two ends */
const MoodLine = ({ from, to, marks }: { from: string; to: string; marks: { at?: number; color: string; title: string }[] }) => (
  <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 4 }}>
    <div style={{ width: 46, textAlign: "right", ...dim }}>{from}</div>
    <div style={{ flex: 1, height: 6, borderRadius: 3, background: "rgba(255,255,255,0.1)", position: "relative" }}>
      {marks.map(
        (m) =>
          m.at !== undefined && (
            <div
              key={m.title}
              title={m.title}
              style={{ position: "absolute", left: `calc(${Math.round(m.at * 100)}% - 5px)`, top: -2, width: 10, height: 10, borderRadius: 5, background: m.color, boxShadow: "0 0 0 2px rgba(0,0,0,0.35)" }}
            />
          ),
      )}
    </div>
    <div style={{ width: 46, ...dim }}>{to}</div>
  </div>
);

const Chips = ({ items, color }: { items: string[]; color: string }) => (
  <span>
    {items.map((g) => (
      <span key={g} style={{ display: "inline-block", margin: "2px 6px 2px 0", padding: "0 8px", borderRadius: 10, background: color }}>
        {g}
      </span>
    ))}
  </span>
);

const TasteProfile = () => {
  const [status, setStatus] = React.useState(getStatus());
  const [, rerender] = React.useState(0);
  React.useEffect(() => {
    const off = onStatus((s) => {
      setStatus(s);
      rerender((n) => n + 1);
    });
    return () => void off();
  }, []);

  const run = state.lastRun;
  // (read from everything you've played: worked out when the page opens and after a run, not on every redraw)
  const facts = React.useMemo(() => {
    try {
      const tastes = genreTastes(undefined, 20);
      const counts = whatCounts();
      return {
        stay: tastes.filter((g) => g.like >= 0.08).slice(0, 6).map((g) => g.genre),
        leave: tastes.filter((g) => g.like <= -0.08).slice(-6).reverse().map((g) => g.genre),
        week: pickStats(7),
        month: pickStats(30),
        more: counts.filter((f) => f.effect > 0).slice(0, 5).map((f) => MEASURES[f.feature]),
        less: counts.filter((f) => f.effect < 0).slice(0, 3).map((f) => MEASURES[f.feature]),
      };
    } catch {
      return null;
    }
  }, [status.running, run?.at]);
  const went = (s: { made: number; played: number; well: number }) => (s.played ? `${s.played} of ${s.made} played, ${s.well} went well (${Math.round((100 * s.well) / s.played)}%)` : `${s.made} made, none played yet`);
  const mood = run?.mood;
  return (
    <div style={box}>
      <div style={{ fontWeight: 600, marginBottom: 4 }}>
        {status.running ? `⏳ ${status.stage}…` : status.error ? `⚠️ ${status.stage}: ${status.error}` : run ? `✅ Last made ${ago(run.at)}` : `${status.stage}`}
      </div>
      {run && (
        <>
          <div style={{ opacity: 0.75 }}>
            {run.tracks} tracks picked from {run.candidates} candidates · {Math.round(run.ms / 1000)}s · {run.requests} requests · {run.engine}
          </div>
          <div style={{ opacity: 0.75 }}>
            Ranker trained on {state.trainedExamples} of your reactions · {state.events.length} listens tracked · {Object.keys(state.feedback).length} 👍/👎
          </div>
          {facts && facts.month.made > 0 && (
            <div style={dim}>
              Picks of the last 7 days: {went(facts.week)} · last 30 days: {went(facts.month)}
            </div>
          )}
          {run.listeningShare !== undefined && (
            <div style={{ opacity: 0.75 }}>
              Taste from {Math.round(run.listeningShare * 100)}% listening, {Math.round((1 - run.listeningShare) * 100)}% saved library · {run.newArtists ?? "?"}/{run.tracks} picks by artists new to you
            </div>
          )}
          {run.drift !== undefined && (
            <div style={{ opacity: 0.75 }}>
              {run.drift > 0.35 ? `🔀 New phase detected (${Math.round(run.drift * 100)}% drift): following what you play lately` : `Taste drift ${Math.round(run.drift * 100)}%: steady`}
            </div>
          )}
          <div style={{ marginTop: 10, fontWeight: 600 }}>Your taste right now (↑ rising lately, ↓ fading)</div>
          {run.clusters.map((c) => (
            <div key={c.label} style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 4 }}>
              <div style={{ width: 180, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {c.label || "unlabelled"}
                {(c.trend ?? 0) > 0.08 ? " ↑" : (c.trend ?? 0) < -0.08 ? " ↓" : ""}
              </div>
              <div style={{ flex: 1, height: 6, borderRadius: 3, background: "rgba(255,255,255,0.1)" }}>
                <div style={{ width: `${Math.round(c.share * 100)}%`, height: "100%", borderRadius: 3, background: "#33ffee" }} />
              </div>
              <div style={{ width: 70, textAlign: "right", opacity: 0.75 }}>{c.tracks} tracks</div>
            </div>
          ))}
          {mood && (mood.usual || mood.playlist) && (
            <>
              <div style={head}>
                Mood{mood.name ? `: today's playlist is ${mood.name}` : ""}
                {mood.steered ? ` (leaning ${/than your usual|last days/.test(mood.steered) ? `to your last days${/than/.test(mood.steered) ? `, ${mood.steered}` : ""}` : `${mood.steered}, as you asked`})` : ""}
              </div>
              {[0, 1].map((i) => (
                <MoodLine
                  key={i}
                  from={i ? "dark" : "calm"}
                  to={i ? "bright" : "lively"}
                  marks={[
                    { at: mood.usual?.[i], color: "rgba(255,255,255,0.45)", title: "Your usual" },
                    { at: mood.lately?.[i], color: "#ffffff", title: "What you've played these days" },
                    { at: mood.playlist?.[i], color: ACCENT, title: "Today's playlist" },
                  ]}
                />
              ))}
              <div style={{ ...dim, marginTop: 2 }}>
                <span style={{ color: "rgba(255,255,255,0.6)" }}>●</span> your usual · <span style={{ color: "#fff" }}>●</span> these days · <span style={{ color: ACCENT }}>●</span> today's playlist
              </div>
            </>
          )}
          {facts && (facts.stay.length > 0 || facts.leave.length > 0) && (
            <>
              <div style={head}>When it comes on (whatever you play most)</div>
              {facts.stay.length > 0 && (
                <div>
                  <span style={dim}>You stay with: </span>
                  <Chips items={facts.stay} color="rgba(51,255,238,0.18)" />
                </div>
              )}
              {facts.leave.length > 0 && (
                <div>
                  <span style={dim}>You cut short: </span>
                  <Chips items={facts.leave} color="rgba(255,120,120,0.2)" />
                </div>
              )}
            </>
          )}
          {facts && (facts.more.length > 0 || facts.less.length > 0) && (
            <>
              <div style={head}>What decides your picks, learned from how the earlier ones went</div>
              {facts.more.length > 0 && <div style={dim}>Speaks for a track, strongest first: {facts.more.join(", ")}</div>}
              {facts.less.length > 0 && <div style={dim}>Speaks against: {facts.less.join(", ")}</div>}
            </>
          )}
          {run.picks && run.picks.length > 0 && (
            <details style={{ marginTop: 12 }}>
              <summary style={{ fontWeight: 600, cursor: "pointer" }}>Today's picks, and why each one</summary>
              {run.picks.map((p, i) => (
                <div key={p.id} style={{ marginTop: 4 }}>
                  {i + 1}. {p.artist} - {p.title}
                  <div style={{ ...dim, paddingLeft: 18 }}>
                    {p.why}
                    {p.taste ? ` · ${p.taste}` : ""}
                    {p.mood ? ` · ${p.mood}` : ""}
                  </div>
                </div>
              ))}
            </details>
          )}
        </>
      )}
    </div>
  );
};

// (not among the components Luna's types list, as in the DJ's settings)
const LunaTextSetting = (window as any).luna?.ui?.LunaTextSetting as React.ComponentType<any> | undefined;

export const Settings = () => {
  const [running, setRunning] = React.useState(getStatus().running);
  const [busy, setBusy] = React.useState(false);
  const [backup, setBackup] = React.useState<{ busy?: "export" | "import"; message?: string }>({});
  const [dir, setDir] = React.useState("");
  const [switches, setSwitches] = React.useState({ ...settings });

  React.useEffect(() => {
    getDataDir().then(setDir).catch(() => {});
    const off = onStatus((s) => setRunning(s.running));
    return () => void off();
  }, []);

  const set = <K extends keyof PluginSettings>(key: K, val: PluginSettings[K]) => {
    settings[key] = val;
    setSwitches({ ...settings });
  };
  const toggle = (key: "enabled" | "allowExplicit" | "excludeAI" | "notify" | "bestQuality" | "keepLoved", desc: string, title: string) => (
    <LunaSwitchSetting
      title={title}
      desc={desc}
      checked={switches[key]}
      value={switches[key]}
      onChange={(e: any, checked?: boolean) => set(key, typeof checked === "boolean" ? checked : (e?.target?.checked ?? !switches[key]))}
    />
  );

  return (
    <LunaSettings>
      <TasteProfile />

      <LunaButtonSetting
        title="Make it now"
        desc="Build a fresh Your Daily Discovery right away (runs in the background, a few minutes)"
        loading={running}
        onClick={() => runDiscovery("manual")}
      >
        Generate
      </LunaButtonSetting>

      <LunaButtonSetting
        title="Open playlist"
        desc={state.playlistId ? "Your Daily Discovery in your library" : "Created on the first run"}
        disabled={!state.playlistId}
        onClick={() => redux.actions["router/PUSH"]({ pathname: `/playlist/${state.playlistId}`, search: "", replace: false })}
      >
        Open
      </LunaButtonSetting>

      {toggle("enabled", "Make a new playlist every day in the background", "Daily refresh")}

      <LunaNumberSetting
        title="Refresh hour"
        desc="Local hour (0-23) when the new day's playlist is made. If TIDAL is closed then, it's made the next time it opens"
        min={0}
        max={23}
        value={settings.refreshHour}
        onNumber={(n: number) => set("refreshHour", n)}
      />

      <LunaNumberSetting title="Playlist length" desc="Number of tracks" min={10} max={60} value={settings.size} onNumber={(n: number) => set("size", n)} />

      <LunaNumberSetting
        title="Adventurousness"
        desc="0 = deeper cuts from artists you already like · 100 = mostly artists you've never heard"
        min={0}
        max={100}
        value={settings.exploration}
        onNumber={(n: number) => set("exploration", n)}
      />

      <LunaSelectSetting
        title="Mood"
        desc="Where the playlist leans. Following your mood, it goes where what you've played the last days sits against your usual (calmer, livelier, darker, brighter), the more so the further that is. A mood you ask for is found inside your own taste, not outside it"
        value={switches.mood ?? "auto"}
        onChange={(e: any) => set("mood", e.target.value as MoodSetting)}
      >
        {MOOD_CHOICES.map((m) => (
          <LunaSelectItem key={m.id} value={m.id}>
            {m.name}
          </LunaSelectItem>
        ))}
      </LunaSelectSetting>

      <LunaSelectSetting title="Released" desc="How old the music may be" value={switches.era ?? "any"} onChange={(e: any) => set("era", e.target.value as PluginSettings["era"])}>
        <LunaSelectItem value="any">Any time</LunaSelectItem>
        <LunaSelectItem value="10">The last 10 years</LunaSelectItem>
        <LunaSelectItem value="5">The last 5 years</LunaSelectItem>
        <LunaSelectItem value="2">The last 2 years</LunaSelectItem>
        <LunaSelectItem value="1">The last year</LunaSelectItem>
      </LunaSelectSetting>

      {LunaTextSetting && (
        <LunaTextSetting
          title="Never these genres"
          desc={'Genres that are never picked, as TIDAL names them, separated by commas: "country, metal". A name also covers what is filed under it ("metal" is death metal too)'}
          sx={{ height: "80%", marginTop: 0.25, minWidth: 280 }}
          value={switches.neverGenres ?? ""}
          onChange={(e: any) => set("neverGenres", String(e.target.value ?? ""))}
        />
      )}

      {toggle(
        "keepLoved",
        `Add the picks you loved (a 👍, a heart, or played to the end twice) to a playlist of their own, "${KEEPERS_NAME}", so they aren't gone with the day's playlist. Only ever added to: what you take out stays out`,
        "Keep what I loved",
      )}

      {toggle("excludeAI", "Leave out tracks TIDAL marks as AI-generated", "Skip AI-generated music")}
      {toggle("allowExplicit", "Include tracks marked explicit", "Allow explicit")}
      {toggle(
        "bestQuality",
        "Put each pick in the playlist in its best quality version on TIDAL (another release of the same recording in Max or HiRes, when there is one). Uses RealMAX when it's enabled, so its kept and never used versions apply, and Luna's own lookup otherwise",
        "Best quality versions",
      )}
      {toggle("notify", "Show a notification when a new playlist is ready", "Notify")}

      <LunaButtonSetting
        title="Reset learned taste"
        desc={`Forget tracked listens, the trained ranker and cached track details. Your TIDAL library is untouched. Data folder: ${dir}`}
        loading={busy}
        disabled={running}
        onClick={async () => {
          setBusy(true);
          const playlistId = state.playlistId;
          resetAll();
          state.playlistId = playlistId;
          await clearProfile().catch(() => {});
          markDirty("state");
          await flush().catch(() => {});
          setBusy(false);
        }}
      >
        Reset
      </LunaButtonSetting>

      <LunaButtonSetting
        title="Export all"
        desc={backup.busy !== "import" && backup.message ? backup.message : "Save everything TrueTaste has learned (listens, 👍/👎, taste history, trained ranker, settings) to a JSON file"}
        loading={backup.busy === "export"}
        disabled={!!backup.busy}
        onClick={async () => {
          setBackup({ busy: "export" });
          try {
            await flush();
            const date = new Date().toISOString().slice(0, 10);
            const file = await saveBackup(exportData({ ...settings }), `truetaste-backup-${date}.json`);
            setBackup({ message: file ? `Exported to ${file}` : undefined });
          } catch (err) {
            setBackup({ message: `Export failed: ${(err as Error).message}` });
          }
        }}
      >
        Export
      </LunaButtonSetting>

      <LunaButtonSetting
        title="Import all"
        desc="Replace all TrueTaste data and settings with a backup file. Your TIDAL library is untouched"
        loading={backup.busy === "import"}
        disabled={!!backup.busy || running}
        onClick={async () => {
          setBackup({ busy: "import" });
          try {
            const json = await openBackup();
            if (!json) return setBackup({});
            const imported = importData(json);
            bringUpToDate();
            for (const key of Object.keys(settings) as (keyof PluginSettings)[]) {
              if (key in imported && typeof imported[key] === typeof settings[key]) (settings as any)[key] = imported[key];
            }
            setSwitches({ ...settings });
            await flush();
            setBackup({ message: `Imported: ${state.events.length} listens, ${Object.keys(state.feedback ?? {}).length} 👍/👎, ${state.trainedExamples} trained reactions` });
          } catch (err) {
            setBackup({ message: `Import failed: ${(err as Error).message}` });
          }
        }}
      >
        Import
      </LunaButtonSetting>

    </LunaSettings>
  );
};
