#!/usr/bin/env node
// Plot histogram + CDF of write-back delays from a CSV produced by bin/bench.mjs.
// No external deps — generates a hand-crafted SVG.
//
// Usage:
//   node bin/plot.mjs                 # picks the most recent out/bench-*.csv
//   node bin/plot.mjs out/x.csv       # plot a specific file
//
// Output: out/<basename>.svg next to the source CSV.

import { readdirSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { dirname, resolve, basename, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const OUT_DIR = resolve(REPO_ROOT, 'out');

function pickInputCsv() {
  const explicit = process.argv[2];
  if (explicit) {
    return resolve(explicit);
  }
  const candidates = readdirSync(OUT_DIR)
    .filter((f) => f.startsWith('bench-') && f.endsWith('.csv'))
    .map((f) => resolve(OUT_DIR, f));
  if (candidates.length === 0) {
    throw new Error(`No bench-*.csv files in ${OUT_DIR}. Run \`make bench\` first.`);
  }
  candidates.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  return candidates[0];
}

function parseCsv(path) {
  const lines = readFileSync(path, 'utf8').split(/\r?\n/);
  const rows = [];
  for (const line of lines) {
    if (!line || line.startsWith('#') || line.startsWith('run_id,')) {
      continue;
    }
    const parts = line.split(',');
    if (parts.length < 6) {
      continue;
    }
    const [, , , delayMsRaw, , succeededRaw] = parts;
    const delay = Number(delayMsRaw);
    const succeeded = succeededRaw.trim() === 'true';
    if (succeeded && Number.isFinite(delay)) {
      rows.push(delay);
    }
  }
  return rows;
}

function percentile(sorted, p) {
  if (sorted.length === 0) {
    return null;
  }
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

function makeHistogram(values, binCount = 20) {
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = Math.max(1, max - min);
  const binWidth = span / binCount;
  const bins = Array.from({ length: binCount }, (_, i) => ({
    lo: min + i * binWidth,
    hi: min + (i + 1) * binWidth,
    count: 0,
  }));
  for (const v of values) {
    const idx = Math.min(binCount - 1, Math.floor((v - min) / binWidth));
    bins[idx].count += 1;
  }
  return { bins, min, max };
}

function svgEscape(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    c === '&'
      ? '&amp;'
      : c === '<'
        ? '&lt;'
        : c === '>'
          ? '&gt;'
          : c === '"'
            ? '&quot;'
            : '&#39;',
  );
}

function renderSvg({ histogram, sorted, stats }) {
  const W = 920;
  const H = 540;
  const PAD = { top: 40, right: 40, bottom: 70, left: 70 };

  // Two stacked panels: histogram (top) + CDF (bottom).
  const panelH = (H - PAD.top - PAD.bottom - 30) / 2;
  const panelW = W - PAD.left - PAD.right;

  const hist = histogram;
  const maxCount = Math.max(1, ...hist.bins.map((b) => b.count));

  // Histogram bars.
  const histTop = PAD.top;
  const histBars = hist.bins
    .map((b, i) => {
      const x = PAD.left + (i / hist.bins.length) * panelW;
      const w = panelW / hist.bins.length - 2;
      const h = (b.count / maxCount) * panelH;
      const y = histTop + panelH - h;
      return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(1)}" fill="#3b82f6" />`;
    })
    .join('\n  ');

  // Histogram axes/ticks.
  const histTicks = [0, 0.25, 0.5, 0.75, 1]
    .map((t) => {
      const x = PAD.left + t * panelW;
      const ms = hist.min + t * (hist.max - hist.min);
      return `<line x1="${x}" y1="${histTop + panelH}" x2="${x}" y2="${histTop + panelH + 5}" stroke="#475569" />` +
        `<text x="${x}" y="${histTop + panelH + 18}" text-anchor="middle" font-size="11" fill="#334155">${(ms / 1000).toFixed(1)}s</text>`;
    })
    .join('\n  ');

  // CDF.
  const cdfTop = histTop + panelH + 50;
  const cdfMin = sorted[0];
  const cdfMax = sorted.at(-1);
  const cdfSpan = Math.max(1, cdfMax - cdfMin);
  const cdfPoints = sorted
    .map((v, i) => {
      const x = PAD.left + ((v - cdfMin) / cdfSpan) * panelW;
      const y = cdfTop + panelH - (i / Math.max(1, sorted.length - 1)) * panelH;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');

  const cdfTicks = [0, 0.25, 0.5, 0.75, 1]
    .map((t) => {
      const x = PAD.left + t * panelW;
      const ms = cdfMin + t * cdfSpan;
      return `<line x1="${x}" y1="${cdfTop + panelH}" x2="${x}" y2="${cdfTop + panelH + 5}" stroke="#475569" />` +
        `<text x="${x}" y="${cdfTop + panelH + 18}" text-anchor="middle" font-size="11" fill="#334155">${(ms / 1000).toFixed(1)}s</text>`;
    })
    .join('\n  ');

  const cdfYTicks = [0, 0.25, 0.5, 0.75, 1]
    .map((t) => {
      const y = cdfTop + panelH - t * panelH;
      return `<text x="${PAD.left - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" font-size="11" fill="#334155">${(t * 100).toFixed(0)}%</text>`;
    })
    .join('\n  ');

  // p50/p95/p99 markers on CDF.
  const markers = [
    { p: 50, color: '#22c55e' },
    { p: 95, color: '#f59e0b' },
    { p: 99, color: '#ef4444' },
  ]
    .map(({ p, color }) => {
      const v = stats[`p${p}`];
      if (v === null) {
        return '';
      }
      const x = PAD.left + ((v - cdfMin) / cdfSpan) * panelW;
      return `<line x1="${x.toFixed(1)}" y1="${cdfTop}" x2="${x.toFixed(1)}" y2="${cdfTop + panelH}" stroke="${color}" stroke-dasharray="4 3" />` +
        `<text x="${x.toFixed(1)}" y="${cdfTop - 6}" text-anchor="middle" font-size="11" fill="${color}">p${p}=${(v / 1000).toFixed(1)}s</text>`;
    })
    .join('\n  ');

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" font-family="ui-sans-serif, system-ui, sans-serif">
  <rect width="${W}" height="${H}" fill="#ffffff" />
  <text x="${W / 2}" y="22" text-anchor="middle" font-size="14" font-weight="600" fill="#0f172a">
    Lambda S3 Files write-back visibility delay (n=${stats.n})
  </text>

  <!-- Histogram panel -->
  <text x="${PAD.left}" y="${histTop - 8}" font-size="12" fill="#0f172a">Histogram (count per bin)</text>
  <line x1="${PAD.left}" y1="${histTop}" x2="${PAD.left}" y2="${histTop + panelH}" stroke="#475569" />
  <line x1="${PAD.left}" y1="${histTop + panelH}" x2="${PAD.left + panelW}" y2="${histTop + panelH}" stroke="#475569" />
  ${histBars}
  ${histTicks}
  <text x="${PAD.left + panelW / 2}" y="${histTop + panelH + 40}" text-anchor="middle" font-size="11" fill="#334155">delay (seconds)</text>

  <!-- CDF panel -->
  <text x="${PAD.left}" y="${cdfTop - 22}" font-size="12" fill="#0f172a">Cumulative distribution</text>
  <line x1="${PAD.left}" y1="${cdfTop}" x2="${PAD.left}" y2="${cdfTop + panelH}" stroke="#475569" />
  <line x1="${PAD.left}" y1="${cdfTop + panelH}" x2="${PAD.left + panelW}" y2="${cdfTop + panelH}" stroke="#475569" />
  <polyline points="${cdfPoints}" fill="none" stroke="#0ea5e9" stroke-width="1.6" />
  ${markers}
  ${cdfTicks}
  ${cdfYTicks}
  <text x="${PAD.left + panelW / 2}" y="${cdfTop + panelH + 40}" text-anchor="middle" font-size="11" fill="#334155">delay (seconds)</text>

  <text x="${PAD.left}" y="${H - 12}" font-size="11" fill="#475569">
    p50=${svgEscape((stats.p50 / 1000).toFixed(1))}s · p95=${svgEscape((stats.p95 / 1000).toFixed(1))}s · p99=${svgEscape((stats.p99 / 1000).toFixed(1))}s · max=${svgEscape((stats.max / 1000).toFixed(1))}s
  </text>
</svg>
`;
}

function main() {
  const csvPath = pickInputCsv();
  const delays = parseCsv(csvPath);
  if (delays.length === 0) {
    throw new Error(`No successful runs found in ${csvPath}.`);
  }
  const sorted = [...delays].sort((a, b) => a - b);
  const stats = {
    n: sorted.length,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: sorted.at(-1),
  };
  const histogram = makeHistogram(sorted);
  const svg = renderSvg({ histogram, sorted, stats });

  const svgPath = resolve(
    dirname(csvPath),
    `${basename(csvPath, extname(csvPath))}.svg`,
  );
  writeFileSync(svgPath, svg, 'utf8');
  process.stdout.write(`Wrote ${svgPath}\n`);
  process.stdout.write(
    `n=${stats.n} p50=${stats.p50}ms p95=${stats.p95}ms p99=${stats.p99}ms max=${stats.max}ms\n`,
  );
}

main();
