/**
 * TailYieldLP Quantitative Concentrated Liquidity, Survivorship-Aware OHLCV Backtester,
 * and Long-Tail Phantom-TVL / SPL Risk Engine.
 *
 * Zero external dependencies; exact Uniswap v3 / Raydium CLMM / Orca Whirlpool math.
 */

export const DEX_DEFAULT_FEE_RATES = {
  'raydium-clmm': 0.0025,
  raydium: 0.0025,
  orca: 0.0004,
  meteora: 0.002,
  'meteora-dlmm': 0.002,
  pumpswap: 0.0025,
};

/**
 * Parse pool fee rate from pool name (e.g. "SOL / USDC 0.04%") or DEX default.
 */
export function inferPoolFeeRate(poolName = '', dexId = '') {
  const m = String(poolName).match(/(\d+(?:\.\d+)?)\s*%/);
  if (m) {
    const pct = Number(m[1]) / 100;
    if (pct > 0 && pct <= 0.1) return pct;
  }
  const key = String(dexId).toLowerCase();
  for (const [k, v] of Object.entries(DEX_DEFAULT_FEE_RATES)) {
    if (key.includes(k)) return v;
  }
  return 0.0025;
}

/**
 * Compute exact concentrated liquidity position parameters for [pa, pb] at initial spot p0.
 * Prices p0, pa, pb are expressed in USD per 1 base token (or quote units with quotePriceUsd).
 */
export function computeConcentratedPosition({
  spotPrice,
  lowerPrice,
  upperPrice,
  capitalUsd,
  quotePriceUsd = 1.0,
}) {
  const p0 = Number(spotPrice);
  const pa = Number(lowerPrice);
  const pb = Number(upperPrice);
  const capUsd = Number(capitalUsd);
  const qUsd = Number(quotePriceUsd) > 0 ? Number(quotePriceUsd) : 1.0;

  if (!(p0 > 0) || !(pa > 0) || !(pb > pa) || !(capUsd > 0)) {
    throw new Error(`Invalid LP parameters: p0=${p0}, pa=${pa}, pb=${pb}, capitalUsd=${capUsd}`);
  }

  // Convert prices into quote-token units so virtual liquidity L is exact in (base, quote)
  const r0 = p0 / qUsd;
  const ra = pa / qUsd;
  const rb = pb / qUsd;
  const capitalInQuote = capUsd / qUsd;

  const s0 = Math.sqrt(r0);
  const sa = Math.sqrt(ra);
  const sb = Math.sqrt(rb);

  let unitBase = 0;
  let unitQuote = 0;
  if (r0 <= ra) {
    unitBase = 1 / sa - 1 / sb;
    unitQuote = 0;
  } else if (r0 < rb) {
    unitBase = 1 / s0 - 1 / sb;
    unitQuote = s0 - sa;
  } else {
    unitBase = 0;
    unitQuote = sb - sa;
  }

  const unitValueInQuote = unitBase * r0 + unitQuote;
  if (!(unitValueInQuote > 0)) {
    throw new Error('Degenerate price range produced zero unit value.');
  }

  const liquidityL = capitalInQuote / unitValueInQuote;
  const baseAmount0 = liquidityL * unitBase;
  const quoteAmount0 = liquidityL * unitQuote;

  const baseUsd0 = baseAmount0 * p0;
  const quoteUsd0 = quoteAmount0 * qUsd;
  const baseWeightPct = (baseUsd0 / capUsd) * 100;
  const quoteWeightPct = (quoteUsd0 / capUsd) * 100;

  // Full-range CPMM equivalent liquidity for same capital V0 at r0: L_full = V0 / (2 * sqrt(r0))
  const fullRangeL = capitalInQuote / (2 * s0);
  const capitalEfficiency = r0 > ra && r0 < rb ? liquidityL / fullRangeL : 1.0;

  return {
    spotPrice: p0,
    lowerPrice: pa,
    upperPrice: pb,
    capitalUsd: capUsd,
    quotePriceUsd: qUsd,
    liquidityL,
    fullRangeL,
    capitalEfficiency,
    baseAmount0,
    quoteAmount0,
    baseWeightPct,
    quoteWeightPct,
    inRangeAtEntry: p0 > pa && p0 < pb,
  };
}

/**
 * Evaluate exact concentrated LP token balances, USD value, HODL value, and Impermanent Loss at price `p`.
 */
export function evaluatePositionAtPrice(position, currentPrice, quotePriceUsd = position.quotePriceUsd) {
  const p = Number(currentPrice);
  const qUsd = Number(quotePriceUsd) > 0 ? Number(quotePriceUsd) : 1.0;
  if (!(p > 0)) throw new Error(`Invalid evaluation price: ${currentPrice}`);

  const r = p / qUsd;
  const ra = position.lowerPrice / position.quotePriceUsd;
  const rb = position.upperPrice / position.quotePriceUsd;

  const sa = Math.sqrt(ra);
  const sb = Math.sqrt(rb);
  const sClamped = Math.min(Math.max(Math.sqrt(r), sa), sb);

  const baseAmount = position.liquidityL * (1 / sClamped - 1 / sb);
  const quoteAmount = position.liquidityL * (sClamped - sa);

  const lpValueUsd = baseAmount * p + quoteAmount * qUsd;
  const hodlValueUsd = position.baseAmount0 * p + position.quoteAmount0 * qUsd;
  const ilUsd = lpValueUsd - hodlValueUsd; // Always <= 0 (up to floating-point epsilon)
  const ilPct = hodlValueUsd > 0 ? (ilUsd / hodlValueUsd) * 100 : 0;

  return {
    price: p,
    inRange: p >= position.lowerPrice && p <= position.upperPrice,
    baseAmount,
    quoteAmount,
    lpValueUsd,
    hodlValueUsd,
    ilUsd: ilUsd > 0 && ilUsd < 1e-9 ? 0 : ilUsd,
    ilPct: ilPct > 0 && ilPct < 1e-9 ? 0 : ilPct,
  };
}

/**
 * Score long-tail pool quality & detect single-sided CLMM "Phantom TVL" traps + on-chain authority risk.
 */
export function scorePoolTailRisk({
  reserveUsd = 0,
  volume24hUsd = 0,
  fdvUsd = 0,
  poolAgeHours = 720,
  buys24h = 100,
  sells24h = 100,
  verifiedVaultQuoteUsd = null,
  mintAuthorityActive = false,
  freezeAuthorityActive = false,
}) {
  const flags = [];
  let riskScore = 0; // 0 = safest institutional pool, 100 = severe tail-risk trap

  const tvl = Math.max(0, Number(reserveUsd) || 0);
  const vol = Math.max(0, Number(volume24hUsd) || 0);
  const fdv = Math.max(0, Number(fdvUsd) || 0);
  const ageH = Math.max(0, Number(poolAgeHours) || 0);

  // 1. Phantom Single-Sided CLMM TVL Detection:
  // If on-chain verified quote vault depth is <5% of reported total reserveUsd, OR reported TVL > $100M
  // while 24h volume is <0.5% of TVL on a non-stable pair, flag single-sided base reserve inflation.
  let effectiveTvlUsd = tvl;
  if (verifiedVaultQuoteUsd !== null && tvl > 10_000) {
    const quoteRatio = Number(verifiedVaultQuoteUsd) / tvl;
    if (quoteRatio < 0.05) {
      riskScore += 65;
      effectiveTvlUsd = Math.max(Number(verifiedVaultQuoteUsd) * 2, 100);
      flags.push(
        `PHANTOM_CLMM_TVL: Quote vault holds only ${(quoteRatio * 100).toFixed(2)}% ($${Number(verifiedVaultQuoteUsd).toFixed(0)}) of reported $${tvl.toFixed(0)} reserve`,
      );
    }
  } else if (tvl > 150_000_000 && vol / Math.max(tvl, 1) < 0.005) {
    riskScore += 60;
    effectiveTvlUsd = Math.min(tvl, vol * 4);
    flags.push(
      `SUSPECT_SINGLE_SIDED_RESERVE: Reported TVL ($${(tvl / 1e6).toFixed(1)}M) is >200x daily volume ($${(vol / 1e6).toFixed(2)}M)`,
    );
  }

  // 2. Thin depth risk
  if (effectiveTvlUsd < 25_000) {
    riskScore += 30;
    flags.push(`THIN_LIQUIDITY: Effective depth $${effectiveTvlUsd.toFixed(0)} < $25k`);
  } else if (effectiveTvlUsd < 150_000) {
    riskScore += 12;
  }

  // 3. Pool maturity / survivorship window
  if (ageH < 24) {
    riskScore += 25;
    flags.push(`NEW_LAUNCH_SURVIVORSHIP_RISK: Pool age ${ageH.toFixed(1)}h (<24h)`);
  } else if (ageH < 168) {
    riskScore += 10;
    flags.push(`EARLY_POOL: Pool age ${(ageH / 24).toFixed(1)} days (<7d)`);
  }

  // 4. On-chain Solana SPL Mint & Freeze authority checks
  if (mintAuthorityActive) {
    riskScore += 25;
    flags.push('ONCHAIN_MINT_AUTHORITY_ACTIVE: Base token supply can still be diluted');
  }
  if (freezeAuthorityActive) {
    riskScore += 20;
    flags.push('ONCHAIN_FREEZE_AUTHORITY_ACTIVE: Token accounts can be frozen by issuer');
  }

  // 5. Orderflow skew & FDV overhang
  const totalTx = Math.max(1, Number(buys24h || 0) + Number(sells24h || 0));
  const sellRatio = Number(sells24h || 0) / totalTx;
  if (totalTx >= 20 && sellRatio > 0.72) {
    riskScore += 15;
    flags.push(`HEAVY_SELL_PRESSURE: ${(sellRatio * 100).toFixed(1)}% of 24h trades are sells`);
  }
  if (fdv > 0 && effectiveTvlUsd > 0 && fdv / effectiveTvlUsd > 250) {
    riskScore += 10;
    flags.push(`HIGH_FDV_TO_LIQUIDITY: FDV is ${(fdv / effectiveTvlUsd).toFixed(0)}x effective pool depth`);
  }

  const clampedScore = Math.min(100, riskScore);
  const tier = clampedScore >= 55 ? 'HIGH_RISK' : clampedScore >= 25 ? 'MODERATE' : 'INSTITUTIONAL_GRADE';

  return {
    riskScore: clampedScore,
    riskTier: tier,
    effectiveTvlUsd,
    flags,
  };
}

/**
 * Run bar-by-bar concentrated LP backtest over real OHLCV candles `[tsSec, open, high, low, close, volUsd]`.
 */
export function runOhlcvBacktest({
  candles,
  lowerPrice,
  upperPrice,
  capitalUsd = 5000,
  feeRate = 0.0025,
  effectivePoolTvlUsd = 1_000_000,
  candleSeconds = 3600,
}) {
  if (!Array.isArray(candles) || candles.length < 2) {
    throw new Error('At least 2 OHLCV candles are required for backtesting.');
  }

  // Sort oldest -> newest without mutating caller array
  const sorted = [...candles]
    .map((c) => ({
      ts: Number(c[0]),
      open: Number(c[1]),
      high: Number(c[2]),
      low: Number(c[3]),
      close: Number(c[4]),
      volumeUsd: Math.max(0, Number(c[5]) || 0),
    }))
    .filter((c) => c.open > 0 && c.high > 0 && c.low > 0 && c.close > 0)
    .sort((a, b) => a.ts - b.ts);

  const entryPrice = sorted[0].open;
  const position = computeConcentratedPosition({
    spotPrice: entryPrice,
    lowerPrice,
    upperPrice,
    capitalUsd,
  });

  const safePoolTvl = Math.max(Number(effectivePoolTvlUsd) || 0, capitalUsd);
  // Account for rival LPs in concentrated CLMM/Whirlpool/DLMM pools already concentrating ~6x near active ticks
  const rivalConcentrationFactor = 6.0;
  const relativeConcentrationBoost = Math.max(0.25, Math.min(position.capitalEfficiency, 18) / rivalConcentrationFactor);
  const effectiveVirtualCap = capitalUsd * relativeConcentrationBoost;
  const activePoolShare = Math.min(0.25, effectiveVirtualCap / (safePoolTvl * 0.65 + effectiveVirtualCap));

  // Entry + exit swap slippage estimate (~half of capital swapped on average across pool depth)
  const swapLegUsd = capitalUsd * 0.5;
  const roundTripSlippageUsd =
    2 * swapLegUsd * (feeRate + swapLegUsd / (2 * safePoolTvl + swapLegUsd));

  let cumulativeFeesUsd = 0;
  let activeBarsWeighted = 0;
  let peakEquityUsd = capitalUsd;
  let maxDrawdownPct = 0;
  const barReturns = [];
  let prevTotalEquity = capitalUsd;

  const series = sorted.map((bar) => {
    const span = bar.high - bar.low;
    let inRangeFraction = 0;
    if (span <= 0) {
      inRangeFraction = bar.close >= position.lowerPrice && bar.close <= position.upperPrice ? 1 : 0;
    } else {
      const overlap = Math.min(bar.high, position.upperPrice) - Math.max(bar.low, position.lowerPrice);
      inRangeFraction = Math.max(0, Math.min(1, overlap / span));
    }

    activeBarsWeighted += inRangeFraction;
    const barFeeUsd = bar.volumeUsd * feeRate * activePoolShare * inRangeFraction;
    cumulativeFeesUsd += barFeeUsd;

    const mark = evaluatePositionAtPrice(position, bar.close);
    const totalEquityUsd = mark.lpValueUsd + cumulativeFeesUsd;
    if (totalEquityUsd > peakEquityUsd) peakEquityUsd = totalEquityUsd;
    const ddPct = peakEquityUsd > 0 ? ((peakEquityUsd - totalEquityUsd) / peakEquityUsd) * 100 : 0;
    if (ddPct > maxDrawdownPct) maxDrawdownPct = ddPct;

    if (prevTotalEquity > 0) {
      barReturns.push((totalEquityUsd - prevTotalEquity) / prevTotalEquity);
    }
    prevTotalEquity = totalEquityUsd;

    return {
      ts: bar.ts,
      close: bar.close,
      volumeUsd: bar.volumeUsd,
      inRangeFraction: Number(inRangeFraction.toFixed(4)),
      lpPrincipalUsd: Number(mark.lpValueUsd.toFixed(4)),
      hodlUsd: Number(mark.hodlValueUsd.toFixed(4)),
      cumulativeFeesUsd: Number(cumulativeFeesUsd.toFixed(4)),
      totalEquityUsd: Number(totalEquityUsd.toFixed(4)),
      ilPct: Number(mark.ilPct.toFixed(4)),
    };
  });

  const lastMark = evaluatePositionAtPrice(position, sorted.at(-1).close);
  const netEquityAfterSlippageUsd = lastMark.lpValueUsd + cumulativeFeesUsd - roundTripSlippageUsd;
  const netPnlUsd = netEquityAfterSlippageUsd - capitalUsd;
  const netReturnPct = (netPnlUsd / capitalUsd) * 100;
  const netVsHodlUsd = netEquityAfterSlippageUsd - lastMark.hodlValueUsd;

  const elapsedDays = Math.max((sorted.length * candleSeconds) / 86400, 1 / 24);
  const feeAprPct = ((cumulativeFeesUsd / capitalUsd) * (365 / elapsedDays)) * 100;
  const timeInRangePct = (activeBarsWeighted / sorted.length) * 100;

  // Realized annualized volatility & empirical 95% 1-bar VaR
  const meanRet = barReturns.length
    ? barReturns.reduce((s, x) => s + x, 0) / barReturns.length
    : 0;
  const variance =
    barReturns.length > 1
      ? barReturns.reduce((s, x) => s + (x - meanRet) ** 2, 0) / (barReturns.length - 1)
      : 0;
  const barsPerYear = (365 * 86400) / candleSeconds;
  const realizedVolAnnPct = Math.sqrt(variance * barsPerYear) * 100;
  const sortedRets = [...barReturns].sort((a, b) => a - b);
  const varIdx = Math.max(0, Math.floor(sortedRets.length * 0.05));
  const var95BarUsd = sortedRets.length ? Math.max(0, -sortedRets[varIdx] * capitalUsd) : 0;

  return {
    summary: {
      barsCount: sorted.length,
      elapsedDays: Number(elapsedDays.toFixed(2)),
      entryPrice: Number(entryPrice.toFixed(6)),
      exitPrice: Number(sorted.at(-1).close.toFixed(6)),
      lowerPrice: position.lowerPrice,
      upperPrice: position.upperPrice,
      capitalUsd,
      capitalEfficiency: Number(position.capitalEfficiency.toFixed(2)),
      baseWeightEntryPct: Number(position.baseWeightPct.toFixed(2)),
      quoteWeightEntryPct: Number(position.quoteWeightPct.toFixed(2)),
      feeRatePct: Number((feeRate * 100).toFixed(3)),
      grossFeesUsd: Number(cumulativeFeesUsd.toFixed(2)),
      roundTripSlippageUsd: Number(roundTripSlippageUsd.toFixed(2)),
      finalLpPrincipalUsd: Number(lastMark.lpValueUsd.toFixed(2)),
      finalHodlUsd: Number(lastMark.hodlValueUsd.toFixed(2)),
      impermanentLossUsd: Number(lastMark.ilUsd.toFixed(2)),
      impermanentLossPct: Number(lastMark.ilPct.toFixed(2)),
      netEquityUsd: Number(netEquityAfterSlippageUsd.toFixed(2)),
      netPnlUsd: Number(netPnlUsd.toFixed(2)),
      netReturnPct: Number(netReturnPct.toFixed(2)),
      netVsHodlUsd: Number(netVsHodlUsd.toFixed(2)),
      feeAprPct: Number(feeAprPct.toFixed(2)),
      timeInRangePct: Number(timeInRangePct.toFixed(2)),
      maxDrawdownPct: Number(maxDrawdownPct.toFixed(2)),
      realizedVolAnnPct: Number(realizedVolAnnPct.toFixed(2)),
      var95BarUsd: Number(var95BarUsd.toFixed(2)),
    },
    series,
  };
}
