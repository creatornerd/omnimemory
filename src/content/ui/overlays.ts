import { useCallback, useEffect, useState } from 'react';
import { DEFAULT_OVERLAYS, OVERLAY_PARTS, type OverlayPart, type OverlayPrefs } from '../../core/types';
import { onChange } from '../../shared/change-bus';
import { send } from '../bridge';

/** Nothing the user may have hidden is drawn until their choice is known. */
const UNKNOWN: OverlayPrefs = { button: false, fit: false, cards: false, notices: false };

/**
 * Which of OmniMemory's on-page parts to draw on this chatbot. Follows
 * changes made anywhere (Settings, the popup, another tab's panel). Until the
 * answer arrives everything that can be hidden stays hidden, so a part the
 * user turned off never flashes up on page load. If the worker can't be
 * reached (extension reloaded), everything shows, as before this setting.
 */
export function useOverlays(): {
  shown: OverlayPrefs;
  /** Show or hide one part, or every part with 'all'. */
  set: (part: OverlayPart | 'all', shown: boolean) => Promise<void>;
} {
  const [shown, setShown] = useState<OverlayPrefs>(UNKNOWN);

  useEffect(() => {
    let alive = true;
    const load = () =>
      send({ type: 'ui/overlays' })
        .then((prefs) => alive && setShown(prefs))
        .catch(() => alive && setShown(DEFAULT_OVERLAYS));
    void load();
    const stop = onChange(() => void load());
    return () => {
      alive = false;
      stop();
    };
  }, []);

  const set = useCallback(async (part: OverlayPart | 'all', value: boolean) => {
    let before: OverlayPrefs | undefined;
    const parts = part === 'all' ? OVERLAY_PARTS : [part];
    setShown((current) => {
      before = current;
      return { ...current, ...Object.fromEntries(parts.map((name) => [name, value])) };
    });
    try {
      setShown(await send({ type: 'ui/overlays/set', part, shown: value }));
    } catch {
      if (before) setShown(before);
      throw new Error('Couldn’t save that. Reload the page and try again.');
    }
  }, []);

  return { shown, set };
}
