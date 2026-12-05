import dns from 'node:dns';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CURATED_SOLANA_POOLS } from '../src/coingecko_client.mjs';

dns.setDefaultResultOrder('ipv4first');

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT_PATH = path.resolve(HERE, '../data/verified_live_snapshot.json');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchWithBackoff(url) {
  let lastErr = null;
  for (let i = 0; i < 5; i++) {
    try {
      const res = await fetch(url, {
        headers: { Accept: 'application/json', 'User-Agent': 'TailYieldLP-Snapshot/1.0' },
        signal: AbortSignal.timeout(12000),
      });
      const text = await res.text();
      if (res.ok && (text.trim().startsWith('{') || text.trim().startsWith('['))) {
        return JSON.parse(text);
      }
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastErr = err;
    }
    await sleep(3000 * (i + 1));
  }
  throw new Error(`Failed after retries: ${url} (${lastErr?.message || lastErr})`);
}

async function main() {
  let existing = {};
  if (fs.existsSync(OUT_PATH)) {
    try {
      existing = JSON.parse(fs.readFileSync(OUT_PATH, 'utf8'));
    } catch {}
  }

  const joined = CURATED_SOLANA_POOLS.map((p) => p.address).join(',');
  const multiPools =
    existing.multiPools ||
    (await fetchWithBackoff(`https://api.geckoterminal.com/api/v2/networks/solana/pools/multi/${joined}`));

  const cgPrices =
    existing.cgPrices ||
    (await fetchWithBackoff(
      'https://api.coingecko.com/api/v3/simple/price?ids=solana,usd-coin,nvidia-xstock,sp500-xstock,tesla-xstock,pax-gold,jupiter-exchange-solana,raydium,bonk&vs_currencies=usd&include_24hr_change=true&include_24hr_vol=true',
    ));

  const ohlcvByCoin = { ...(existing.ohlcvByCoin || {}) };
  for (const coinId of ['solana', 'nvidia-xstock', 'sp500-xstock', 'monero']) {
    if (Array.isArray(ohlcvByCoin[coinId]) && ohlcvByCoin[coinId].length >= 10) continue;
    await sleep(1500);
    const raw = await fetchWithBackoff(
      `https://api.coingecko.com/api/v3/coins/${coinId}/ohlc?vs_currency=usd&days=7`,
    );
    ohlcvByCoin[coinId] = raw.map((row) => [
      Math.floor(Number(row[0]) / 1000),
      Number(row[1]),
      Number(row[2]),
      Number(row[3]),
      Number(row[4]),
      650_000,
    ]);
  }

  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
  fs.writeFileSync(
    OUT_PATH,
    JSON.stringify(
      {
        capturedAtUtc: existing.capturedAtUtc || new Date().toISOString(),
        multiPools,
        cgPrices,
        ohlcvByCoin,
      },
      null,
      2,
    ) + '\n',
    'utf8',
  );
  console.log(
    JSON.stringify({
      saved: true,
      pools: multiPools?.data?.length || 0,
      coinsOhlc: Object.keys(ohlcvByCoin),
    }),
  );
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
