import fs from 'node:fs';
import path from 'node:path';
import type { GenerationResult } from '../src/lib/constants';
import { CONCEPTS } from '../src/lib/constants';

/**
 * Rewrites the "## 4. Results" table in README.md from results.json.
 *
 * Run with: npx tsx scripts/update-readme-results.ts
 *
 * Keeping the table generated (rather than hand-written) means it can never
 * drift away from the saved results.
 */

const ROOT = process.cwd();
const README_PATH = path.join(ROOT, 'README.md');
const RESULTS_PATH = path.join(ROOT, 'results.json');

const TABLE_HEADER =
  '| # | Concept | Overall | Parsable | In viewBox | Title + 3 labels | Animated | No scripts | Model | Tokens (in/out) | Cost (USD) | Retries |';
const TABLE_DIVIDER =
  '| :-- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :-- |';

function verdict(passed: boolean): string {
  return passed ? 'pass' : 'FAIL';
}

const results = JSON.parse(fs.readFileSync(RESULTS_PATH, 'utf8')) as GenerationResult[];

const rows = CONCEPTS.map((concept) => {
  const result = results.find((candidate) => candidate.conceptId === concept.id);

  if (!result) {
    return `| ${concept.id} | ${concept.subject} | not generated | - | - | - | - | - | - | - | - | - |`;
  }

  const checks = result.validation.checks;

  return [
    `| ${concept.id}`,
    concept.subject,
    result.validation.valid ? '**pass**' : '**FAIL**',
    verdict(checks.isParsable),
    verdict(checks.withinViewBox),
    verdict(checks.hasTitleAndLabels),
    verdict(checks.hasAnimation),
    verdict(checks.noScripts),
    `\`${result.modelName}\``,
    `${result.inputTokens} / ${result.outputTokens}`,
    `$${result.cost.toFixed(5)}`,
    String(result.retries),
  ].join(' | ') + ' |';
});

const totalCost = results.reduce((sum, result) => sum + result.cost, 0);
const totalTokensIn = results.reduce((sum, result) => sum + result.inputTokens, 0);
const totalTokensOut = results.reduce((sum, result) => sum + result.outputTokens, 0);
const totalRetries = results.reduce((sum, result) => sum + result.retries, 0);
const validCount = results.filter((result) => result.validation.valid).length;

rows.push(
  `| **Total** | **${results.length} diagrams** | **${validCount}/${results.length} valid** | | | | | | | **${totalTokensIn} / ${totalTokensOut}** | **$${totalCost.toFixed(5)}** | **${totalRetries}** |`
);

const lines = fs.readFileSync(README_PATH, 'utf8').split('\n');

const headerIndex = lines.findIndex((line) => line.trim() === TABLE_HEADER);
if (headerIndex === -1) {
  console.error('Could not find the results table header in README.md.');
  process.exit(1);
}

// The table is the header, the divider and every following line that starts
// with a pipe. Replacing the whole block keeps stale rows from lingering.
let endIndex = headerIndex + 1;
while (endIndex < lines.length && lines[endIndex].trim().startsWith('|')) {
  endIndex++;
}

const updated = [
  ...lines.slice(0, headerIndex),
  TABLE_HEADER,
  TABLE_DIVIDER,
  ...rows,
  ...lines.slice(endIndex),
].join('\n');

fs.writeFileSync(README_PATH, updated, 'utf8');
console.log(`Updated the README results table (${results.length} results).`);
console.log([TABLE_HEADER, TABLE_DIVIDER, ...rows].join('\n'));
