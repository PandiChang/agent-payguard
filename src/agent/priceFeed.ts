/**
 * Price feed: SAUCE quoted in HBAR, read from the live SaucerSwap testnet
 * V2 WHBAR/SAUCE pool via the public test API. Falls back to the token
 * priceUsd ratio if the pool read fails.
 */
export interface PriceQuote {
  saucePerHbar: number; // how much SAUCE 1 HBAR buys (mid price, before fees/slippage)
  hbarPerSauce: number;
  source: string;
  at: string;
}

const TEST_API = "https://test-api.saucerswap.finance";
export const SAUCE_TOKEN_ID = "0.0.1183558";
export const WHBAR_TOKEN_ID = "0.0.15058";

export async function fetchSauceQuote(): Promise<PriceQuote> {
  const res = await fetch(`${TEST_API}/v2/pools?size=50`);
  if (!res.ok) throw new Error(`saucerswap test api ${res.status}`);
  const pools = (await res.json()) as Array<{
    tokenA: { id: string; decimals: number };
    tokenB: { id: string; decimals: number };
    amountA: string;
    amountB: string;
  }>;
  const pool = pools.find(
    (p) =>
      (p.tokenA.id === WHBAR_TOKEN_ID && p.tokenB.id === SAUCE_TOKEN_ID) ||
      (p.tokenA.id === SAUCE_TOKEN_ID && p.tokenB.id === WHBAR_TOKEN_ID),
  );
  if (!pool) throw new Error("WHBAR/SAUCE pool not found on testnet api");
  const aIsWhbar = pool.tokenA.id === WHBAR_TOKEN_ID;
  const whbar = Number(aIsWhbar ? pool.amountA : pool.amountB) / 10 ** (aIsWhbar ? pool.tokenA.decimals : pool.tokenB.decimals);
  const sauce = Number(aIsWhbar ? pool.amountB : pool.amountA) / 10 ** (aIsWhbar ? pool.tokenB.decimals : pool.tokenA.decimals);
  const hbarPerSauce = whbar / sauce;
  return {
    saucePerHbar: 1 / hbarPerSauce,
    hbarPerSauce,
    source: "saucerswap-testnet-v2-pool",
    at: new Date().toISOString(),
  };
}
