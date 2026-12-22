import { ReactiveStore } from "@luna/core";
import type { MoodSetting } from "./mood";

export type PluginSettings = {
  enabled: boolean;
  size: number; // tracks per playlist
  refreshHour: number; // local hour the new playlist is made
  exploration: number; // 0 = mostly artists you know, 100 = mostly brand new artists
  allowExplicit: boolean;
  excludeAI: boolean;
  notify: boolean;
  bestQuality: boolean; // put each pick in the playlist in its best quality version (RealMAX's lookup when it's enabled)
  mood: MoodSetting; // the mood the playlist leans to (mood.ts)
  neverGenres: string; // genres that are never picked, separated by commas ("country, metal")
  era: "any" | "10" | "5" | "2" | "1"; // only music released in the last so many years
  keepLoved: boolean; // the picks you loved are kept in a playlist of their own
};

export const settings = await ReactiveStore.getPluginStorage<PluginSettings>("TrueTaste", {
  enabled: true,
  size: 15,
  refreshHour: 6,
  exploration: 45,
  allowExplicit: true,
  excludeAI: true,
  notify: true,
  bestQuality: true,
  mood: "auto",
  neverGenres: "",
  era: "any",
  keepLoved: false,
});
