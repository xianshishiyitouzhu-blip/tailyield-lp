# TailYieldLP — Solana Long-Tail Concentrated LP Planner, Survivorship-Aware OHLCV Backtester & On-Chain SPL Risk Desk

> **Built from scratch (Dec 2026)** for the **Superteam × CoinGecko "Long Tail" Solana Hackathon** — **Trading & Financial Markets Track** (`$6,250 USDC` cash + `$21,060` CoinGecko API plans).  
> Market prices, DEX pool reserves, and historical OHLCV data are **[powered by CoinGecko API](https://www.coingecko.com/)**.

![TailYieldLP Workbench Overview](docs/screenshots/01_cross_dex_and_backtester_overview.png)

![Tokenized Equities (NVDAx / SPYx) Token-2022 LP Backtest](docs/screenshots/02_tokenized_xstocks_token2022_backtest.png)

![Single-Sided CLMM Phantom-TVL Trap Detection](docs/screenshots/03_phantom_tvl_trap_detection.png)

---

## 1. The Problem We Solve on Solana's Long Tail

Concentrated liquidity (`Raydium CLMM`, `Orca Whirlpools`, `Meteora DLMM`) now powers everything on Solana from `SOL/USDC` to **tokenized equities (`NVDAx`, `SPYx`, `TSLAx`)** and newly launched long-tail tokens. Yet LPs and treasuries routinely lose money to two blind spots:
1. **Unmodeled Concentrated Impermanent Loss & Slippage**: Dashboards advertise headline `24h Fee / TVL` APRs without simulating actual intra-bar range exits, concentrated IL (`IL <= 0`), or entry/exit swap slippage across tight (`±5%`) vs wide (`±25%`) bands.
2. **Single-Sided CLMM "Phantom TVL" & Mint/Freeze Traps**: Long-tail pools frequently deposit unbacked base tokens into out-of-range CLMM ticks so aggregators display `$1B+` TVL on `<$5M` real volume, or retain active Solana `MintAuthority` / `FreezeAuthority` keys.

**TailYieldLP** unifies CoinGecko's multi-asset & onchain Solana pool coverage with live Solana Mainnet-Beta binary account inspection so traders, LPs, and treasuries see **exact numbers and visible tail risk** before committing capital.

---

## 2. Quickstart (Zero External NPM Dependencies — Runs Out of the Box)

Requires **Node.js 20+**. Zero `npm install` bloat is needed (uses native `node:http`, `node:crypto`, and `fetch`).

```bash
# 1. Clone and enter repository
cd tailyield-lp

# 2. Optional: copy .env.example to .env and paste your complimentary Hackathon Analyst Key (500 RPM)
cp .env.example .env

# 3. Run the 5-suite math, live Solana Mainnet RPC, Solana Actions & zero-leak test suite
npm test

# 4. Launch the interactive TailYieldLP web workbench on http://127.0.0.1:8798
npm start
```

---

## 3. How CoinGecko API Is Used

TailYieldLP integrates CoinGecko across both **traditional/tokenized assets** and **long-tail Solana DEX pools** (`src/coingecko_client.mjs`):

1. **Multi-Pool Onchain Solana Liquidity & Volume Telemetry (`/networks/solana/pools/multi/{addresses}` & `/search/pools`)**:
   - Batches cross-DEX pool reads (`Orca Whirlpool`, `Raydium CLMM`, `Meteora DLMM`) in a single request covering `SOL/USDC`, **tokenized equities (`NVDAx/USDC`, `NVDAx/SOL`, `SPYx/USDC`)**, and long-tail single-sided CLMM anomalies (`MONERO/SOL`), plus live search across CoinGecko's 51M+ indexed tokens.
2. **Cross-Asset Crypto, Commodity & Tokenized-Stock Pulse (`/api/v3/simple/price`)**:
   - Tracks live USD spot, 24h volume, and 24h change across `solana`, `nvidia-xstock` (`NVDAx`), `sp500-xstock` (`SPYx`), `tesla-xstock` (`TSLAx`), `pax-gold` (`PAXG`), `jupiter-exchange-solana`, `raydium`, and `bonk`.
3. **Historical Pool & Asset OHLCV Backtesting (`/networks/solana/pools/{pool}/ohlcv/{timeframe}` + `/api/v3/coins/{id}/ohlc`)**:
   - Feeds real historical candles into `runOhlcvBacktest()` (`src/lp_math_and_backtester.mjs`) to compute bar-by-bar intra-candle range overlap, fee accrual, concentrated Impermanent Loss, round-trip slippage, Max Drawdown, annualized volatility, and 95% 1-bar Value-at-Risk (`VaR_95`) across 4 side-by-side range regimes (`±5%`, `±12%`, `±25%`, `±60%`).
4. **Seamless Analyst / Demo / Public Key Upgrade**:
   - Automatically routes to `https://pro-api.coingecko.com/api/v3` (`x-cg-pro-api-key`) when `COINGECKO_API_KEY` (`COINGECKO_API_TIER=analyst`) is configured in `.env`, with `60s` TTL caching and verified snapshot resilience so shared-IP rate limits never interrupt evaluation.
   - Displays clickable **"Data powered by CoinGecko"** attribution across the header, planner card, API responses, and footer.

---

## 4. How Solana Is Used

TailYieldLP connects directly to **Solana Mainnet-Beta JSON-RPC** (`src/solana_mainnet.mjs`):

1. **Live Binary SPL Token & Token-2022 Mint Forensics (`getMultipleAccounts`)**:
   - Decodes raw 82+ byte on-chain Mint accounts for every pool's base asset, distinguishing classic **SPL Token** (`Tokenkeg...`, e.g., `SOL`/`USDC`) from **Token-2022 with Extensions** (`TokenzQd...`, used by Solana tokenized stocks `NVDAx` `Xsc9qv...` and `SPYx` `XsoCS1...`!) and flagging live `mintAuthority` dilution or `freezeAuthority` lockup risk.
2. **Live Solana Wallet Inspector & Browser Wallet Connect (`getBalance`, `getTokenAccountsByOwner`)**:
   - Connects **Phantom** or **Solflare** (or inspects any pasted Solana Mainnet address) across both SPL and Token-2022 token accounts.
3. **Unsigned Solana Transaction Builder & Solana Actions / Blinks (`actions.json` + `/api/actions/lp-plan`)**:
   - Fetches a live Mainnet `recentBlockhash` (`getLatestBlockhash`) and serializes a canonical unsigned Solana Legacy Transaction (`ComputeBudget` + structured `Memo` range commitment) ready for wallet signing or Blink sharing (`X-Action-Version: 2.2`).
