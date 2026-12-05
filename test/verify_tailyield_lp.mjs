import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import {
  computeConcentratedPosition,
  evaluatePositionAtPrice,
  runOhlcvBacktest,
  scorePoolTailRisk,
} from '../src/lp_math_and_backtester.mjs';
import {
  buildUnsignedLpPlanTransaction,
  decodeBase58,
  encodeBase58,
  inspectSolanaMintsBatch,
  solanaRpcCall,
} from '../src/solana_mainnet.mjs';
import { createTailYieldServer } from '../src/server.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(HERE, '..');
const TRACK_ROOT = path.resolve(APP_ROOT, '..');

async function testSuite1QuantInvariants() {
  // 1. Deposit value conservation across spot regimes
  const posIn = computeConcentratedPosition({
    spotPrice: 100,
    lowerPrice: 90,
    upperPrice: 110,
    capitalUsd: 10_000,
  });
  const check0 = evaluatePositionAtPrice(posIn, 100);
  assert.ok(Math.abs(check0.lpValueUsd - 10_000) < 1e-8, 'Entry LP value must equal capitalUsd');
  assert.ok(Math.abs(check0.ilUsd) < 1e-8, 'IL at entry spot must be 0');
  assert.ok(
    posIn.capitalEfficiency > 19 && posIn.capitalEfficiency < 22,
    `Expected ~20.5x capital efficiency for +-10% band, got ${posIn.capitalEfficiency}`,
  );

  // 2. Non-positivity of Impermanent Loss across 50 prices from 20 to 400
  for (let i = 1; i <= 50; i++) {
    const p = 20 + i * 7.6;
    const mark = evaluatePositionAtPrice(posIn, p);
    assert.ok(mark.ilUsd <= 1e-9, `IL must be <= 0 at price ${p}, got ${mark.ilUsd}`);
    if (Math.abs(p - 100) > 1) {
      assert.ok(mark.lpValueUsd < mark.hodlValueUsd, `LP value must be strictly < HODL away from entry (${p})`);
    }
  }

  // 3. Phantom-TVL anomaly vs deep bilateral pool
  const trap = scorePoolTailRisk({
    reserveUsd: 1_938_598_348,
    volume24hUsd: 3_259_249,
    poolAgeHours: 96,
  });
  assert.equal(trap.riskTier, 'HIGH_RISK', 'Expected HIGH_RISK on $1.93B single-sided reserve anomaly');
  assert.ok(trap.effectiveTvlUsd < 20_000_000, 'Effective TVL must be clamped down on phantom reserve');

  const safe = scorePoolTailRisk({
    reserveUsd: 14_430_000,
    volume24hUsd: 196_000_000,
    poolAgeHours: 4000,
  });
  assert.equal(safe.riskTier, 'INSTITUTIONAL_GRADE');

  // 4. Deterministic backtest accounting identity
  const syntheticCandles = Array.from({ length: 24 }, (_, idx) => {
    const base = 60 + Math.sin(idx / 3) * 3;
    return [1796000000 + idx * 3600, base, base + 0.8, base - 0.8, base + 0.2, 1_200_000];
  });
  const bt = runOhlcvBacktest({
    candles: syntheticCandles,
    lowerPrice: 55,
    upperPrice: 65,
    capitalUsd: 5000,
    feeRate: 0.0025,
    effectivePoolTvlUsd: 2_000_000,
  });
  const expectedNet = bt.summary.finalLpPrincipalUsd + bt.summary.grossFeesUsd - bt.summary.roundTripSlippageUsd;
  assert.ok(Math.abs(bt.summary.netEquityUsd - expectedNet) <= 0.02, 'Backtest net equity identity mismatch');
  console.log('  [PASS] Suite 1: Concentrated LP math, IL<=0 theorem, Phantom-TVL detector & OHLCV backtester');
}

async function testSuite2LiveSolanaMainnet() {
  // Base58 roundtrip
  const sampleMint = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
  assert.equal(encodeBase58(decodeBase58(sampleMint)), sampleMint);

  // Batch decode Circle USDC (SPL) + NVIDIA xStock NVDAx (Token-2022) + SPYx (Token-2022)
  const usdc = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
  const nvdax = 'Xsc9qvGR1efVDFGLrVsmkzv3qi45LTBjeUKSPmx9qEh';
  const spyx = 'XsoCS1TfEyfFhfvj8EtZ528L3CaKBDBRqRapnBbDF2W';
  const batch = await inspectSolanaMintsBatch([usdc, nvdax, spyx]);
  assert.ok(batch.slot > 300_000_000, `Expected live Solana Mainnet slot, got ${batch.slot}`);
  assert.equal(batch.mints[usdc]?.decimals, 6);
  assert.equal(batch.mints[usdc]?.tokenStandard, 'SPL Token');
  assert.equal(batch.mints[nvdax]?.tokenStandard, 'Token-2022 (Extensions)');
  assert.ok(batch.mints[nvdax]?.extensionBytes > 0, 'Expected Token-2022 extension bytes on NVDAx');
  assert.equal(batch.mints[spyx]?.tokenStandard, 'Token-2022 (Extensions)');

  // Build unsigned transaction anchored to live Mainnet recentBlockhash
  const tx = await buildUnsignedLpPlanTransaction({
    payerPubkey: '5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1',
    poolAddress: '49iMatQtoyabsYAQc8GafVq6aeBFVDxSRH44oiatyyw6',
    dexId: 'raydium-clmm',
    lowerPrice: 120,
    upperPrice: 150,
    capitalUsd: 2500,
  });
  const rawTx = Buffer.from(tx.transactionBase64, 'base64');
  assert.equal(rawTx.length, tx.wireByteLength);
  assert.equal(rawTx[0], 1, 'Expected 1 signature slot in compact-u16');

  // Execute read-only Mainnet SVM simulation (`sigVerify: false`) to prove 0 InstructionErrors
  const sim = await solanaRpcCall('simulateTransaction', [
    tx.transactionBase64,
    { encoding: 'base64', sigVerify: false, replaceRecentBlockhash: true },
  ]);
  assert.equal(sim.result?.value?.err, null, `Mainnet simulateTransaction failed: ${JSON.stringify(sim.result?.value?.err)}`);
  console.log(`  [PASS] Suite 2: Live Solana Mainnet RPC (slot #${batch.slot}), SPL + Token-2022 decoder & SVM-simulated unsigned tx (err=null)`);
}

async function testSuite3HttpAndSolanaActions() {
  const server = createTailYieldServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  try {
    const health = await fetch(`${base}/api/health`).then((r) => r.json());
    assert.equal(health.ok, true);

    const overview = await fetch(`${base}/api/overview`).then((r) => r.json());
    assert.ok(Array.isArray(overview.pools) && overview.pools.length >= 6, 'Expected curated Solana pools');
    assert.equal(overview.attribution?.url, 'https://www.coingecko.com/');

    const btRes = await fetch(`${base}/api/backtest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        poolAddress: '49iMatQtoyabsYAQc8GafVq6aeBFVDxSRH44oiatyyw6',
        poolName: 'NVDAx / USDC',
        dexId: 'raydium-clmm',
        capitalUsd: 5000,
      }),
    }).then((r) => r.json());
    assert.ok(btRes.backtest?.summary?.barsCount >= 10, 'Expected real historical candles in backtest');
    assert.equal(btRes.bandComparison?.length, 4, 'Expected 4 regime bands');

    // Solana Actions / Blink specification compliance
    const actionsJson = await fetch(`${base}/actions.json`).then((r) => r.json());
    assert.ok(Array.isArray(actionsJson.rules));

    const actGetResp = await fetch(`${base}/api/actions/lp-plan?pool=49iMatQtoyabsYAQc8GafVq6aeBFVDxSRH44oiatyyw6&dex=raydium-clmm&lower=120&upper=150&capital=2500`);
    assert.equal(actGetResp.headers.get('x-action-version'), '2.2');
    const actMeta = await actGetResp.json();
    assert.equal(actMeta.type, 'action');

    const actPost = await fetch(`${base}/api/actions/lp-plan?pool=49iMatQtoyabsYAQc8GafVq6aeBFVDxSRH44oiatyyw6&dex=raydium-clmm&lower=120&upper=150&capital=2500`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: '5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1' }),
    }).then((r) => r.json());
    assert.equal(actPost.type, 'transaction');
    assert.ok(actPost.transaction.length > 100);

    const html = await fetch(`${base}/`).then((r) => r.text());
    assert.ok(html.includes('Data powered by CoinGecko'), 'Missing mandatory CoinGecko attribution in UI');
    assert.ok(html.includes('https://www.coingecko.com/'), 'Missing CoinGecko attribution link in UI');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  console.log('  [PASS] Suite 3: Full-stack HTTP endpoints, CoinGecko attribution & Solana Actions v2.2 Blink spec');
}

function testSuite4FrontendScriptAndScreenshots() {
  const html = fs.readFileSync(path.join(APP_ROOT, 'public/index.html'), 'utf8');
  const m = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(m, 'Inline <script> not found in public/index.html');
  // Compile via node:vm to verify 0 syntax errors
  new vm.Script(m[1], { filename: 'public/index.html' });

  const shotsDir = path.join(APP_ROOT, 'docs/screenshots');
  assert.ok(fs.existsSync(shotsDir), 'docs/screenshots directory missing');
  const pngs = fs.readdirSync(shotsDir).filter((f) => f.endsWith('.png'));
  assert.ok(pngs.length >= 2, `Expected >=2 screenshots per hackathon README rules, found ${pngs.length}`);
  for (const f of pngs) {
    const buf = fs.readFileSync(path.join(shotsDir, f));
    assert.equal(buf.subarray(0, 4).toString('hex'), '89504e47', `${f} is not a valid PNG`);
    assert.ok(buf.length > 30_000, `${f} suspiciously small (${buf.length} B)`);
  }
  console.log(`  [PASS] Suite 4: public/index.html inline JS syntax clean & ${pngs.length} valid PNG screenshots verified`);
}

function testSuite5HygieneAndZeroLeaks() {
  const forbidden = [
    { name: 'GitHub PAT', re: /\b(ghp_|github_pat_|gho_)[A-Za-z0-9_]{20,}\b/ },
    { name: 'CoinGecko live key', re: /\bCG-[A-Za-z0-9]{18,}\b/ },
    { name: 'Private key header', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
    { name: 'Local Windows user path', re: /Users\\21424|Users\/21424|\.gemini|antigravity/i },
    { name: 'Local workspace Chinese path', re: /[A-Z]:\\项目文件夹|[A-Z]:\/项目文件夹/ },
    { name: 'Unresolved TODO placeholder', re: /\{TODO\}|TODO:/ },
  ];

  let scanned = 0;
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === '__pycache__') throw new Error(`Cache dir found: ${full}`);
        walk(full);
      } else if (!/\.(png|jpg|webp|ico)$/i.test(entry.name)) {
        if (entry.name === 'verify_tailyield_lp.mjs') continue;
        const text = fs.readFileSync(full, 'utf8');
        for (const pat of forbidden) {
          if (pat.re.test(text)) {
            throw new Error(`Forbidden ${pat.name} leak in ${path.relative(TRACK_ROOT, full)}`);
          }
        }
        scanned++;
      }
    }
  }

  walk(TRACK_ROOT);
  console.log(`  [PASS] Suite 5: Zero-leak & repo hygiene scan passed across ${scanned} text/code files`);
}

async function main() {
  await testSuite1QuantInvariants();
  await testSuite2LiveSolanaMainnet();
  await testSuite3HttpAndSolanaActions();
  testSuite4FrontendScriptAndScreenshots();
  testSuite5HygieneAndZeroLeaks();
  console.log('\nALL_5_TAILYIELD_LP_SUITES_PASSED (EXIT 0)');
}

main().catch((err) => {
  console.error('VERIFICATION FAILED:', err);
  process.exit(1);
});
