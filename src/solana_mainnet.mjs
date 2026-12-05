import dns from 'node:dns';

dns.setDefaultResultOrder('ipv4first');

export const SPL_TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
export const MEMO_PROGRAM_ID = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';
export const COMPUTE_BUDGET_PROGRAM_ID = 'ComputeBudget111111111111111111111111111111';

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_MAP = new Map([...BASE58_ALPHABET].map((ch, i) => [ch, i]));

export function encodeBase58(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (buf.length === 0) return '';
  const digits = [0];
  for (let i = 0; i < buf.length; i++) {
    let carry = buf[i];
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  let out = '';
  for (let i = 0; i < buf.length && buf[i] === 0; i++) out += '1';
  for (let i = digits.length - 1; i >= 0; i--) out += BASE58_ALPHABET[digits[i]];
  return out;
}

export function decodeBase58(str) {
  const s = String(str || '').trim();
  if (!s) throw new Error('Empty base58 string');
  const bytes = [0];
  for (const ch of s) {
    const val = BASE58_MAP.get(ch);
    if (val === undefined) throw new Error(`Invalid base58 character '${ch}'`);
    let carry = val;
    for (let j = 0; j < bytes.length; j++) {
      carry += bytes[j] * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  const leadingZeros = [...s].findIndex((c) => c !== '1');
  const zeros = leadingZeros === -1 ? s.length : leadingZeros;
  const result = Buffer.alloc(zeros + (s.length === zeros ? 0 : bytes.length));
  for (let i = 0; i < bytes.length && s.length !== zeros; i++) {
    result[result.length - 1 - i] = bytes[i];
  }
  return result;
}

function getRpcCandidates() {
  const envUrl = (process.env.SOLANA_RPC_URL || '').trim();
  return [
    ...(envUrl ? [envUrl] : []),
    'https://api.mainnet-beta.solana.com',
    'https://solana-rpc.publicnode.com',
    'https://solana.drpc.org',
  ];
}

export async function solanaRpcCall(method, params = []) {
  const endpoints = getRpcCandidates();
  let lastErr = null;
  for (const rpcUrl of endpoints) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await fetch(rpcUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'User-Agent': 'TailYieldLP/1.0' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
          signal: AbortSignal.timeout(12000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = await res.json();
        if (json.error) throw new Error(json.error.message || JSON.stringify(json.error));
        return { result: json.result, rpcHost: new URL(rpcUrl).host };
      } catch (err) {
        lastErr = err;
        await new Promise((r) => setTimeout(r, 650 * attempt));
      }
    }
  }
  throw new Error(`Solana RPC ${method} failed: ${lastErr?.message || lastErr}`);
}

/**
 * Decode binary Solana SPL / Token-2022 Mint account layout (82-byte base + optional Token-2022 extensions).
 */
export function decodeSplMintAccount(mintAddress, accountValue) {
  if (!accountValue || !accountValue.data) {
    return { mint: mintAddress, exists: false };
  }
  const b64 = Array.isArray(accountValue.data) ? accountValue.data[0] : accountValue.data;
  const buf = Buffer.from(b64, 'base64');
  if (buf.length < 82) {
    throw new Error(`Mint account ${mintAddress} shorter than 82 bytes (${buf.length})`);
  }

  const mintAuthorityOption = buf.readUInt32LE(0);
  const mintAuthority = mintAuthorityOption === 1 ? encodeBase58(buf.subarray(4, 36)) : null;
  const rawSupply = buf.readBigUInt64LE(36);
  const decimals = buf.readUInt8(44);
  const isInitialized = buf.readUInt8(45) === 1;
  const freezeAuthorityOption = buf.readUInt32LE(46);
  const freezeAuthority = freezeAuthorityOption === 1 ? encodeBase58(buf.subarray(50, 82)) : null;

  const ownerProgram = accountValue.owner || SPL_TOKEN_PROGRAM;
  const isToken2022 = ownerProgram === TOKEN_2022_PROGRAM;
  const uiSupply = Number(rawSupply) / 10 ** decimals;

  return {
    mint: mintAddress,
    exists: true,
    ownerProgram,
    tokenStandard: isToken2022 ? 'Token-2022 (Extensions)' : 'SPL Token',
    extensionBytes: Math.max(0, buf.length - 82),
    decimals,
    isInitialized,
    rawSupply: rawSupply.toString(),
    uiSupply,
    mintAuthorityActive: mintAuthorityOption === 1,
    mintAuthority,
    freezeAuthorityActive: freezeAuthorityOption === 1,
    freezeAuthority,
  };
}

/**
 * Batch-inspect multiple Solana token mints in a single `getMultipleAccounts` RPC call.
 */
export async function inspectSolanaMintsBatch(mintAddresses) {
  const unique = [...new Set((mintAddresses || []).filter(Boolean))];
  if (unique.length === 0) return { slot: null, mints: {} };
  const { result, rpcHost } = await solanaRpcCall('getMultipleAccounts', [
    unique,
    { encoding: 'base64', commitment: 'confirmed' },
  ]);
  const slot = result?.context?.slot || null;
  const values = result?.value || [];
  const mints = {};
  unique.forEach((addr, idx) => {
    mints[addr] = decodeSplMintAccount(addr, values[idx]);
  });
  return { slot, rpcHost, mints };
}

/**
 * Fetch live SOL + SPL + Token-2022 holdings for any Solana wallet address.
 */
export async function inspectSolanaWallet(walletAddress) {
  // Validate Base58 32-byte public key
  const pkBytes = decodeBase58(walletAddress);
  if (pkBytes.length !== 32) {
    throw new Error('Invalid Solana public key length (expected 32 bytes).');
  }

  const [balRes, splRes, t22Res] = await Promise.all([
    solanaRpcCall('getBalance', [walletAddress, { commitment: 'confirmed' }]),
    solanaRpcCall('getTokenAccountsByOwner', [
      walletAddress,
      { programId: SPL_TOKEN_PROGRAM },
      { encoding: 'jsonParsed', commitment: 'confirmed' },
    ]),
    solanaRpcCall('getTokenAccountsByOwner', [
      walletAddress,
      { programId: TOKEN_2022_PROGRAM },
      { encoding: 'jsonParsed', commitment: 'confirmed' },
    ]),
  ]);

  const parseList = (items, standard) =>
    (items || [])
      .map((item) => {
        const info = item.account?.data?.parsed?.info;
        const uiAmt = Number(info?.tokenAmount?.uiAmount || 0);
        return {
          mint: info?.mint,
          uiAmount: uiAmt,
          decimals: info?.tokenAmount?.decimals,
          standard,
        };
      })
      .filter((t) => t.uiAmount > 0);

  const tokens = [
    ...parseList(splRes.result?.value, 'SPL'),
    ...parseList(t22Res.result?.value, 'Token-2022'),
  ].sort((a, b) => b.uiAmount - a.uiAmount);

  return {
    wallet: walletAddress,
    slot: balRes.result?.context?.slot || null,
    rpcHost: balRes.rpcHost,
    solBalance: Number(balRes.result?.value || 0) / 1e9,
    nonZeroTokenCount: tokens.length,
    topTokens: tokens.slice(0, 15),
  };
}

function encodeCompactU16(len) {
  const bytes = [];
  let rem = len;
  while (true) {
    let elem = rem & 0x7f;
    rem >>= 7;
    if (rem === 0) {
      bytes.push(elem);
      break;
    }
    elem |= 0x80;
    bytes.push(elem);
  }
  return Buffer.from(bytes);
}

/**
 * Serialize a canonical unsigned Solana Legacy Transaction (`ComputeBudget` + `Memo`) recording
 * an audited TailYieldLP range plan, anchored to a fresh live Mainnet `recentBlockhash`.
 */
export async function buildUnsignedLpPlanTransaction({
  payerPubkey,
  poolAddress,
  dexId,
  lowerPrice,
  upperPrice,
  capitalUsd,
}) {
  const payerBytes = decodeBase58(payerPubkey);
  if (payerBytes.length !== 32) throw new Error('Invalid payer Solana address');
  const computeProgBytes = decodeBase58(COMPUTE_BUDGET_PROGRAM_ID);
  const memoProgBytes = decodeBase58(MEMO_PROGRAM_ID);

  const { result: bhRes, rpcHost } = await solanaRpcCall('getLatestBlockhash', [{ commitment: 'confirmed' }]);
  const blockhash = bhRes.value.blockhash;
  const lastValidBlockHeight = bhRes.value.lastValidBlockHeight;
  const blockhashBytes = decodeBase58(blockhash);

  // Instruction 1: ComputeBudget SetComputeUnitPrice (tag 3 + u64 microLamports = 10_000)
  const ix1Data = Buffer.alloc(9);
  ix1Data.writeUInt8(3, 0);
  ix1Data.writeBigUInt64LE(10_000n, 1);

  // Instruction 2: Memo with structured LP position intent
  const memoText = JSON.stringify({
    app: 'TailYieldLP',
    pool: poolAddress,
    dex: dexId,
    range: [Number(lowerPrice), Number(upperPrice)],
    capitalUsd: Number(capitalUsd),
  });
  const ix2Data = Buffer.from(memoText, 'utf8');

  // Account keys: [0] payer (signer, writable), [1] ComputeBudget (readonly), [2] Memo (readonly)
  const header = Buffer.from([1, 0, 2]); // 1 required signature, 0 readonly signed, 2 readonly unsigned
  const accountKeys = Buffer.concat([encodeCompactU16(3), payerBytes, computeProgBytes, memoProgBytes]);

  // Compiled ix1: progIdx=1, accounts=[], data=ix1Data
  const compiledIx1 = Buffer.concat([
    Buffer.from([1]),
    encodeCompactU16(0),
    encodeCompactU16(ix1Data.length),
    ix1Data,
  ]);
  // Compiled ix2: progIdx=2, accounts=[0] (signer), data=ix2Data
  const compiledIx2 = Buffer.concat([
    Buffer.from([2]),
    encodeCompactU16(1),
    Buffer.from([0]),
    encodeCompactU16(ix2Data.length),
    ix2Data,
  ]);

  const message = Buffer.concat([
    header,
    accountKeys,
    blockhashBytes,
    encodeCompactU16(2),
    compiledIx1,
    compiledIx2,
  ]);

  // Unsigned wire transaction: 1 empty 64-byte signature slot + message
  const wireTx = Buffer.concat([encodeCompactU16(1), Buffer.alloc(64, 0), message]);

  return {
    transactionBase64: wireTx.toString('base64'),
    messageByteLength: message.length,
    wireByteLength: wireTx.length,
    recentBlockhash: blockhash,
    lastValidBlockHeight,
    rpcHost,
    memoPayload: JSON.parse(memoText),
  };
}
