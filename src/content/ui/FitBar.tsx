import { useEffect, useState } from 'react';
import { Plus, Sparkles, X } from 'lucide-react';
import { CONTEXT_FOOTER } from '../../core/context';
import type { SiteAdapter } from '../adapters';
import { send } from '../bridge';
import { inMessage, ownWords, useDraft, useFit } from './fit';
import { besideButton } from './spot';

/** Room for "N fit", Add and ×. */
const WIDTH = 150;

/**
 * A small chip snug beside the Memory button when some of your memories fit
 * what you're typing. "Add" puts them into the message (you still read it
 * before sending); the count opens the panel with them ticked, to pick;
 * × hides it until you start a new message. Which memories they are is in
 * the tooltip and the panel, so the chip stays small.
 */
export function FitBar({
  adapter,
  pill,
  hidden,
  onOpen,
  onDone,
}: {
  adapter: SiteAdapter;
  /** Where the Memory button is. */
  pill: { left: number; top: number; width: number; height: number };
  /** The panel is open, or a message is showing in this spot. */
  hidden: boolean;
  onOpen: (ids: string[]) => void;
  onDone: (message: string) => void;
}) {
  const draft = useDraft(adapter);
  const fit = useFit(adapter, draft);
  const [dismissed, setDismissed] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const words = ownWords(draft);

  // A new message (the box was emptied, usually by sending) starts afresh.
  useEffect(() => {
    if (!words) setDismissed(new Set());
  }, [words]);

  const present = fit ? inMessage(adapter, fit.items) : new Set<string>();
  const items = (fit?.items ?? []).filter((memory) => !dismissed.has(memory.id) && !present.has(memory.id));
  if (hidden || items.length === 0) return null;

  // Beside the button, wherever that covers nothing of the site's.
  const composer = adapter.findComposer();
  const where = besideButton(pill, WIDTH, composer, composer ? adapter.findAnchor(composer) : null);
  if (!where) return null;
  const count = items.length === 1 ? '1 memory fits' : `${items.length} memories fit`;
  const list = items.map((memory) => memory.content).join(' · ');

  async function add() {
    setBusy(true);
    try {
      const built = await send({ type: 'context/build', ids: items.map((memory) => memory.id) });
      if (built.text && (await adapter.insert(built.text, CONTEXT_FOOTER))) {
        void send({ type: 'context/used', ids: built.includedIds }).catch(() => {});
        const n = built.includedIds.length;
        onDone(`Added ${n === 1 ? '1 memory' : `${n} memories`}. Check it before sending.`);
      } else {
        // The panel can copy it instead.
        onOpen(items.map((memory) => memory.id));
      }
    } catch {
      onOpen(items.map((memory) => memory.id));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="om-fit"
      role="group"
      aria-label="Memories that fit this message"
      style={{ left: where.left, top: where.top, width: WIDTH }}
    >
      <button
        type="button"
        className="om-fit-text"
        aria-label={`${count}: ${list}. Choose which to add.`}
        title={`${count} this message: ${list}. Click to choose.`}
        onPointerDown={(event) => event.preventDefault()}
        onClick={() => onOpen(items.map((memory) => memory.id))}
      >
        <Sparkles size={13} aria-hidden="true" />
        <span className="om-fit-count">{items.length} fit</span>
      </button>
      <button
        type="button"
        className="om-fit-add"
        disabled={busy}
        title={`Add to your message: ${list}`}
        onPointerDown={(event) => event.preventDefault()}
        onClick={() => void add()}
      >
        <Plus size={12} aria-hidden="true" /> Add
      </button>
      <button
        type="button"
        className="om-fit-x"
        aria-label="Hide these suggestions"
        title="Not for this message"
        onPointerDown={(event) => event.preventDefault()}
        onClick={() => setDismissed((current) => new Set([...current, ...items.map((memory) => memory.id)]))}
      >
        <X size={12} aria-hidden="true" />
      </button>
      <span className="om-sr" role="status">
        {count} this message.
      </span>
    </div>
  );
}
