import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

// Relative, not the `shared/constants` alias: scripts/vitest.config.ts declares
// no aliases, so the sibling tests in here reach into packages/shared the same way.
import { FREE_PREVIEW_WORD_LIMIT } from '../packages/shared/src/constants/index.js';

// The engineering notes and docs/api.md both hand-quote the free-preview cap.
// They said ~150 while the constant has been 50, including in the Known
// Limitations section whose whole job is being the accurate part. Same fix as
// readme-precision-sync.test.ts: pin the prose to the value it describes.

const __dirname = dirname(fileURLToPath(import.meta.url));
const NOTES_PATH = resolve(__dirname, '..', 'docs', 'readme-engineering-notes.md');
const API_DOC_PATH = resolve(__dirname, '..', 'docs', 'api.md');

describe('free-preview cap claims', () => {
  it('the notes state the constant, everywhere they state a number', () => {
    const notes = readFileSync(NOTES_PATH, 'utf-8');
    const claims = [...notes.matchAll(/(\d+)-word AI preview|capped at (\d+) words/g)];

    expect(
      claims.length,
      'no free-preview cap sentence found in the notes, update this regex alongside the wording change',
    ).toBeGreaterThanOrEqual(1);

    for (const claim of claims) {
      const stated = Number(claim[1] ?? claim[2]);
      expect(stated, `the notes say ${stated}, constant is ${FREE_PREVIEW_WORD_LIMIT}: "${claim[0]}"`).toBe(
        FREE_PREVIEW_WORD_LIMIT,
      );
    }
  });

  it('docs/api.md states the constant', () => {
    const apiDoc = readFileSync(API_DOC_PATH, 'utf-8');
    const match = apiDoc.match(/truncated at (\d+) words/);

    expect(
      match,
      'free-preview cap sentence not found in docs/api.md, update this regex alongside the wording change',
    ).not.toBeNull();
    expect(Number(match![1])).toBe(FREE_PREVIEW_WORD_LIMIT);
  });
});
