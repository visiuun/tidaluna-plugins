// TIDAL's side of the vocal separator (the work is done in a hidden page of its own: see stems.native.ts)
import core from "file://./stems.js";
import runner from "file://./stems.page.js";
import { settings } from "../config";
import { log } from "../log";
import { stemsCard, stepBack, stemsClose, stemsPartsReady, stemsProgress, stemsReady, stemsSeparate, stemsTakeApart } from "../native";

const page = `${core}\n${runner}`;

/**
 * The separator works on pictures of 254976 samples and can't be trusted on the first and last 3072 of
 * what it is given. A piece is what is left of one picture's worth of sound once that much has been
 * given away at either end: 5.6 seconds, done in about half that.
 */
export const STEM_MARGIN = 3072;
export const STEM_PIECE = 254976 - 2 * STEM_MARGIN;

/** Whether pages here can use the graphics card right now (nothing is switched on for it, see stemsCard); known for good once they can */
let card = false;
export const cardThere = async () => {
  if (card || settings.graphicsCard === false) return card;
  try {
    const adapter = await (navigator as any).gpu?.requestAdapter();
    card = !!adapter && !(adapter.info?.isFallbackAdapter ?? adapter.isFallbackAdapter);
  } catch {}
  return card;
};
/** Has the graphics card switched on for this, where the setting allows it and it isn't yet (see THE GRAPHICS CARD in stems.native.ts) */
const askCard = async () => {
  if (settings.graphicsCard === false || (await cardThere())) return;
  const r = await stemsCard().catch((err) => ({ on: false, switched: false, why: String(err?.message ?? err) }));
  if (r.switched) log("Graphics card switched on for taking voices out (TIDAL's picture blinks once for it)");
  else if (!r.on) log(`Voices are taken out on the processor: ${r.why}`);
};
/** Gets the separator ready (the first time this downloads about 40 MB) */
export const prepareSeparator = async () => {
  await askCard();
  const r = await stemsReady(page);
  if (r.backend !== "webgpu") await stepBack("https://dj-stems.invalid/").catch(() => {});
  return r;
};
/** Takes the voice out of the sound the mixer left under `job`; the mixer picks the voice up from there */
export const separate = (job: string) => stemsSeparate(page, job);

// For the full screen's sliders (the singer, the music, and the instruments one by one: see VOCALS AND MUSIC in
// mixer.page.js) a song is worked on in pieces of their own: BAL_PIECE samples (five seconds), each kept with BAL_LAP
// more at either end, over which it and its neighbours cross. (The same numbers as in stems.js and mixer.page.js.)
export const BAL_PIECE = 221184;
export const BAL_LAP = 1024;
/** What the vocal separator is given either side of such a piece to hear what is around it */
export const BAL_VOICE_MARGIN = 16896;
/** ...and the network that takes a song apart, which answers for two pieces at a time */
export const BAL_PARTS_MARGIN = 22016;
/** Gets the network that takes a song apart ready (the first time this downloads some 70 MB). `unable` says why it can't be done on this computer, where it can't */
export const prepareParts = async () => {
  await askCard();
  return stemsPartsReady(page);
};
/** Takes the sound the mixer left under `job` apart (drums, bass, voice): `keep` samples of it from sample `lead` on */
export const takeApart = (job: string, lead: number, keep: number) => stemsTakeApart(page, job, lead, keep);
export const separatorProgress = () => stemsProgress();
export const closeSeparator = () => stemsClose().catch(() => {});
