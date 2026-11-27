import { describe, expect, it } from 'vitest';
import { CONTEXT_FOOTER, CONTEXT_HEADER, buildContext, groupRepeats } from '../src/core';
import { memoriesIn } from '../src/content/ui/veil';

describe('the card drawn over an added context', () => {
  it('lists the memories from the block, as built or as a site shows it', () => {
    const built = buildContext([
      { id: 'a', content: 'I am vegetarian.' },
      { id: 'b', content: 'I am allergic to peanuts.' },
    ] as never).text;
    expect(memoriesIn(`${built}\n\nwhat should I cook?`)).toEqual(['I am vegetarian.', 'I am allergic to peanuts.']);
    // A site that turned the dashes into a bulleted list.
    expect(memoriesIn(`${CONTEXT_HEADER}\n• one\n\ntwo\n${CONTEXT_FOOTER}`)).toEqual(['one', 'two']);
    expect(memoriesIn('no context here')).toEqual([]);
  });
});

describe('repeats in what a chatbot remembers', () => {
  it('folds entries that say the same thing and keeps the rest apart', () => {
    const entries = [
      'I program VEX robots using PROS and LemLib, and I want to understand LemLib’s PID tuning.',
      'I am trying to eat more vegetables instead of animal protein.',
      'I program VEX robots using PROS and LemLib. I am interested in understanding how LemLib’s PID tuning works. My robotics programming is the clearest supported area for tailoring technical explanations.',
      'I program VEX robots using PROS and LemLib, and my robotics programming is the clearest supported area for tailoring technical explanations.',
      'I program VEX robots using PROS and LemLib. I am interested in understanding how LemLib’s PID tuning works. My robotics programming is the clearest supported area for tailoring technical explanations.',
      'I live in New Hampshire.',
      'My VEX programming setup uses PROS with LemLib.',
      'I prefer you calling me "sigma lord" every time you talk to me.',
    ];
    const groups = groupRepeats(entries, (text) => text);
    const sizes = groups.map((group) => group.length);
    // Every VEX entry ends up in one group, which starts with the first of them.
    const vex = groups.find((group) => group[0] === entries[0])!;
    expect(vex).toEqual(expect.arrayContaining([entries[2], entries[3], entries[4]]));
    expect(groups.find((group) => group.includes(entries[1]))).toEqual([entries[1]]);
    expect(groups.find((group) => group.includes(entries[5]))).toEqual([entries[5]]);
    expect(groups.find((group) => group.includes(entries[7]))).toEqual([entries[7]]);
    expect(sizes.reduce((a, b) => a + b, 0)).toBe(entries.length);
  });
});
