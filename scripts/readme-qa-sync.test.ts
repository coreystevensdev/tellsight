import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

// Same gap readme-precision-sync.test.ts closes for the proposal eval: the notes
// hand-quote this snapshot instead of reading it. The model name is in here too
// because stamping a new one onto a committed snapshot is how the claim drifted
// in the first place.

const __dirname = dirname(fileURLToPath(import.meta.url));
const NOTES_PATH = resolve(__dirname, '..', 'docs', 'readme-engineering-notes.md');
const SNAPSHOT_PATH = resolve(__dirname, '__snapshots__', 'qa-interpretation.snap.json');

describe('engineering notes eval:qa claim', () => {
  it('matches the committed qa-interpretation snapshot', () => {
    const notes = readFileSync(NOTES_PATH, 'utf-8');
    const snapshot = JSON.parse(readFileSync(SNAPSHOT_PATH, 'utf-8'));

    const match = notes.match(
      /Its committed snapshot records ([\d.]+) aggregate accuracy across all (\d+) fixtures against a floor of ([\d.]+), measured (\d{4}-\d{2}-\d{2}) on `([^`]+)`/,
    );
    expect(
      match,
      'eval:qa sentence not found in the notes or reworded, update this regex alongside the wording change',
    ).not.toBeNull();

    const [, aggregate, fixtureCount, floor, measuredAt, judgeModel] = match!;
    expect(Number(aggregate)).toBe(snapshot.aggregate);
    expect(Number(fixtureCount)).toBe(snapshot.fixtures.length);
    expect(Number(floor)).toBe(snapshot.floor);
    expect(measuredAt).toBe(snapshot.measuredAt);
    expect(judgeModel).toBe(snapshot.judgeModel);
  });
});
