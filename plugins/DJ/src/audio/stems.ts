// TIDAL's side of the vocal separator (the work is done in a hidden page of its own: see stems.native.ts)
import core from "file://./stems.js";
import runner from "file://./stems.page.js";
import { stemsClose, stemsPartsReady, stemsProgress, stemsReady, stemsSeparate, stemsTakeApart } from "../native";

const page = `${core}\n${runner}`;

/**
 * The separator works on pictures of 254976 samples and can't be trusted on the first and last 3072 of
 * what it is given. A piece is what is left of one picture's worth of sound once that much has been
 * given away at either end: 5.6 seconds, done in about half that.
 */
export const STEM_MARGIN = 3072;
export const STEM_PIECE = 254976 - 2 * STEM_MARGIN;

/** Gets the separator ready (the first time this downloads about 40 MB) */
export const prepareSeparator = () => stemsReady(page);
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
export const prepareParts = () => stemsPartsReady(page);
/** Takes the sound the mixer left under `job` apart (drums, bass, voice): `keep` samples of it from sample `lead` on */
export const takeApart = (job: string, lead: number, keep: number) => stemsTakeApart(page, job, lead, keep);
export const separatorProgress = () => stemsProgress();
export const closeSeparator = () => stemsClose().catch(() => {});
