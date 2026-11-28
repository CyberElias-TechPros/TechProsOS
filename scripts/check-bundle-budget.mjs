/**
 * Initial-JS budget gate.
 *
 * The initial graph is whatever the browser must fetch before first paint: the entry module plus
 * every chunk the document `modulepreload`s. This used to be inferred from a filename regex
 * (`index|vendor|db|motion`), which silently rotted — `db-` became `store-`, and `charts-`,
 * `anim-` and `rolldown-runtime-` were never matched at all. The gate therefore reported ~131 KB
 * for a document that actually preloaded ~360 KB, against a 300 KB bar.
 *
 * So it is derived from `dist/index.html`, the artefact the browser reads, and nothing else.
 * `tests/bundle-budget.test.ts` covers the parser and, when a build exists, the real measurement.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { join } from 'node:path';

/** `CONSTRAINTS.md`: initial-chunk JS ≤ 300 KB gzip. */
export const BUDGET_BYTES = 300 * 1024;

/**
 * Extract the filenames of the initial JS graph from an HTML document.
 *
 * Rules, in order of why they matter:
 * - `<script type="module" src>` is the entry point and always counts.
 * - `<link rel="modulepreload" href>` chunks are fetched in parallel with the entry and count.
 * - Stylesheets, icons and the web manifest are not JS.
 * - A preload carrying `media` or `disabled` is deferred by the browser and does not count.
 */
export function initialJsFiles(html) {
  const files = [];
  const push = src => {
    const name = src.split('/').pop();
    if (name && name.endsWith('.js') && !files.includes(name)) files.push(name);
  };

  for (const match of html.matchAll(/<script\b[^>]*>/gi)) {
    const tag = match[0];
    if (!/type\s*=\s*["']module["']/i.test(tag)) continue;
    const src = tag.match(/\bsrc\s*=\s*["']([^"']+)["']/i)?.[1];
    if (src) push(src);
  }

  for (const match of html.matchAll(/<link\b[^>]*>/gi)) {
    const tag = match[0];
    if (!/rel\s*=\s*["']modulepreload["']/i.test(tag)) continue;
    if (/\bmedia\s*=/i.test(tag) || /\bdisabled\b/i.test(tag)) continue;
    const href = tag.match(/\bhref\s*=\s*["']([^"']+)["']/i)?.[1];
    if (href) push(href);
  }

  if (!files.length) throw new Error('No entry module found in the document: is this a built index.html?');
  return files;
}

/** Pure budget decision, so the rule is testable without touching the filesystem. */
export function evaluateBudget(measured, budgetBytes = BUDGET_BYTES) {
  const totalBytes = measured.reduce((sum, entry) => sum + entry.gzipBytes, 0);
  const largest = [...measured].sort((a, b) => b.gzipBytes - a.gzipBytes);
  return { pass: totalBytes <= budgetBytes, totalBytes, budgetBytes, largest };
}

function main() {
  const indexPath = 'dist/index.html';
  if (!existsSync(indexPath)) {
    console.error(`FAIL: ${indexPath} not found — run the production build first.`);
    process.exit(1);
  }

  const files = initialJsFiles(readFileSync(indexPath, 'utf8'));
  const measured = [];
  for (const file of files) {
    const path = join('dist/assets', file);
    if (!existsSync(path)) {
      console.error(`FAIL: ${path} is referenced by index.html but was not emitted.`);
      process.exit(1);
    }
    const gzipBytes = gzipSync(readFileSync(path)).length;
    measured.push({ file, gzipBytes });
    console.log(`${file.padEnd(38)} ${(gzipBytes / 1024).toFixed(2)} KB gzip`);
  }

  const result = evaluateBudget(measured);
  console.log(`Initial JS total: ${(result.totalBytes / 1024).toFixed(2)} KB gzip (budget ${(result.budgetBytes / 1024).toFixed(0)} KB)`);

  if (!result.pass) {
    console.error(`FAIL: initial JS exceeds the ${(result.budgetBytes / 1024).toFixed(0)} KB gzip budget by ${((result.totalBytes - result.budgetBytes) / 1024).toFixed(2)} KB.`);
    console.error('Largest initial chunks:');
    for (const entry of result.largest.slice(0, 5)) console.error(`  ${entry.file} ${(entry.gzipBytes / 1024).toFixed(2)} KB`);
    const deferred = readdirSync('dist/assets').filter(f => f.endsWith('.js') && !files.includes(f));
    console.error(`Deferred route chunks (not initial): ${deferred.length}`);
    process.exit(1);
  }
  console.log('PASS: initial JS within budget');
}

// Only run when invoked as a script, so tests can import the pure helpers.
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) main();
