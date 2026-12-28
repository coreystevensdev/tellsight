import { describe, it, expect } from 'vitest';

import {
  citeClosingTagGlobal,
  citeClosingTagOpenFragment,
  citeTagCapture,
  citeTagEnclosedGlobal,
  citeTagOpenFragment,
  statTagCapture,
  statTagGlobal,
  statTagOpenFragment,
  stripAllCiteTags,
  stripAllDisplayTags,
  stripAllStatTags,
} from './index.js';

const captured = (text: string, re: RegExp) => [...text.matchAll(re)].map((m) => m[1]);

describe('stat tag tokens', () => {
  // The entire reason these are factories. A shared /g instance carries
  // lastIndex, so the second caller of a module-level regex starts mid-string
  // and finds fewer tags than are there.
  it('hands out a fresh regex per call so lastIndex cannot leak between callers', () => {
    const text = 'a<stat id="x"/>b<stat id="y"/>';

    expect(text.match(statTagGlobal())).toHaveLength(2);
    expect(text.match(statTagGlobal())).toHaveLength(2);

    const used = statTagGlobal();
    used.exec(text);
    expect(used.lastIndex).toBeGreaterThan(0);
    expect(statTagGlobal().lastIndex).toBe(0);
  });

  it('captures the stat id', () => {
    expect(captured('Revenue <stat id="revenue_trend"/> rose', statTagCapture())).toEqual([
      'revenue_trend',
    ]);
  });

  it('tolerates loose whitespace but still requires the self-closing form', () => {
    expect(stripAllStatTags('<stat  id="x" />')).toBe('');
    // Left alone on purpose: a malformed token that survives as literal text is
    // visible in the output, where swallowing it silently would not be.
    expect(stripAllStatTags('<statid="x"/>')).toBe('<statid="x"/>');
  });

  it('matches a tag split across a stream chunk but not a complete one', () => {
    expect(statTagOpenFragment().test('Revenue rose <stat id="rev')).toBe(true);
    expect(statTagOpenFragment().test('Revenue rose <stat')).toBe(true);
    expect(statTagOpenFragment().test('Revenue rose <stat id="rev"/>')).toBe(false);
  });
});

describe('cite tag tokens', () => {
  it('strips every shape the model actually emits', () => {
    expect(stripAllCiteTags('A<cite id="x:1"/>B<cite/>C<cite>D</cite>E')).toBe('ABCDE');
  });

  it('captures an id when the tag carries one and undefined when it does not', () => {
    expect(captured('<cite id="revenue:2026-W26:1"/>', citeTagCapture())).toEqual([
      'revenue:2026-W26:1',
    ]);
    expect(captured('<cite/>', citeTagCapture())).toEqual([undefined]);
    expect(captured('<cite>', citeTagCapture())).toEqual([undefined]);
  });

  it('discards the content of a non-self-closing pair, not just its tags', () => {
    expect('A<cite id="x">leaked prose</cite>B'.replace(citeTagEnclosedGlobal(), '')).toBe('AB');
  });

  // Records what the code does with nested cite tags rather than what it should:
  // DW-94 scoped the enclosed-content pass to the single non-nested tag, so the
  // pair below falls through to the tag-only pass and the wrapper's own text
  // stays. Nested cite tags are not valid grammar to begin with.
  it('leaves a nested pair to the tag-only pass, which keeps the wrapper text', () => {
    const nested = '<cite id="a">outer <cite id="b"/> text</cite>';

    expect(nested.replace(citeTagEnclosedGlobal(), '')).toBe(nested);
    expect(stripAllCiteTags(nested)).toBe('outer  text');
  });

  it('strips the orphaned closing tag the opening pass leaves behind', () => {
    expect('A</cite>B'.replace(citeClosingTagGlobal(), '')).toBe('AB');
    expect('A</cite >B'.replace(citeClosingTagGlobal(), '')).toBe('AB');
  });

  it('matches either half split across a stream chunk but neither complete', () => {
    expect(citeTagOpenFragment().test('as reported <cite id="a')).toBe(true);
    expect(citeTagOpenFragment().test('as reported <cite/')).toBe(true);
    expect(citeTagOpenFragment().test('as reported <cite id="a"/>')).toBe(false);

    expect(citeClosingTagOpenFragment().test('as reported </ci')).toBe(true);
    expect(citeClosingTagOpenFragment().test('as reported </')).toBe(true);
    expect(citeClosingTagOpenFragment().test('as reported </cite>')).toBe(false);
  });
});

describe('open tag fragments', () => {
  it.each([
    { tag: '<stat id="runway"/>', openFragment: statTagOpenFragment },
    { tag: '<cite id="1:total:_:overall"/>', openFragment: citeTagOpenFragment },
  ])('matches $tag cut after any letter', ({ tag, openFragment }) => {
    for (let cut = 1; cut < tag.length; cut += 1) {
      expect(openFragment().test(`Rent rose ${tag.slice(0, cut)}`), `cut at ${cut}`).toBe(true);
    }
  });

  it.each(['margin < 5%', 'under <5', 'a <staff list', 'a <city'])('leaves other text alone: %s', (text) => {
    expect(statTagOpenFragment().test(text)).toBe(false);
    expect(citeTagOpenFragment().test(text)).toBe(false);
  });
});

describe('stripAllDisplayTags', () => {
  it('removes both families, which is what every rendered surface needs', () => {
    expect(stripAllDisplayTags('<stat id="rev"/>Revenue<cite id="rev:1"/> rose</cite>')).toBe(
      'Revenue rose',
    );
  });
});
