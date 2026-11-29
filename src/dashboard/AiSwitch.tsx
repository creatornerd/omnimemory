import { Sparkles, Wand2 } from 'lucide-react';
import { SHARED_WEEKLY_LIMIT } from '../core';
import { HAS_SHARED_AI } from '../shared/platform';
import { Toggle } from '../ui/components/primitives';
import type { Store } from '../ui/hooks/useStore';

/**
 * Turn the AI features on or off right where they're explained (the welcome
 * tour and the dashboard walkthrough), with what turning them on means.
 * "Pick them with AI" is offered as its own switch underneath, off until the
 * person turns it on, because it sends what they type on chatbot pages.
 */
export function AiSwitch({ store }: { store: Store }) {
  const { service, settings } = store;
  if (!HAS_SHARED_AI && !settings.aiEnabled) {
    return (
      <p className="text-[11.5px] leading-relaxed text-ink-3">
        To use the AI features, add your own Gemini API key in Settings → AI assistant.
      </p>
    );
  }
  return (
    <div className="rounded-lg border border-line px-3 py-2.5">
      <label className="flex items-center gap-3">
        <Sparkles size={14} className="shrink-0 text-ink-2" />
        <span className="flex-1 text-[13px] font-medium">Use AI features</span>
        <Toggle
          label="Use AI features"
          checked={settings.aiEnabled}
          onChange={(aiEnabled) => void service.updateSettings({ aiEnabled })}
        />
      </label>
      <p className="mt-1.5 text-[11.5px] leading-relaxed text-ink-3">
        The Assistant, smarter repeat checks, and tidying what chatbots remember. Memories you share with chatbots are
        sent to Google’s Gemini; private memories never are. What you type on chatbot pages is not sent unless you also
        turn on “Pick them with AI”.
        {HAS_SHARED_AI ? ` ${SHARED_WEEKLY_LIMIT} free AI actions a week, or unlimited with your own key.` : ''}
      </p>
      {settings.aiEnabled && (
        <div className="mt-2.5 border-t border-line pt-2.5">
          <label className="flex items-center gap-3">
            <Wand2 size={14} className="shrink-0 text-ink-2" />
            <span className="flex-1 text-[13px] font-medium">Pick them with AI</span>
            <Toggle
              label="Pick suggestions with AI"
              checked={settings.aiMatchingOptIn}
              onChange={(aiMatchingOptIn) => void service.updateSettings({ aiMatchingOptIn })}
            />
          </label>
          <p className="mt-1.5 text-[11.5px] leading-relaxed text-ink-3">
            Optional. On a chatbot page, Gemini picks the memories that fit what you’re writing, instead of matching
            words on this device. Each time you pause typing, what you’ve typed so far (sent or not) and the last few
            messages are sent to Gemini. You can change this later in Settings → Suggestions.
          </p>
        </div>
      )}
    </div>
  );
}
