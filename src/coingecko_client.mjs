import dns from 'node:dns';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inferPoolFeeRate } from './lp_math_and_backtester.mjs';

dns.setDefaultResultOrder('ipv4first');

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SNAPSHOT_PATH = path.resolve(HERE, '../data/verified_live_snapshot.json');

export const CURATED_SOLANA_POOLS = [
  {
    address: 'Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE',
    category: 'Blue-Chip Crypto',
    label: 'SOL / USDC (Orca Whirlpool)',
    cgCoinId: 'solana',
  },
  {
    address: '3ucNos4NbumPLZNWztqGHNFFgkHeRMBQAVemeeomsUxv',
    category: 'Blue-Chip Crypto',
    label: 'SOL / USDC (Raydium CLMM)',
    cgCoinId: 'solana',
  },
  {
    address: '5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6',
    category: 'Blue-Chip Crypto',
    label: 'SOL / USDC (Meteora DLMM)',
    cgCoinId: 'solana',
  },
  {
    address: '49iMatQtoyabsYAQc8GafVq6aeBFVDxSRH44oiatyyw6',
    category: 'Tokenized Stocks (RWA)',
    label: 'NVDAx / USDC (Raydium CLMM)',
    cgCoinId: 'nvidia-xstock',
  },
  {
    address: '38rXq2BuwdNcfnwydw6S2srpNK9N4gVzf39f69suPMsF',
    category: 'Tokenized Stocks (RWA)',
    label: 'NVDAx / SOL (Raydium CLMM)',
    cgCoinId: 'nvidia-xstock',
  },
  {
    address: '6truu3rZuiB9rKQg4VYC3Dt3QwV7DgwGqXrYUcrvnDDE',
    category: 'Tokenized Stocks (RWA)',
    label: 'SPYx / USDC Deep (Raydium CLMM)',
    cgCoinId: 'sp500-xstock',
  },
  {
    address: '4pCZCVEiYyT4efNdXUdL2tJF8VGMgiMXrZWq6FiNXhRw',
    category: 'Tokenized Stocks (RWA)',
    label: 'SPYx / USDC Active (Raydium CLMM)',
    cgCoinId: 'sp500-xstock',
  },
  {
    address: 'EmcrVz9WW3pWc6Zty1QMQ76RCjHnSdNpj54Muv6NMvNp',
    category: 'Long-Tail Trap Case',
    label: 'MONERO / SOL (Single-Sided TVL Anomaly)',
    cgCoinId: 'monero',
  },
];

const POOL_TO_CG_COIN = new Map(CURATED_SOLANA_POOLS.map((p) => [p.address, p.cgCoinId]));

const memoryCache = new Map();
const CACHE_TTL_MS = 60_000;

function loadVerifiedSnapshot() {
  if (!fs.existsSync(SNAPSHOT_PATH)) return null;
  try {
    return JSON.parse(fs.readFileSync(SNAPSHOT_PATH, 'utf8'));
  } catch {
    return null;
  }
}

function getCoinGeckoConfig() {
  const apiKey = (process.env.COINGECKO_API_KEY || '').trim();
  const tier = (process.env.COINGECKO_API_TIER || 'analyst').trim().toLowerCase();
  if (apiKey && (tier === 'analyst' || tier === 'pro' || tier === 'lite')) {
    return {
      mode: 'analyst_pro_key',
      cgBase: 'https://pro-api.coingecko.com/api/v3',
      onchainBase: 'https://pro-api.coingecko.com/api/v3/onchain',
      headers: {
        Accept: 'application/json',
        'x-cg-pro-api-key': apiKey,
        'User-Agent': 'TailYieldLP/1.0',
      },
    };
  }
  if (apiKey) {
    return {
      mode: 'demo_key',
      cgBase: 'https://api.coingecko.com/api/v3',
      onchainBase: 'https://api.coingecko.com/api/v3/onchain',
      headers: {
        Accept: 'application/json',
        'x-cg-demo-api-key': apiKey,
        'User-Agent': 'TailYieldLP/1.0',
      },
    };
  }
  return {
    mode: 'public_cached',
    cgBase: 'https://api.coingecko.com/api/v3',
    onchainBase: 'https://api.geckoterminal.com/api/v2',
    headers: {
      Accept: 'application/json',
      'User-Agent': 'TailYieldLP/1.0',
    },
  };
}

async function fetchCachedJson(cacheKey, url, headers) {
  const hit = memoryCache.get(cacheKey);
  if (hit && Date.now() - hit.ts < CACHE_TTL_MS) {
    return { data: hit.data, fromMemoryCache: true };
  }
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(9000) });
  const text = await res.text();
  if (!res.ok || (!text.trim().startsWith('{') && !text.trim().startsWith('['))) {
    throw new Error(`CoinGecko HTTP ${res.status}: ${text.slice(0, 80)}`);
  }
  const parsed = JSON.parse(text);
  memoryCache.set(cacheKey, { ts: Date.now(), data: parsed });
  return { data: parsed, fromMemoryCache: false };
}

export function normalizePoolItem(item, categoryMap = new Map()) {
  const attr = item?.attributes || {};
  const rel = item?.relationships || {};
  const address = attr.address || String(item?.id || '').replace(/^solana_/, '');
  const dexId = rel.dex?.data?.id || 'solana-dex';
  const baseMint = String(rel.base_token?.data?.id || '').replace(/^solana_/, '');
  const quoteMint = String(rel.quote_token?.data?.id || '').replace(/^solana_/, '');
  const createdMs = attr.pool_created_at ? Date.parse(attr.pool_created_at) : null;
  const poolAgeHours = createdMs ? Math.max(0.1, (Date.now() - createdMs) / 3_600_000) : 720;

  return {
    address,
    name: attr.name || address.slice(0, 8),
    category: categoryMap.get(address) || 'Solana Long-Tail Pool',
    dexId,
    feeRate: inferPoolFeeRate(attr.name, dexId),
    baseTokenPriceUsd: Number(attr.base_token_price_usd || 0),
    quoteTokenPriceUsd: Number(attr.quote_token_price_usd || 1),
    baseTokenPriceNativeQuote: Number(attr.base_token_price_quote_token || 0),
    reserveUsd: Number(attr.reserve_in_usd || 0),
    fdvUsd: Number(attr.fdv_usd || 0),
    marketCapUsd: Number(attr.market_cap_usd || 0),
    volume24hUsd: Number(attr.volume_usd?.h24 || 0),
    volume6hUsd: Number(attr.volume_usd?.h6 || 0),
    priceChange24hPct: Number(attr.price_change_percentage?.h24 || 0),
    buys24h: Number(attr.transactions?.h24?.buys || 0),
    sells24h: Number(attr.transactions?.h24?.sells || 0),
    poolCreatedAt: attr.pool_created_at || null,
    poolAgeHours: Number(poolAgeHours.toFixed(1)),
    baseMint,
    quoteMint,
  };
}

export async function getMarketPulseAndCuratedPools() {
  const cfg = getCoinGeckoConfig();
  const snap = loadVerifiedSnapshot();
  const categoryMap = new Map(CURATED_SOLANA_POOLS.map((p) => [p.address, p.category]));
  const joinedAddrs = CURATED_SOLANA_POOLS.map((p) => p.address).join(',');

  let multiRaw = null;
  let pricesRaw = null;
  let source = 'live_coingecko_api';

  try {
    const [mRes, pRes] = await Promise.all([
      fetchCachedJson(
        `multi:${joinedAddrs}`,
        `${cfg.onchainBase}/networks/solana/pools/multi/${joinedAddrs}`,
        cfg.headers,
      ),
      fetchCachedJson(
        'prices:core',
        `${cfg.cgBase}/simple/price?ids=solana,usd-coin,nvidia-xstock,sp500-xstock,tesla-xstock,pax-gold,jupiter-exchange-solana,raydium,bonk&vs_currencies=usd&include_24hr_change=true&include_24hr_vol=true`,
        cfg.headers,
      ),
    ]);
    multiRaw = mRes.data;
    pricesRaw = pRes.data;
  } catch {
    if (snap?.multiPools && snap?.cgPrices) {
      multiRaw = snap.multiPools;
      pricesRaw = snap.cgPrices;
      source = `verified_snapshot_fallback (${snap.capturedAtUtc})`;
    } else {
      throw new Error('Live CoinGecko API throttled and no verified snapshot found');
    }
  }

  const pools = (multiRaw?.data || []).map((item) => normalizePoolItem(item, categoryMap));
  return {
    apiMode: cfg.mode,
    dataSource: source,
    attribution: {
      text: 'Data powered by CoinGecko',
      url: 'https://www.coingecko.com/',
    },
    marketPulse: pricesRaw || {},
    pools,
  };
}

export async function searchSolanaPools(query) {
  const q = String(query || '').trim();
  if (!q) return { dataSource: 'empty_query', pools: [] };
  const cfg = getCoinGeckoConfig();
  const searchPath = cfg.onchainBase.includes('coingecko.com')
    ? `${cfg.onchainBase}/search/pools?query=${encodeURIComponent(q)}&network=solana`
    : `${cfg.onchainBase}/search/pools?query=${encodeURIComponent(q)}`;

  try {
    const { data } = await fetchCachedJson(`search:${q.toLowerCase()}`, searchPath, cfg.headers);
    const items = (data?.data || []).filter((x) => String(x?.id || '').startsWith('solana_'));
    return {
      dataSource: 'live_coingecko_api',
      pools: items.slice(0, 12).map((item) => normalizePoolItem(item)),
    };
  } catch {
    const snap = loadVerifiedSnapshot();
    const fallback = (snap?.multiPools?.data || [])
      .map((item) => normalizePoolItem(item))
      .filter(
        (p) =>
          p.name.toLowerCase().includes(q.toLowerCase()) ||
          p.address.toLowerCase() === q.toLowerCase(),
      );
    return {
      dataSource: 'verified_snapshot_fallback',
      pools: fallback,
    };
  }
}

export async function getPoolOhlcv(poolAddress, timeframe = 'hour', limit = 72) {
  const tf = timeframe === 'day' ? 'day' : 'hour';
  const lim = Math.min(Math.max(Number(limit) || 72, 12), 168);
  const cfg = getCoinGeckoConfig();
  const snap = loadVerifiedSnapshot();

  // Lookup pool's real 24h USD volume so CoinGecko /ohlc fallback distributes exact pool volume per bar
  const snapPool = (snap?.multiPools?.data || [])
    .map((x) => normalizePoolItem(x))
    .find((p) => p.address === poolAddress);
  const poolVol24h = snapPool?.volume24hUsd || 5_000_000;

  // Tier 1: Live Onchain Pool OHLCV (GeckoTerminal / CoinGecko Onchain)
  try {
    const res = await fetchCachedJson(
      `ohlcv:${poolAddress}:${tf}:${lim}`,
      `${cfg.onchainBase}/networks/solana/pools/${encodeURIComponent(poolAddress)}/ohlcv/${tf}?aggregate=1&limit=${lim}&currency=usd`,
      cfg.headers,
    );
    const list = res.data?.data?.attributes?.ohlcv_list || [];
    if (list.length >= 2) {
      return {
        poolAddress,
        timeframe: tf,
        candleSeconds: tf === 'day' ? 86400 : 3600,
        dataSource: 'live_coingecko_onchain_ohlcv',
        candles: list,
      };
    }
  } catch {
    // Fall through to Tier 2 (Live CoinGecko v3 /coins/{id}/ohlc)
  }

  // Tier 2: Live CoinGecko v3 /coins/{id}/ohlc (7-day 4h candles, separate rate-limit bucket)
  const cgCoinId = POOL_TO_CG_COIN.get(poolAddress) || 'solana';
  try {
    const res = await fetchCachedJson(
      `cgohlc:${cgCoinId}:7d`,
      `${cfg.cgBase}/coins/${encodeURIComponent(cgCoinId)}/ohlc?vs_currency=usd&days=7`,
      cfg.headers,
    );
    if (Array.isArray(res.data) && res.data.length >= 2) {
      const perBarVol = poolVol24h / 6; // 6 four-hour bars per 24h
      const candles = res.data.map((row) => [
        Math.floor(Number(row[0]) / 1000),
        Number(row[1]),
        Number(row[2]),
        Number(row[3]),
        Number(row[4]),
        perBarVol,
      ]);
      return {
        poolAddress,
        timeframe: '4h',
        candleSeconds: 14_400,
        dataSource: `live_coingecko_v3_ohlc (${cgCoinId})`,
        candles,
      };
    }
  } catch {
    // Fall through to Tier 3 (Verified on-disk CoinGecko snapshot)
  }

  // Tier 3: Verified Snapshot Fallback
  const snapCandles = snap?.ohlcvByPool?.[poolAddress] || snap?.ohlcvByCoin?.[cgCoinId];
  if (Array.isArray(snapCandles) && snapCandles.length >= 2) {
    return {
      poolAddress,
      timeframe: '4h',
      candleSeconds: 14_400,
      dataSource: `verified_snapshot_fallback (${snap.capturedAtUtc})`,
      candles: snapCandles,
    };
  }
  throw new Error(`Unable to fetch OHLCV for pool ${poolAddress}`);
}
