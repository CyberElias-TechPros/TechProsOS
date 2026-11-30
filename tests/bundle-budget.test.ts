// @vitest-environment node
/**
 * The initial-JS budget must be measured from what the browser actually loads.
 *
 * `CONSTRAINTS.md` sets an initial-chunk budget of 300 KB gzip. The old check guessed the initial
 * graph from a filename regex (`index|vendor|db|motion`). `db-` stopped existing when the chunk was
 * renamed `store-`, and `charts-`, `anim-` and `rolldown-runtime-` were never matched at all — so the
 * gate reported ~131 KB for a document that modulepreloads ~360 KB. A budget that silently measures
 * the wrong set of files is worse than no budget.
 *
 * These tests exercise the parser directly (deterministic, no build required) and then, when a build
 * is present, assert the real artefact stays inside the budget the constraint document promises.
 */
import { existsSync, readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { initialJsFiles, evaluateBudget, type MeasuredChunk } from '../scripts/check-bundle-budget.mjs';

const html = (head: string) => `<!doctype html><html><head>${head}</head><body><div id="root"></div></body></html>`;

describe('initial JS graph parsing', () => {
  it('collects the entry module and every modulepreload, deduplicated', () => {
    const doc = html(`
      <script type="module" crossorigin src="/assets/index-AAA.js"></script>
      <link rel="modulepreload" crossorigin href="/assets/vendor-BBB.js">
      <link rel="modulepreload" crossorigin href="/assets/charts-CCC.js">
      <link rel="modulepreload" crossorigin href="/assets/index-AAA.js">
    `);
    expect(initialJsFiles(doc)).toEqual(['index-AAA.js', 'vendor-BBB.js', 'charts-CCC.js']);
  });

  it('ignores stylesheets, icons, manifests and route chunks that are not preloaded', () => {
    const doc = html(`
      <script type="module" crossorigin src="/assets/index-AAA.js"></script>
      <link rel="stylesheet" crossorigin href="/assets/index-ZZZ.css">
      <link rel="icon" href="/favicon.svg">
      <link rel="manifest" href="/manifest.webmanifest">
      <link rel="modulepreload" href="/assets/Login-QQQ.js" data-route-only="true" media="print">
    `);
    // A preloaded chunk counts only if it has no deferring attribute; plain route chunks are fetched later.
    expect(initialJsFiles(doc)).toContain('index-AAA.js');
    expect(initialJsFiles(doc)).not.toContain('index-ZZZ.css');
    expect(initialJsFiles(doc)).not.toContain('favicon.svg');
    expect(initialJsFiles(doc)).not.toContain('manifest.webmanifest');
  });

  it('fails loudly when the document has no entry module', () => {
    expect(() => initialJsFiles(html(''))).toThrow(/entry/i);
  });

  it('reports PASS under budget and FAIL over budget with the offending files listed', () => {
    const under = evaluateBudget([{ file: 'index-AAA.js', gzipBytes: 100 * 1024 }], 300 * 1024);
    expect(under.pass).toBe(true);
    expect(under.totalBytes).toBe(100 * 1024);

    const over = evaluateBudget(
      [
        { file: 'index-AAA.js', gzipBytes: 120 * 1024 },
        { file: 'charts-CCC.js', gzipBytes: 111 * 1024 },
        { file: 'anim-DDD.js', gzipBytes: 90 * 1024 },
      ],
      300 * 1024,
    );
    expect(over.pass).toBe(false);
    expect(over.totalBytes).toBeGreaterThan(300 * 1024);
    expect(over.largest[0].file).toBe('index-AAA.js');
  });
});

describe('the shipped build respects the documented budget', () => {
  const distIndex = 'dist/index.html';
  it.skipIf(!existsSync(distIndex))('initial graph is within 300 KB gzip', () => {
    const files = initialJsFiles(readFileSync(distIndex, 'utf8'));
    const measured: MeasuredChunk[] = files
      .filter((f: string) => existsSync(`dist/assets/${f}`))
      .map((f: string) => ({ file: f, gzipBytes: gzipSize(`dist/assets/${f}`) }));
    expect(measured.length).toBe(files.length);
    const result = evaluateBudget(measured, 300 * 1024);
    expect(result.pass, `measured ${(result.totalBytes / 1024).toFixed(1)} KB from ${files.join(', ')}`).toBe(true);
  });
});

function gzipSize(path: string): number {
  return gzipSync(readFileSync(path)).length;
}
