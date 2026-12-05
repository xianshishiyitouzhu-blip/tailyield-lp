import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createTailYieldServer } from '../src/server.mjs';

const execFileAsync = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.resolve(HERE, '../docs/screenshots');

function findEdge() {
  const candidates = [
    process.env.EDGE_BIN || '',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ];
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  throw new Error('Microsoft Edge not found');
}

async function captureUrl(edge, profileRoot, url, outPath, height = 1040) {
  const subProfile = fs.mkdtempSync(path.join(profileRoot, 'p-'));
  await execFileAsync(
    edge,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--hide-scrollbars',
      `--window-size=1480,${height}`,
      '--virtual-time-budget=4500',
      `--user-data-dir=${subProfile}`,
      `--screenshot=${outPath}`,
      url,
    ],
    { timeout: 30000 },
  );
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const edge = findEdge();
  const server = createTailYieldServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  // Pre-warm /api/overview cache before launching browser tabs
  await fetch(`${base}/api/overview`);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tailyield-shots-'));
  try {
    await captureUrl(
      edge,
      tmpRoot,
      `${base}/`,
      path.join(OUT_DIR, '01_cross_dex_and_backtester_overview.png'),
      1120,
    );
    await captureUrl(
      edge,
      tmpRoot,
      `${base}/?cat=${encodeURIComponent('Tokenized Stocks (RWA)')}`,
      path.join(OUT_DIR, '02_tokenized_xstocks_token2022_backtest.png'),
      1120,
    );
    await captureUrl(
      edge,
      tmpRoot,
      `${base}/?cat=${encodeURIComponent('Long-Tail Trap Case')}`,
      path.join(OUT_DIR, '03_phantom_tvl_trap_detection.png'),
      1040,
    );
    console.log('Captured screenshots:', fs.readdirSync(OUT_DIR));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
