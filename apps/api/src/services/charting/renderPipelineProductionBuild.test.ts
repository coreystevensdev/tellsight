import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, it, expect, vi } from 'vitest';

// Every other test here runs under NODE_ENV=test, which is the one mode where
// the bug this file exists for cannot happen.
//
// renderPipeline imported `act` from react. React exports that name in both
// builds and gives it a value only in development, so in the container the
// call was `undefined(...)`: the worker threw TypeError, renderChart returned
// null, and every digest since the feature shipped recorded render_failed and
// sent text-only. The import was correct, the symbol existed, TypeScript was
// satisfied, and the suite was green. Only NODE_ENV separated the two.

const __dirname = dirname(fileURLToPath(import.meta.url));
const DIST_PIPELINE = resolve(__dirname, '../../../dist/services/charting/renderPipeline.js');

describe('renderPipeline under a production React build', () => {
  // Pins the premise the other two rest on. If react ever stops hollowing out
  // act in production, they would pass for the wrong reason and this says so.
  it('is the build where act has no value', async () => {
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    vi.resetModules();
    try {
      const React = await import('react');
      expect(React.version).toBeTruthy();
      expect(typeof React.act).toBe('undefined');
    } finally {
      process.env.NODE_ENV = prev;
      vi.resetModules();
    }
  });

  // Catches the class at the point of introduction, which the render test
  // below cannot do locally without a build. Cheap, and it is the check that
  // would have stopped this reaching production in the first place.
  it('does not import a development-only React export', () => {
    const src = readFileSync(resolve(__dirname, 'renderPipeline.ts'), 'utf8');
    const reactImport = /import\s*\{([^}]*)\}\s*from\s*'react'/.exec(src);
    expect(reactImport).not.toBeNull();
    const named = (reactImport?.[1] ?? '').split(',').map((n) => n.trim().split(/\s+as\s+/)[0]);
    // act and its relatives exist in both builds and carry a value in only one.
    expect(named).not.toContain('act');
    expect(named).not.toContain('unstable_act');
  });

  // The real one. Renders through the compiled output in a child process with
  // NODE_ENV=production, which is the only arrangement that reproduces the
  // container: vitest cannot, because vite bakes the development JSX transform
  // into the chart components at transform time, so flipping NODE_ENV in
  // process breaks jsxDEV rather than exercising the pipeline.
  //
  // CI builds the API before this job (ci.yml, "Build API"), so this runs
  // there. Locally it needs `pnpm --filter api build` first.
  it.skipIf(!existsSync(DIST_PIPELINE))('renders a PNG from the compiled output', () => {
    const script = `
      const p = await import(${JSON.stringify(DIST_PIPELINE)});
      const React = await import('react');
      if (typeof React.act !== 'undefined') { console.log('NOT_PRODUCTION_BUILD'); process.exit(1); }
      const out = await p.renderToPng({
        chartKind: 'margin',
        data: { recentMarginPercent: -5.6, priorMarginPercent: 82.9, direction: 'shrinking' },
      });
      if (!out.ok) { console.log('FAILED ' + out.stage + ' ' + out.message); process.exit(1); }
      const png = Buffer.from(out.png);
      console.log('OK ' + png.length + ' ' + png.subarray(0, 8).toString('hex'));
    `;
    const stdout = execFileSync(process.execPath, ['--input-type=module', '--eval', script], {
      encoding: 'utf8',
      env: { ...process.env, NODE_ENV: 'production' },
      timeout: 60_000,
    });

    const last = stdout.trim().split('\n').pop() ?? '';
    const [, bytes, magic] = last.split(' ');
    expect(magic).toBe('89504e470d0a1a0a');
    expect(Number(bytes)).toBeGreaterThan(1000);
  });
});
