// When TIDAL's page is held undrawn, and when it is let go again.
//
// Whether the window can be seen is told from outside the page (see watch.native.ts), and what is done about it is
// drastic: nothing of the page is drawn and nothing in it can be clicked. Told wrongly, that is a TIDAL that stands
// still in front of you for as long as the mistake lasts. So two things here don't go by what is told alone:
//
//   - A window that has the keyboard is the one in use: it is never held undrawn, whatever is told. When it is given
//     the keyboard while held, it is let go at once (the watch's own word comes up to half a second later).
//   - It is held only after being out of sight for a while (passing behind another window for a moment is not worth
//     it), and looked at again for as long as it is in use.
type Options = {
  /** How long the window has to be out of sight before the page is held */
  settleMs: number;
  /** TIDAL's window has the keyboard */
  inFront: () => boolean;
  /** Holds the page undrawn (true) or lets it go (false). Called again with what it already is, it does nothing */
  apply: (hide: boolean) => void;
  /** Calls `fn` after `ms`; returns what cancels it */
  later: (fn: () => void, ms: number) => () => void;
  /** Something worth writing down */
  note?: (msg: string) => void;
};

export const makeSight = (o: Options) => {
  /** What the watch says */
  let visible = true;
  let cancel: (() => void) | undefined;
  /** How many times in a row it was left drawn because it was in use while said to be out of sight */
  let kept = 0;
  const wait = () => {
    cancel?.();
    cancel = o.later(consider, o.settleMs);
  };
  const consider = () => {
    cancel = undefined;
    if (visible) return;
    if (o.inFront()) {
      // (said once, when it has lasted: on the way back into sight the watch is briefly behind every time)
      if (++kept === 3) o.note?.("TIDAL's window is said to be out of sight while it is the one in use: left drawn");
      return wait();
    }
    kept = 0;
    o.apply(true);
  };
  return {
    /** The watch says the window can (or can't) be seen */
    said(now: boolean) {
      visible = now;
      cancel?.();
      cancel = undefined;
      kept = 0;
      if (now) o.apply(false);
      else wait();
    },
    /** The window was given the keyboard */
    focused() {
      if (visible) return;
      o.apply(false);
      wait();
    },
    stop() {
      cancel?.();
      cancel = undefined;
    },
  };
};
