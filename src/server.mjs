import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  getMarketPulseAndCuratedPools,
  getPoolOhlcv,
  searchSolanaPools,
} from './coingecko_client.mjs';
import {
  computeConcentratedPosition,
  inferPoolFeeRate,
  runOhlcvBacktest,
  scorePoolTailRisk,
} from './lp_math_and_backtester.mjs';
import {
  buildUnsignedLpPlanTransaction,
  inspectSolanaMintsBatch,
  inspectSolanaWallet,
  solanaRpcCall,
} from './solana_mainnet.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(HERE, '../public');

// Optional .env loader (zero external deps)
const envPath = path.resolve(HERE, '../.env');
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq > 0) {
      const k = trimmed.slice(0, eq).trim();
      const v = trimmed.slice(eq + 1).trim();
      if (!(k in process.env)) process.env[k] = v;
    }
  }
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

const ACTION_CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,PUT,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, Content-Encoding, Accept-Encoding, X-Action-Version, X-Blockchain-Ids',
  'Access-Control-Expose-Headers': 'X-Action-Version, X-Blockchain-Ids',
  'X-Action-Version': '2.2',
  'X-Blockchain-Ids': 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
};

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...ACTION_CORS_HEADERS,
    ...extraHeaders,
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 512_000) reject(new Error('Request body too large'));
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(new Error(`Invalid JSON body: ${e.message}`));
      }
    });
    req.on('error', reject);
  });
}

export function createTailYieldServer() {
  return http.createServer(async (req, res) => {
    try {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, ACTION_CORS_HEADERS);
        res.end();
        return;
      }

      const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      const pathname = url.pathname;

      // 1. Solana Actions discovery (`actions.json`)
      if (req.method === 'GET' && pathname === '/actions.json') {
        sendJson(res, 200, {
          rules: [{ pathPattern: '/api/actions/**', apiPath: '/api/actions/**' }],
        });
        return;
      }

      // 2. Solana Action / Blink endpoint (`/api/actions/lp-plan`)
      if (pathname === '/api/actions/lp-plan') {
        const poolAddr = url.searchParams.get('pool') || 'Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE';
        const dex = url.searchParams.get('dex') || 'orca';
        const lower = Number(url.searchParams.get('lower') || 52);
        const upper = Number(url.searchParams.get('upper') || 68);
        const capital = Number(url.searchParams.get('capital') || 2500);

        if (req.method === 'GET') {
          sendJson(res, 200, {
            type: 'action',
            icon: `${url.origin}/logo.svg`,
            title: `TailYieldLP — Commit Audited LP Range ($${capital})`,
            description: `Record & stage concentrated LP range [$${lower} – $${upper}] on ${dex.toUpperCase()} (${poolAddr.slice(0, 8)}...) verified via CoinGecko API + Solana Mainnet SPL Mint Guard.`,
            label: 'Sign LP Range Intent',
            links: {
              actions: [
                {
                  type: 'transaction',
                  label: `Commit $${capital} Range [$${lower}–$${upper}]`,
                  href: `/api/actions/lp-plan?pool=${encodeURIComponent(poolAddr)}&dex=${encodeURIComponent(dex)}&lower=${lower}&upper=${upper}&capital=${capital}`,
                },
              ],
            },
          });
          return;
        }

        if (req.method === 'POST') {
          const body = await readJsonBody(req);
          if (!body.account) {
            sendJson(res, 400, { error: 'Missing Solana wallet account in Action POST body' });
            return;
          }
          const built = await buildUnsignedLpPlanTransaction({
            payerPubkey: body.account,
            poolAddress: poolAddr,
            dexId: dex,
            lowerPrice: lower,
            upperPrice: upper,
            capitalUsd: capital,
          });
          sendJson(res, 200, {
            type: 'transaction',
            transaction: built.transactionBase64,
            message: `Staged TailYieldLP range [$${lower} – $${upper}] on Solana Mainnet (${built.rpcHost}).`,
          });
          return;
        }
      }

      // 3. Health & RPC status
      if (req.method === 'GET' && pathname === '/api/health') {
        const slotRes = await solanaRpcCall('getSlot', [{ commitment: 'confirmed' }]);
        sendJson(res, 200, {
          ok: true,
          service: 'TailYieldLP',
          solanaMainnetSlot: slotRes.result,
          solanaRpcHost: slotRes.rpcHost,
          attribution: 'Data powered by CoinGecko (https://www.coingecko.com/)',
        });
        return;
      }

      // 4. Overview: CoinGecko Market Pulse + 8 Solana Pools + Live On-Chain SPL/Token-2022 Mint Audit
      if (req.method === 'GET' && pathname === '/api/overview') {
        const overview = await getMarketPulseAndCuratedPools();
        const baseMints = overview.pools.map((p) => p.baseMint).filter(Boolean);
        const onchain = await inspectSolanaMintsBatch(baseMints);

        const enrichedPools = overview.pools.map((p) => {
          const mintAudit = onchain.mints[p.baseMint] || null;
          const risk = scorePoolTailRisk({
            reserveUsd: p.reserveUsd,
            volume24hUsd: p.volume24hUsd,
            fdvUsd: p.fdvUsd,
            poolAgeHours: p.poolAgeHours,
            buys24h: p.buys24h,
            sells24h: p.sells24h,
            mintAuthorityActive: Boolean(mintAudit?.mintAuthorityActive),
            freezeAuthorityActive: Boolean(mintAudit?.freezeAuthorityActive),
          });
          const estDailyFeesPoolUsd = p.volume24hUsd * p.feeRate;
          const riskAdjustedFeeYield24hPct =
            risk.effectiveTvlUsd > 0 ? (estDailyFeesPoolUsd / risk.effectiveTvlUsd) * 100 : 0;

          return {
            ...p,
            onchainMintAudit: mintAudit,
            risk,
            estDailyFeesPoolUsd: Number(estDailyFeesPoolUsd.toFixed(2)),
            riskAdjustedFeeYield24hPct: Number(riskAdjustedFeeYield24hPct.toFixed(4)),
          };
        });

        sendJson(res, 200, {
          apiMode: overview.apiMode,
          dataSource: overview.dataSource,
          attribution: overview.attribution,
          solanaMainnetSlot: onchain.slot,
          solanaRpcHost: onchain.rpcHost,
          marketPulse: overview.marketPulse,
          pools: enrichedPools,
        });
        return;
      }

      // 5. Search across CoinGecko 51M+ tokens / Solana pools
      if (req.method === 'GET' && pathname === '/api/pools/search') {
        const q = url.searchParams.get('q') || '';
        const found = await searchSolanaPools(q);
        const mints = await inspectSolanaMintsBatch(found.pools.map((p) => p.baseMint));
        const enriched = found.pools.map((p) => {
          const mintAudit = mints.mints[p.baseMint] || null;
          const risk = scorePoolTailRisk({
            reserveUsd: p.reserveUsd,
            volume24hUsd: p.volume24hUsd,
            fdvUsd: p.fdvUsd,
            poolAgeHours: p.poolAgeHours,
            buys24h: p.buys24h,
            sells24h: p.sells24h,
            mintAuthorityActive: Boolean(mintAudit?.mintAuthorityActive),
            freezeAuthorityActive: Boolean(mintAudit?.freezeAuthorityActive),
          });
          return { ...p, onchainMintAudit: mintAudit, risk };
        });
        sendJson(res, 200, {
          dataSource: found.dataSource,
          solanaMainnetSlot: mints.slot,
          pools: enriched,
        });
        return;
      }

      // 6. Concentrated LP Planner + Survivorship-Aware Real OHLCV Backtester
      if (req.method === 'POST' && pathname === '/api/backtest') {
        const body = await readJsonBody(req);
        const poolAddress = String(body.poolAddress || 'Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE');
        const timeframe = body.timeframe === 'day' ? 'day' : 'hour';
        const limit = Number(body.limit || 72);
        const capitalUsd = Math.max(10, Number(body.capitalUsd || 5000));
        const feeRate = Number(body.feeRate) > 0 ? Number(body.feeRate) : inferPoolFeeRate(body.poolName || '', body.dexId || '');
        const effectivePoolTvlUsd = Math.max(1000, Number(body.effectivePoolTvlUsd || 1_500_000));

        const ohlcv = await getPoolOhlcv(poolAddress, timeframe, limit);
        if (!ohlcv.candles.length) {
          sendJson(res, 404, { error: 'No OHLCV history available for selected pool' });
          return;
        }

        const chronological = [...ohlcv.candles].sort((a, b) => Number(a[0]) - Number(b[0]));
        const entrySpot = Number(chronological[0][1]);
        const latestSpot = Number(chronological.at(-1)[4]);

        const lowerPrice =
          Number(body.lowerPrice) > 0 ? Number(body.lowerPrice) : Number((entrySpot * 0.88).toFixed(6));
        const upperPrice =
          Number(body.upperPrice) > lowerPrice ? Number(body.upperPrice) : Number((entrySpot * 1.12).toFixed(6));

        const primaryRun = runOhlcvBacktest({
          candles: ohlcv.candles,
          lowerPrice,
          upperPrice,
          capitalUsd,
          feeRate,
          effectivePoolTvlUsd,
          candleSeconds: ohlcv.candleSeconds,
        });

        // Multi-band regime comparison across tight (±5%), balanced (±12%), wide (±25%), and ultra-wide (±80%)
        const bandPresets = [
          { label: 'Tight (±5%)', pct: 0.05 },
          { label: 'Balanced (±12%)', pct: 0.12 },
          { label: 'Wide (±25%)', pct: 0.25 },
          { label: 'Defensive (±60%)', pct: 0.6 },
        ];
        const bandComparison = bandPresets.map((b) => {
          const run = runOhlcvBacktest({
            candles: ohlcv.candles,
            lowerPrice: Number((entrySpot * (1 - b.pct)).toFixed(6)),
            upperPrice: Number((entrySpot * (1 + b.pct)).toFixed(6)),
            capitalUsd,
            feeRate,
            effectivePoolTvlUsd,
            candleSeconds: ohlcv.candleSeconds,
          });
          return {
            band: b.label,
            ...run.summary,
          };
        });

        // Live entry deposit split at current latestSpot for forward planning
        const livePositionPlan = computeConcentratedPosition({
          spotPrice: latestSpot,
          lowerPrice: Number((latestSpot * (lowerPrice / entrySpot)).toFixed(6)),
          upperPrice: Number((latestSpot * (upperPrice / entrySpot)).toFixed(6)),
          capitalUsd,
        });

        sendJson(res, 200, {
          poolAddress,
          timeframe: ohlcv.timeframe,
          dataSource: ohlcv.dataSource,
          attribution: 'Data powered by CoinGecko (https://www.coingecko.com/)',
          latestSpot,
          livePositionPlan: {
            spotPrice: livePositionPlan.spotPrice,
            lowerPrice: livePositionPlan.lowerPrice,
            upperPrice: livePositionPlan.upperPrice,
            capitalEfficiency: Number(livePositionPlan.capitalEfficiency.toFixed(2)),
            baseAmount0: Number(livePositionPlan.baseAmount0.toFixed(6)),
            quoteAmount0: Number(livePositionPlan.quoteAmount0.toFixed(2)),
            baseWeightPct: Number(livePositionPlan.baseWeightPct.toFixed(2)),
            quoteWeightPct: Number(livePositionPlan.quoteWeightPct.toFixed(2)),
          },
          backtest: primaryRun,
          bandComparison,
        });
        return;
      }

      // 7. Live Solana Wallet Inspector
      if (req.method === 'GET' && pathname.startsWith('/api/solana/wallet/')) {
        const addr = decodeURIComponent(pathname.slice('/api/solana/wallet/'.length)).trim();
        const info = await inspectSolanaWallet(addr);
        sendJson(res, 200, info);
        return;
      }

      // 8. Build Unsigned Solana LP Intent Transaction
      if (req.method === 'POST' && pathname === '/api/solana/build-tx') {
        const body = await readJsonBody(req);
        const built = await buildUnsignedLpPlanTransaction({
          payerPubkey: body.payerPubkey,
          poolAddress: body.poolAddress,
          dexId: body.dexId || 'solana-dex',
          lowerPrice: body.lowerPrice,
          upperPrice: body.upperPrice,
          capitalUsd: body.capitalUsd || 1000,
        });
        sendJson(res, 200, built);
        return;
      }

      // 9. Static frontend files
      const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const safePath = path.resolve(PUBLIC_DIR, relPath);
      if (!safePath.startsWith(PUBLIC_DIR) || !fs.existsSync(safePath) || !fs.statSync(safePath).isFile()) {
        sendJson(res, 404, { error: 'Not found' });
        return;
      }
      const ext = path.extname(safePath).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
      res.end(fs.readFileSync(safePath));
    } catch (err) {
      sendJson(res, 500, { error: String(err.message || err) });
    }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 8798);
  const server = createTailYieldServer();
  server.listen(port, '127.0.0.1', () => {
    console.log(`TailYieldLP server listening at http://127.0.0.1:${port}`);
  });
}
