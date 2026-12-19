import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";

/** A quick look at another tab and back doesn't reload the view; only an absence this long or longer does. */
export const AWAY_MS = 30_000;

/**
 * A number that, when it changes, tells the Staff view to load its days again. It goes up by itself when you come
 * back to this tab after a while away, so a change made elsewhere meanwhile (a day off taken back in another tab)
 * shows without a reload. `takeQuiet` says (once) whether the latest bump was that one, which reloads quietly:
 * no dimming or spinner, since the person didn't ask for anything.
 */
export function useReloadKey(): [number, Dispatch<SetStateAction<number>>, () => boolean] {
  const [key, setKey] = useState(0);
  const leftAt = useRef<number | null>(null);
  const quiet = useRef(false);
  useEffect(() => {
    const onReturn = (): void => {
      if (document.visibilityState === "hidden") {
        leftAt.current = Date.now();
        return;
      }
      if (leftAt.current !== null && Date.now() - leftAt.current >= AWAY_MS) {
        quiet.current = true;
        setKey((k) => k + 1);
      }
      leftAt.current = null;
    };
    document.addEventListener("visibilitychange", onReturn);
    return () => document.removeEventListener("visibilitychange", onReturn);
  }, []);
  const takeQuiet = (): boolean => {
    const was = quiet.current;
    quiet.current = false;
    return was;
  };
  return [key, setKey, takeQuiet];
}
