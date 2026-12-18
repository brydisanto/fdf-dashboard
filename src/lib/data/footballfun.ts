import "server-only";
import { getAddress } from "viem";
import type {
  HolderBucket,
  MarketOverview,
  MarketStatRow,
  PlayerSummary,
  PoolStats,
  PricePoint,
  Timeframe,
  Trade,
  WalletHolding,
  WalletProfile,
  WalletTier,
  WalletTradeRow,
  WindowKey,
  WindowStats,
} from "../types";
import { ROSTER, ROSTER_BY_ID, ROSTER_BY_TOKEN, FOOTBALLFUN_CONTRACT, type NflPlayer } from "./roster";
import { POOL_FEE_RATE, FEE_RATE_BUY, FEE_RATE_SELL, FEE_RATE_SWAP } from "../constants";
import {
  readManyFunBalances,
  readManyWalletsNflBalances,
  readWalletNflBalances,
  readWalletSoccerBalances,
  readFunBalance,
  readOnchainTokenState,
  SOCCERFUN_CONTRACT,
  type SoccerTokenMeta,
} from "./onchain-client";
import { priceAt, readPriceHistory } from "./price-indexer";
import { readTradeHistory, type IndexedTrade } from "./trade-indexer";
import { readTopWalletsIndex, type TopWalletIndex } from "./top-wallets-indexer";

export { POOL_FEE_RATE, FEE_RATE_BUY, FEE_RATE_SELL, FEE_RATE_SWAP };

// Sport.fun's player share contract acts as the counterparty for every
// player ↔ player swap. Any trade where this address shows up as maker
// or recipient is a swap leg, not a regular buy/sell against USDC.
const SWAP_ROUTER_LC = FOOTBALLFUN_CONTRACT.toLowerCase();

// ---------- Tenero API client ----------

const API_BASE = "https://api.tenero.io/v1/sportsfun";

// Cache responses to stay under the upstream per-IP rate limit while
// keeping headline market cap reasonably fresh. The /tokens list feeds
// every market cap calculation so it's the shortest-lived; heavier
// per-pool endpoints (OHLC, holders, wallet snapshots) live longer.
const REVALIDATE = {
  list:    60,        // /tokens list — drives mcap, prices, supplies.
                      // Was 15s, but the home page streams ~6 Suspense
                      // sections all needing this data on cold cache,
                      // and 15s TTL meant most worker instances paid
                      // a full Tenero roundtrip per render. 60s aligns
                      // with the playersCache + staleTimes.dynamic = 30s
                      // client cache.
  detail:  300,       // 5 min — single-token Tenero detail. The on-chain
                      // override replaces price/supply/TVL on every render,
                      // so Tenero's role here is metadata (name, image)
                      // plus volume/swap counters — none of which need
                      // sub-minute freshness. Bumped from 30s so that
                      // clicking through several player pages doesn't
                      // hit a cold Tenero call every time.
  ohlc:    300,       // 5 min — OHLC bars don't change intraday
  trades:  45,        // bumped from 20s — under ISR (revalidate=60), the
                      // trade fetches were misaligned with the page cycle
                      // and getting hit twice per regen; 45s lets the
                      // page cache absorb most regens.
  wallet:  300,       // 5 min — wallet snapshots for trade-feed badges
  holders: 1800,      // 30 min — full holder pagination is hundreds of calls
} as const;

// Circuit breaker. In Dec 2026 Tenero began accepting connections and
// never answering; with no timeout every page that touched it (home,
// Top Wallets, New Wallets, Seller Watch, wallet pages) hung until the
// function was killed. Each call now gives up after TENERO_TIMEOUT_MS,
// and a timeout or network failure marks Tenero down for
// TENERO_COOLDOWN_MS so the other ~75 per-token calls in the same
// render fail instantly instead of each waiting out the timeout. Every
// caller already falls back (on-chain prices, empty metadata) on throw.
const TENERO_TIMEOUT_MS = 5_000;
const TENERO_COOLDOWN_MS = 10 * 60_000;
let teneroDownUntil = 0;

async function tget<T>(path: string, revalidate: number): Promise<T> {
  if (Date.now() < teneroDownUntil) throw new Error(`Upstream marked down; skipped ${path}`);
  const url = `${API_BASE}${path}`;
  let attempt = 0;
  while (true) {
    let res: Response;
    try {
      res = await fetch(url, { next: { revalidate }, signal: AbortSignal.timeout(TENERO_TIMEOUT_MS) });
    } catch (err) {
      teneroDownUntil = Date.now() + TENERO_COOLDOWN_MS;
      throw new Error(`Upstream unreachable on ${path}: ${(err as Error).message}`);
    }
    if (res.status === 429 && attempt < 3) {
      const wait = 250 * (attempt + 1) ** 2;
      await new Promise((r) => setTimeout(r, wait));
      attempt++;
      continue;
    }
    if (!res.ok) {
      throw new Error(`Upstream ${res.status} on ${path}`);
    }
    const json = (await res.json()) as { statusCode: string; message: string; data: T };
    return json.data;
  }
}

// Resolve promises in chunks so we don't slam the upstream API with
// 70+ parallel requests (which triggers rate limiting during prerender).
async function chunked<T>(items: readonly (() => Promise<T>)[], size: number): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < items.length; i += size) {
    const slice = items.slice(i, i + size);
    const results = await Promise.all(slice.map((fn) => fn()));
    out.push(...results);
  }
  return out;
}

interface TeneroTokenRow {
  address: string;
  symbol: string;
  name: string;
  decimals: number;
  description?: string;
  image_url?: string;
  deployer_address?: string;
  deployed_at?: string;
  holder_count: number;
  circulating_supply: string | number;
  total_supply: string | number;
  total_liquidity_usd: number;
  base_liquidity_usd?: number;
  quote_liquidity_usd?: number;
  pool_count: number;
  biggest_pool_id?: string;
  price_usd: number;
  marketcap_usd: number;
  total_marketcap_usd?: number;
  metrics: {
    volume_30m_usd: number; volume_1h_usd: number; volume_4h_usd: number;
    volume_1d_usd: number;  volume_7d_usd: number;
    swaps_30m: number; swaps_1h: number; swaps_4h: number;
    swaps_1d: number; swaps_7d: number;
    buys_1d?: number; sells_1d?: number;
  };
  price: {
    current_price: number;
    price_1h_ago: number;
    price_4h_ago: number;
    price_1d_ago: number;
    price_7d_ago: number;
    price_30d_ago?: number;
  };
}

interface ListResponse<T> {
  rows: T[];
  next: string | null;
}

interface TeneroTradeRow {
  tx_id: string;
  tx_index: number;
  event_index: number;
  pool_id: string;
  event_type: "buy" | "sell" | string;
  maker: string;
  maker_name?: string;
  recipient: string;
  recipient_name?: string;
  base_token_address: string;
  quote_token_address: string;
  base_token_amount: string | number;
  quote_token_amount: string | number;
  amount_usd: number;
  price: number;
  price_usd: number;
  block_time: number;
}

interface TeneroHolderRow {
  wallet_address: string;
  balance: string | number;
  start_holding_at: number;
  last_active_at: number;
  wallet_name?: string;
}

interface TeneroOhlcRow {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

// ---------- Mappers ----------

function pctChange(current: number, prior: number): number {
  if (!Number.isFinite(prior) || prior === 0) return 0;
  return +(((current - prior) / prior) * 100).toFixed(2);
}

function buildPlayerSummary(player: NflPlayer, row: TeneroTokenRow): PlayerSummary {
  // The upstream returns two prices per token that drift between trades:
  //   - `price_usd` updates only when a trade lands (lags but stable)
  //   - `price.current_price` is derived from live pool reserves
  // Neither alone matches the price feed Sport.fun's own dashboard shows
  // — that one effectively averages the two. We do the same so our
  // headline market cap tracks the official chart instead of straddling
  // it by 1-2%.
  // Display the on-chain spot price directly — that's what Sport.fun's
  // own UI shows (verified post-Phase 1 against Bijan/Gibbs/Allen/
  // Bowers — all match within rounding). The earlier sell-side
  // discount was based on a wrong hypothesis: the divergence vs FDF
  // came from our averaged `(last_trade + spot)/2` display, NOT from
  // FDF applying a fee. Now that Phase 1 reads spot directly from the
  // AMM reserves, no fee adjustment is needed.
  //
  // Bonus: this also fixes a phantom -3% delta across every 1h/24h
  // column — the snapshot indexer records spot (no fee) and the
  // display was showing spot × 0.97, so every change read 3% lower
  // than reality.
  const lastTrade = Number(row.price_usd ?? 0);
  const liveSpot  = Number(row.price?.current_price ?? 0);
  const price = liveSpot > 0 ? liveSpot : lastTrade;
  // % changes must compare spot-to-spot. The upstream's price_*_ago
  // fields are all snapshots of `current_price`, so if we anchor those
  // against our averaged display price we get a phantom delta whenever
  // last_trade and current_price diverge (common during quiet hours
  // when the bonding-curve spot drifts away from the most recent trade).
  // Example: Josh Allen with last_trade=$0.0184, spot=$0.0197, and a
  // flat 1d/7d showed -3.1% with the averaged anchor when the real
  // spot-to-spot change was 0%.
  const refPrice = liveSpot > 0 ? liveSpot : (lastTrade > 0 ? lastTrade : price);
  const change1h  = pctChange(refPrice, Number(row.price?.price_1h_ago ?? refPrice));
  // 6h has no native upstream field — fill from the snapshot indexer
  // later in getPlayers(). Initial value is 0% so the column renders
  // cleanly while the indexer warms up.
  const change6h  = 0;
  const change24h = pctChange(refPrice, Number(row.price?.price_1d_ago ?? refPrice));
  const change7d  = pctChange(refPrice, Number(row.price?.price_7d_ago ?? refPrice));

  // The upstream `marketcap_usd` field is actually FDV (price × total
  // supply 25M). The real circulating market cap is price × circulating
  // supply, which is what every other DEX analytics tool calls "market cap".
  const circulating = Number(row.circulating_supply ?? 0);
  const marketCap = Math.round(price * circulating);

  // Sport.fun runs a bonding curve, not a paired AMM — the Sport.fun
  // contract itself holds every share that hasn't been bought yet. The
  // upstream's `circulating_supply` already excludes those contract
  // holdings and represents exactly the shares sitting in user wallets,
  // so `activeSupply` is just `circulating`. `poolSupply` is the unsold
  // bonding-curve inventory: total cap minus circulating.
  const totalSupply = Number(row.total_supply ?? 0);
  const poolSupply = Math.max(0, totalSupply - circulating);
  const activeSupply = circulating;

  return {
    id: player.id,
    firstName: player.firstName,
    lastName: player.lastName,
    position: player.position,
    team: player.team,
    jerseyNumber: player.jerseyNumber,
    playerId: player.id,
    // sig() rounding at the serialization boundary — these objects are
    // client-component props, so every extra digit ships twice (HTML +
    // flight). 8 sig digits is far beyond display precision.
    priceUsd: sig(price, 8),
    change1h,
    change6h,
    change24h,
    change7d,
    marketCap,
    volume24h: sig(Number(row.metrics?.volume_1d_usd ?? 0), 8),
    volume7d: sig(Number(row.metrics?.volume_7d_usd ?? 0), 8),
    trades24h: Number(row.metrics?.swaps_1d ?? 0),
    holders: Number(row.holder_count ?? 0),
    circulatingSupply: Math.round(circulating),
    poolSupply: Math.round(poolSupply),
    activeSupply: Math.round(activeSupply),
    maxSupply: Math.round(totalSupply),
    tvl: sig(Number(row.total_liquidity_usd ?? 0), 8),
    // ATH/ATL aren't returned in this row; show current as a placeholder.
    // The OHLC endpoint can give a real value later.
    ath: sig(Math.max(price, Number(row.price?.price_30d_ago ?? price), Number(row.price?.price_7d_ago ?? price)), 8),
    athDate: new Date().toISOString(),
    atl: sig(Math.min(price, Number(row.price?.price_30d_ago ?? price), Number(row.price?.price_7d_ago ?? price)), 8),
    atlDate: new Date().toISOString(),
    sparkline7d: [],
  };
}

// ---------- $FUN balance + price ----------

export interface WalletFunPosition {
  balance: number;
  priceUsd: number;
  valueUsd: number;
  change24h: number;
}

export async function getWalletFunPosition(address: string): Promise<WalletFunPosition> {
  const [balance, fun] = await Promise.all([
    readFunBalance(address),
    getFunPriceInfo(),
  ]);
  return {
    balance,
    priceUsd: fun.priceUsd,
    valueUsd: balance * fun.priceUsd,
    change24h: fun.change24h,
  };
}

// ---------- $FUN price from dexscreener ----------

const FUN_PAIR = "0x659be70647b0f63217d60e077f4417b1ecc65064";

interface DexScreenerPair {
  priceUsd?: string;
  priceChange?: { h24?: number };
}

async function getFunPriceInfo(): Promise<{ priceUsd: number; change24h: number }> {
  try {
    const res = await fetch(
      `https://api.dexscreener.com/latest/dex/pairs/base/${FUN_PAIR}`,
      { next: { revalidate: 60 }, signal: AbortSignal.timeout(5_000) },
    );
    if (!res.ok) return { priceUsd: 0, change24h: 0 };
    const json = (await res.json()) as { pair?: DexScreenerPair; pairs?: DexScreenerPair[] };
    const pair = json.pair ?? json.pairs?.[0];
    return {
      priceUsd: Number(pair?.priceUsd ?? 0),
      change24h: Number(pair?.priceChange?.h24 ?? 0),
    };
  } catch {
    return { priceUsd: 0, change24h: 0 };
  }
}

// ---------- Token list pagination ----------

async function fetchAllTokens(): Promise<TeneroTokenRow[]> {
  const out: TeneroTokenRow[] = [];
  let cursor: string | null = null;
  let safety = 0;
  let pages = 0;
  let failedAt: number | null = null;
  do {
    const path: string = cursor
      ? `/tokens?cursor=${encodeURIComponent(cursor)}`
      : `/tokens`;
    try {
      const data = await tget<ListResponse<TeneroTokenRow>>(path, REVALIDATE.list);
      if (Array.isArray(data?.rows)) out.push(...data.rows);
      cursor = data?.next ?? null;
      pages++;
    } catch (err) {
      // Upstream throttled or failed mid-pagination. Log loudly so we know
      // when the dashboard is rendering with partial data, but still
      // return what we have so the page can render at all.
      failedAt = pages + 1;
      console.warn(`[fetchAllTokens] pagination failed at page ${failedAt}:`, err);
      break;
    }
    safety++;
  } while (cursor && safety < 30);
  if (failedAt !== null) {
    console.warn(`[fetchAllTokens] partial data: ${out.length} tokens across ${pages} pages (failed page ${failedAt})`);
  }
  return out;
}

// ---------- Soccer token universe ----------
//
// Unlike NFL (fixed 72-player roster baked into src/lib/data/roster.ts),
// the Soccer set is dynamic — Sport.fun keeps adding players. We
// enumerate the soccer universe at runtime from Tenero's /tokens
// list (which has both NFL and Soccer tokens) and cache the result
// at module level. The list is then handed to readWalletSoccerBalances
// for on-chain balanceOfBatch reads.
//
// Cache is 1 hour: the token set grows slowly (new players appear at
// most a few times a week) and tokens never disappear, so generous
// caching is safe. The PRICE inside each token entry is also cached
// for that window — slightly stale prices on Soccer holdings are
// acceptable since the wallet detail page shows them as a secondary
// view alongside the canonical NFL data.

const SOCCERFUN_LC = SOCCERFUN_CONTRACT.toLowerCase();
let soccerUniverseCache: { ts: number; tokens: SoccerTokenMeta[] } | null = null;
const SOCCER_UNIVERSE_TTL_MS = 60 * 60_000; // 1h

async function getSoccerTokenUniverse(): Promise<SoccerTokenMeta[]> {
  const now = Date.now();
  if (soccerUniverseCache && now - soccerUniverseCache.ts < SOCCER_UNIVERSE_TTL_MS) {
    return soccerUniverseCache.tokens;
  }
  const all = await fetchAllTokens();
  const tokens: SoccerTokenMeta[] = [];
  for (const r of all) {
    const addr = String(r.address ?? "");
    if (!addr.includes(":")) continue;
    const [contract, suffix] = addr.split(":");
    if (!contract || !suffix) continue;
    if (contract.toLowerCase() !== SOCCERFUN_LC) continue;
    tokens.push({
      tokenAddress: addr,
      tokenIdSuffix: suffix,
      name: r.name ?? "",
      symbol: r.symbol ?? "",
      imageUrl: r.image_url ?? undefined,
      priceUsd: Number(r.price?.current_price ?? r.price_usd ?? 0),
    });
  }
  soccerUniverseCache = { ts: now, tokens };
  return tokens;
}


async function fetchNflTokenMap(): Promise<Map<string, TeneroTokenRow>> {
  // Phase 1 of the on-chain migration: read price + supply + reserves
  // directly from the Base chain in 2 batched RPC calls, then use
  // Tenero's per-token /tokens/{address} response only for the
  // metadata + activity fields (volume, swaps, holder_count, etc.)
  // that aren't easily derived on-chain. The financial fields that
  // were the source of every recent reliability incident — price,
  // circulating, total supply, TVL — now come from chain and are
  // independent of Tenero's pagination bugs and snapshot fallbacks.

  // Kick off on-chain and per-token Tenero reads in parallel.
  const onchainPromise = readOnchainTokenState();
  const teneroFns = ROSTER.map((player) => async (): Promise<[string, TeneroTokenRow | null]> => {
    try {
      const data = await tget<TeneroTokenRow>(
        `/tokens/${encodeURIComponent(player.tokenAddress)}`,
        REVALIDATE.list,
      );
      return [player.tokenAddress, data];
    } catch {
      return [player.tokenAddress, null];
    }
  });
  const [onchain, teneroResults] = await Promise.all([
    onchainPromise,
    chunked(teneroFns, 8),
  ]);

  const map = new Map<string, TeneroTokenRow>();
  for (const [addr, row] of teneroResults) {
    if (row) map.set(addr, row);
  }

  // Backstop only fires when BOTH on-chain failed AND Tenero per-token
  // gave us less than half the roster. With on-chain working, the
  // synthesis path below produces 72 valid rows and we skip this
  // entirely. Avoids cascading Tenero 429s during build-time prerender.
  if (map.size < ROSTER.length / 2 && (!onchain || onchain.size === 0)) {
    const all = await fetchAllTokens();
    const wanted = new Set(ROSTER.map((p) => p.tokenAddress));
    for (const row of all) {
      if (wanted.has(row.address) && !map.has(row.address)) {
        map.set(row.address, row);
      }
    }
  }

  // Override the financial fields with on-chain values where available.
  // Tenero stays authoritative for metadata (symbol, name, image),
  // 24h/7d volume metrics, swap counts, and holder counts — those still
  // need an indexer (Phase 2).
  if (onchain) {
    for (const [addr, onchainState] of onchain) {
      let row = map.get(addr);
      if (!row) {
        // No Tenero row for this token (cold cache / upstream outage).
        // Synthesize a minimal row from on-chain data so the player
        // still renders with correct price/supply/mcap even if the
        // metadata fields are blank.
        const player = ROSTER_BY_TOKEN.get(addr);
        row = {
          address: addr,
          symbol: player?.symbol ?? "",
          name: player?.displayName ?? "",
          decimals: 18,
          holder_count: 0,
          circulating_supply: 0,
          total_supply: 0,
          total_liquidity_usd: 0,
          pool_count: 1,
          price_usd: 0,
          marketcap_usd: 0,
          metrics: {
            volume_30m_usd: 0, volume_1h_usd: 0, volume_4h_usd: 0,
            volume_1d_usd: 0, volume_7d_usd: 0,
            swaps_30m: 0, swaps_1h: 0, swaps_4h: 0, swaps_1d: 0, swaps_7d: 0,
          },
          price: {
            current_price: 0, price_1h_ago: 0, price_4h_ago: 0,
            price_1d_ago: 0, price_7d_ago: 0, price_30d_ago: 0,
          },
        };
        map.set(addr, row);
      }
      // Replace the financial fields with on-chain truth. Sync all historical
      // price fields to current_price so initial pctChange is 0% — the snapshot
      // indexer + OHLC enrichment then provides the real deltas. Without this,
      // Tenero's stale price_*_ago values mismatch the on-chain spot and
      // produce phantom -2–3% deltas.
      row.price_usd = onchainState.priceUsd;
      row.price = {
        ...row.price,
        current_price: onchainState.priceUsd,
        price_1h_ago: onchainState.priceUsd,
        price_4h_ago: onchainState.priceUsd,
        price_1d_ago: onchainState.priceUsd,
        price_7d_ago: onchainState.priceUsd,
        price_30d_ago: onchainState.priceUsd,
      };
      row.circulating_supply = onchainState.circulatingSupply;
      row.total_supply = onchainState.totalSupply;
      row.total_liquidity_usd = onchainState.tvlUsd;
      row.base_liquidity_usd = onchainState.poolCurrencyUsd;
    }
  }
  return map;
}

// ---------- Sparklines (cheap: derive from prior price points) ----------

// Round to N significant digits — used at every client-serialization
// boundary. PlayerSummary objects are props to "use client" tables
// (PlayersTable, RecentTrades, MoversList...), so every field ships
// twice: once as SSR HTML and once in the RSC flight payload. Raw
// float64 division results serialize at 17+ digits
// ("0.011883434911071626"); the UI displays at most 5.
function sig(n: number, digits: number): number {
  if (!Number.isFinite(n) || n === 0) return 0;
  return Number(n.toPrecision(digits));
}

// Downsample a sparkline to ~30 evenly-spaced points at 4 significant
// digits. The chart is ~110px wide, so more points than that is pure
// payload: the pre-trim shape was 72 players × 87 points × 21 chars
// ≈ 133KB of flight data for pixels nobody can see. First and last
// points are always kept so the endpoints match the price column.
const SPARKLINE_MAX_POINTS = 30;
function compactSparkline(points: number[]): number[] {
  const rounded =
    points.length <= SPARKLINE_MAX_POINTS
      ? points.slice()
      : Array.from({ length: SPARKLINE_MAX_POINTS }, (_, i) => {
          const idx = Math.round((i * (points.length - 1)) / (SPARKLINE_MAX_POINTS - 1));
          return points[idx];
        });
  return rounded.map((v) => sig(v, 4));
}

function tinySparkline(row: TeneroTokenRow): number[] {
  const p = row.price ?? ({} as TeneroTokenRow["price"]);
  const points = [
    Number(p.price_30d_ago ?? p.price_7d_ago ?? p.current_price),
    Number(p.price_7d_ago  ?? p.current_price),
    Number(p.price_1d_ago  ?? p.current_price),
    Number(p.price_4h_ago  ?? p.current_price),
    Number(p.price_1h_ago  ?? p.current_price),
    Number(p.current_price ?? 0),
  ];
  return compactSparkline(points.map((v) => (Number.isFinite(v) ? v : 0)));
}

// ---------- Public API ----------

// Module-level memo for getPlayers. Without this, a single home-page
// render runs getPlayers() at least twice (once via getMarketOverview
// → getPlayers, once via the loadPlayers React.cache wrapper used by
// the All Players + Movers + Trade Feed sections). Each call does the
// 72-player delta + sparkline enrichment, on-chain non-active balance
// read, etc. — heavy CPU and network. 30s TTL keeps prices fresh and
// is comfortably under the staleTimes.dynamic = 30s client cache.
//
// In-flight dedup: when multiple concurrent callers race to compute,
// they all wait on the SAME promise instead of each starting their
// own build. Critical for streaming pages where every Suspense child
// fires its data fetch simultaneously.
let playersCache: { ts: number; promise: Promise<PlayerSummary[]> } | null = null;
const PLAYERS_CACHE_TTL_MS = 30_000;

export async function getPlayers(): Promise<PlayerSummary[]> {
  const now = Date.now();
  if (playersCache && now - playersCache.ts < PLAYERS_CACHE_TTL_MS) {
    return playersCache.promise;
  }
  const promise = computePlayers().catch((err) => {
    // Don't poison the cache on error — let the next call retry.
    if (playersCache?.promise === promise) playersCache = null;
    throw err;
  });
  playersCache = { ts: now, promise };
  return promise;
}

async function computePlayers(): Promise<PlayerSummary[]> {
  const map = await fetchNflTokenMap();
  const summaries = ROSTER.map((player) => {
    const row = map.get(player.tokenAddress);
    if (!row) {
      // Player not currently listed in Tenero response (e.g. delisted). Return zeroed.
      return buildPlayerSummary(player, {
        address: player.tokenAddress,
        symbol: player.symbol, name: player.displayName, decimals: 18,
        holder_count: 0, circulating_supply: 0, total_supply: 0,
        total_liquidity_usd: 0, pool_count: 0,
        price_usd: 0, marketcap_usd: 0,
        metrics: {
          volume_30m_usd: 0, volume_1h_usd: 0, volume_4h_usd: 0, volume_1d_usd: 0, volume_7d_usd: 0,
          swaps_30m: 0, swaps_1h: 0, swaps_4h: 0, swaps_1d: 0, swaps_7d: 0,
        },
        price: {
          current_price: 0, price_1h_ago: 0, price_4h_ago: 0, price_1d_ago: 0, price_7d_ago: 0, price_30d_ago: 0,
        },
      });
    }
    const summary = buildPlayerSummary(player, row);
    summary.sparkline7d = tinySparkline(row);
    return summary;
  });

  // Compute 1H / 6H / 24H / 7D deltas exclusively from the on-chain
  // trade index. Earlier versions also consulted the price-snapshot
  // history + Tenero OHLC as fallbacks, but those layers were the
  // direct cause of the % numbers "jumping around": old snapshots
  // carry Tenero prices (~3% above on-chain), so when a token had
  // no trade in the indexed window we'd flip from the trade-indexer's
  // accurate +9% to the snapshot's contaminated -3% and back as
  // data files refreshed every 5 min. Trade-indexer-only is stable.
  //
  // Reference timestamps are bucketed to a 5-min grid so that within
  // each bucket, the same trades are picked as the historical anchor
  // — eliminates "the boundary just crossed an old trade" jitter as
  // `nowMs - 7d` drifts continuously between renders.
  // Delta anchors come from two sources, in priority order:
  //
  //   1. PRICE-SNAPSHOT HISTORY — on-chain mid spot captured every
  //      15 min. Directly comparable to today's spot, no fee bias.
  //      Started 2026-05-12 02:22 UTC; coverage grows hourly.
  //
  //   2. TRADE INDEXER (fee-adjusted) — for windows the snapshot
  //      can't reach yet (24H and 7D are mostly null until the
  //      snapshot accumulates more history). The implied price
  //      from each trade (usdAmount/shareAmount) is the AVG
  //      execution price including fee + slippage, so we adjust:
  //        buy:  anchor = implied / (1 + buy_fee)
  //        sell: anchor = implied × (1 + sell_fee)
  //      That approximates the post-trade mid spot. Swap legs are
  //      skipped (their usdAmount is 0).
  //
  // Once the snapshot fully spans 7 days (around 2026-05-19), the
  // fallback will rarely fire — but until then it's the only way
  // the dashboard can show real 24H / 7D %s on active tokens.
  const [priceHistory, tradeStore] = await Promise.all([
    readPriceHistory(),
    readTradeHistory(),
  ]);
  const tradesByToken = buildTradesByTokenIndex(tradeStore?.trades ?? []);
  const BUCKET_MS = 5 * 60 * 1000;
  const bucketedNow = Math.floor(Date.now() / BUCKET_MS) * BUCKET_MS;
  const enrichers = summaries.map((summary) => async () => {
    const roster = ROSTER_BY_ID.get(summary.id);
    if (!roster) return;
    const row = map.get(roster.tokenAddress);
    if (!row) return;
    const spot = Number(row.price?.current_price ?? 0);
    if (spot <= 0) return;

    const tokenTrades = tradesByToken.get(roster.tokenIdSuffix) ?? [];

    const anchorFor = (windowMs: number): number | null => {
      const target = bucketedNow - windowMs;
      // 1. Try snapshot first.
      if (priceHistory) {
        const fromSnap = priceAt(priceHistory, roster.tokenIdSuffix, target);
        if (fromSnap != null) return fromSnap;
      }
      // 2. Fee-adjusted trade indexer.
      if (tokenTrades.length > 0) {
        return feeAdjustedTradeAnchor(tokenTrades, target);
      }
      return null;
    };

    const a1h  = anchorFor(3600_000);
    const a6h  = anchorFor(6 * 3600_000);
    const a24h = anchorFor(86_400_000);
    const a7d  = anchorFor(7 * 86_400_000);
    if (a1h != null) summary.change1h = +(((spot - a1h) / a1h) * 100).toFixed(2);
    if (a6h != null) summary.change6h = +(((spot - a6h) / a6h) * 100).toFixed(2);
    if (a24h != null) summary.change24h = +(((spot - a24h) / a24h) * 100).toFixed(2);
    if (a7d != null) summary.change7d = +(((spot - a7d) / a7d) * 100).toFixed(2);

    // 24H / 7D volume + trade count from our own on-chain index — see
    // indexVolumeFor. Gated on the index being loaded so a cold start
    // keeps Tenero's numbers.
    if (tradeStore && tradeStore.trades.length > 0) {
      const { v24, v7, n24 } = indexVolumeFor(tokenTrades, spot, bucketedNow);
      summary.volume24h = sig(v24, 8);
      summary.volume7d = sig(v7, 8);
      summary.trades24h = n24;
    }

    // 7D Trend sparkline: pull every snapshot's price for this token
    // from the past 7 days. Tenero's stale price_*_ago fields gave us
    // a flat line; the snapshot has real intra-day movement.
    if (priceHistory) {
      const cutoff = bucketedNow - 7 * 86_400_000;
      const tokenIdx = priceHistory.tokenIds.indexOf(roster.tokenIdSuffix);
      if (tokenIdx >= 0) {
        const points: number[] = [];
        for (const snap of priceHistory.snapshots) {
          if (snap.ts < cutoff) continue;
          const p = snap.prices[tokenIdx];
          if (p > 0) points.push(p);
        }
        // Always terminate at the live spot so the sparkline's last
        // point matches the table's price column exactly.
        points.push(spot);
        if (points.length >= 2) summary.sparkline7d = compactSparkline(points);
      }
    }
  });
  await chunked(enrichers, 8);

  // Active Shares = total supply minus what's parked in platform-side
  // wallets (the FDF Marketplace + the Sport.fun swap router contract).
  // Reads both wallets' balances on-chain in a single batched call.
  const priceByToken = new Map<string, number>();
  for (const s of summaries) {
    const roster = ROSTER_BY_ID.get(s.id);
    if (roster) priceByToken.set(roster.tokenAddress, s.priceUsd);
  }
  const nonActive = await getNonActiveBalances(priceByToken);
  for (const summary of summaries) {
    const roster = ROSTER_BY_ID.get(summary.id);
    if (!roster) continue;
    let excluded = 0;
    for (const addr of NON_ACTIVE_WALLETS) {
      const holdings = nonActive.get(addr);
      if (!holdings) continue;
      const h = holdings.find((x) => x.tokenAddress === roster.tokenAddress);
      if (h) excluded += h.balance;
    }
    summary.activeSupply = Math.max(0, summary.maxSupply - Math.round(excluded));
  }

  // Holder counts from the on-chain holder index; Tenero's holder_count
  // is 0 whenever Tenero is down (it stopped answering in Dec 2026).
  const { readTokenHolders } = await import("./token-holders");
  const holderIndex = await readTokenHolders();
  if (holderIndex) {
    for (const summary of summaries) {
      const roster = ROSTER_BY_ID.get(summary.id);
      const n = roster ? holderIndex.tokens[roster.tokenIdSuffix]?.holderCount : undefined;
      if (n) summary.holders = n;
    }
  }

  return summaries;
}

// Group every indexed trade by tokenIdSuffix, sorted ascending by
// blockTime. Used by feeAdjustedTradeAnchor for binary-search
// historical price lookups when the price snapshot doesn't yet
// cover the window. Computed once per render, shared across tokens.
function buildTradesByTokenIndex(trades: IndexedTrade[]): Map<string, IndexedTrade[]> {
  const out = new Map<string, IndexedTrade[]>();
  for (const t of trades) {
    const arr = out.get(t.tokenIdSuffix);
    if (arr) arr.push(t);
    else out.set(t.tokenIdSuffix, [t]);
  }
  for (const arr of out.values()) arr.sort((a, b) => a.blockTime - b.blockTime);
  return out;
}

// 24H / 7D volume + 24H trade count for one token, computed from its
// own on-chain index trades. Tenero's metrics.volume_1d_usd (and every
// sub-7d window) can silently stick at 0 while the API returns HTTP 200
// — it did after the 2026-07 outage recovered, zeroing every volume
// stat site-wide. The index is ground truth. Swap legs (usdAmount 0 —
// no paired USDC Transfer on token-for-token swaps) are valued at
// shareAmount × spot, consistent with the feed/flow/rotation code.
// Shared by getPlayers()'s enricher and getPlayer() so the home page
// and the player page can't drift.
function indexVolumeFor(
  tokenTrades: IndexedTrade[],
  spot: number,
  nowMs: number,
): { v24: number; v7: number; n24: number } {
  const c24 = nowMs - 86_400_000;
  const c7d = nowMs - 7 * 86_400_000;
  let v24 = 0, v7 = 0, n24 = 0;
  for (const t of tokenTrades) {
    if (t.blockTime < c7d) continue;
    let usd = t.usdAmount;
    if (usd <= 0 && (t.side === "swap-in" || t.side === "swap-out")) {
      usd = t.shareAmount * spot;
    }
    v7 += usd;
    if (t.blockTime >= c24) { v24 += usd; n24++; }
  }
  return { v24, v7, n24 };
}

// Fee-adjusted post-trade mid spot from the most recent buy/sell
// at-or-before `targetMs`. The trade indexer stores implied price
// = usdAmount / shareAmount, which is the AVG execution price
// (gross of fee + slippage). Adjust by the trade's side so the
// anchor approximates the post-trade mid spot:
//   buy:  anchor = implied / (1 + buy_fee)   [≈ post-trade mid]
//   sell: anchor = implied × (1 + sell_fee)
// Without this adjustment, every buy-only token would show a
// phantom -3% (today's mid vs yesterday's gross-of-fee execution).
//
// Skips swap legs (their usdAmount is 0 — no paired USDC Transfer
// for token-for-token swaps). Returns null only if NO buy/sell
// exists at-or-before targetMs.
const BUY_FEE = 0.03;
const SELL_FEE = 0.03;
function feeAdjustedTradeAnchor(
  trades: IndexedTrade[],     // sorted ASC by blockTime
  targetMs: number,
): number | null {
  if (trades.length === 0) return null;
  // Binary-search the upper bound (latest trade ≤ targetMs).
  let lo = 0;
  let hi = trades.length - 1;
  let idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (trades[mid].blockTime <= targetMs) {
      idx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (idx < 0) return null;
  // Walk backward to the first buy/sell with positive usdAmount.
  for (let i = idx; i >= 0; i--) {
    const t = trades[i];
    if (t.shareAmount <= 0 || t.usdAmount <= 0) continue;
    const implied = t.usdAmount / t.shareAmount;
    if (t.side === "buy") return implied / (1 + BUY_FEE);
    if (t.side === "sell") return implied * (1 + SELL_FEE);
    return implied;  // shouldn't reach (swaps filtered above)
  }
  return null;
}

// (Removed: trade-indexer delta helpers.) The trade indexer stores
// `usdAmount / shareAmount` per trade — the AVG execution price
// including the 3% fee + slippage. Using it as a delta anchor
// produced a phantom -3% on every token with only buy activity.
// Fee-correction helpers ran into edge cases too (swap legs have
// usd=0, multi-leg txs split fee attribution differently, etc.),
// so we punt entirely: % deltas now come exclusively from the
// price-snapshot (mid spots captured every 15 min), which is
// directly comparable to today's mid spot. The trade indexer
// stays purely for the Live Feed display.

// (Removed: buildTokenStepsFromTrades + lookupStep + TokenStep.) The
// trade-step reconstruction had two bugs the snapshot-based builder
// avoids: implied price ≠ post-trade mid spot (fee inclusion), and
// swap legs had price=0 because their usdAmount is 0. See
// buildMarketCapSeriesFromSnapshots above.

// Build the total market-cap timeline from the price snapshot's
// per-token mid spots + circulating supplies, extended back 30 days
// via trade-walked reconstruction for periods the snapshot doesn't
// cover yet.
//
// Two sources:
//   A. Price snapshot (last ~24-48h, growing). Has on-chain mid spot
//      directly. Newer entries also have circulating supply per token.
//   B. Trade indexer (30 days). For each older sample point we
//      reconstruct (price, supply) per token:
//        - supply: walk trades backward from current supply, reversing
//          each trade's delta (buy/swap-in increase circulating,
//          sell/swap-out decrease it). When walking back through trades
//          after the sample time, the supply BEFORE those trades is
//          what we want.
//        - price: fee-adjusted implied price (usdAmount/shareAmount
//          adjusted by buy/sell fee) of the most recent trade at-or-
//          before the sample. Snapshot prices win where they exist.
//      Tokens with no trades at all stay at current state (no movement).
//
// Sample grid: 1 point per hour for 30 days = 720 points, decimated
// to ~200 for chart rendering.
function buildMarketCapSeriesFromSnapshots(
  history: { tokenIds: string[]; snapshots: Array<{ ts: number; prices: number[]; supplies?: number[] }> } | null,
  players: PlayerSummary[],
  totalMarketCapNow: number,
  tradesByToken: Map<string, IndexedTrade[]>,
): PricePoint[] {
  const now = Date.now();
  const MAX_WINDOW_MS = 30 * 86_400_000;
  const STEP_MS = 3 * 3_600_000;       // 3-hour granularity → 240 points / 30d
  const HOUR_MS = 3_600_000;

  // Don't extend the chart further back than we actually have data
  // for. Use the oldest trade in the index (or oldest snapshot if
  // older). Avoids showing fake flat history.
  let oldestData = now;
  if (history && history.snapshots.length > 0) {
    oldestData = Math.min(oldestData, history.snapshots[0].ts);
  }
  for (const trades of tradesByToken.values()) {
    if (trades.length > 0) {
      oldestData = Math.min(oldestData, trades[0].blockTime);
    }
  }
  const windowStart = Math.max(oldestData, now - MAX_WINDOW_MS);

  // Per-token current snapshot of (priceUsd, circulatingSupply). Used
  // as the anchor for trade-walked reconstruction.
  type Anchor = { price: number; supply: number; trades: IndexedTrade[]; tokenIdx: number };
  const anchorBySuffix = new Map<string, Anchor>();
  for (const player of players) {
    const roster = ROSTER_BY_ID.get(player.id);
    if (!roster) continue;
    const tokenIdx = history ? history.tokenIds.indexOf(roster.tokenIdSuffix) : -1;
    anchorBySuffix.set(roster.tokenIdSuffix, {
      price: player.priceUsd,
      supply: player.circulatingSupply,
      trades: tradesByToken.get(roster.tokenIdSuffix) ?? [],
      tokenIdx,
    });
  }

  // Reconstruct supply for a token at time T by walking backward from
  // current state. Buys + swap-ins add to circulating going forward
  // (so going backward, they reduce it); sells + swap-outs do the
  // opposite.
  const supplyAt = (anchor: Anchor, targetMs: number): number => {
    let s = anchor.supply;
    for (let i = anchor.trades.length - 1; i >= 0; i--) {
      const t = anchor.trades[i];
      if (t.blockTime <= targetMs) break;
      if (t.side === "buy" || t.side === "swap-in") s -= t.shareAmount;
      else if (t.side === "sell" || t.side === "swap-out") s += t.shareAmount;
    }
    return Math.max(0, s);
  };

  // Earliest known price for a token. Used as the fallback when T
  // predates everything we have on file — pinning to today's price
  // over-states mcap for periods before our data window (tokens that
  // have since cooled drag historical mcap UP rather than down).
  //
  // Memoized per-anchor because we call it for every sample point in
  // the pre-data tail.
  const earliestKnownPriceCache = new Map<string, number>();
  const earliestKnownPrice = (anchor: Anchor): number => {
    const key = String(anchor.tokenIdx) + ":" + anchor.trades.length;
    const cached = earliestKnownPriceCache.get(key);
    if (cached !== undefined) return cached;

    // Walk snapshots oldest-first for this token.
    if (history && anchor.tokenIdx >= 0) {
      for (let i = 0; i < history.snapshots.length; i++) {
        const p = history.snapshots[i].prices[anchor.tokenIdx];
        if (p > 0) {
          earliestKnownPriceCache.set(key, p);
          return p;
        }
      }
    }
    // No snapshot price — try the earliest trade with positive usd.
    for (let i = 0; i < anchor.trades.length; i++) {
      const t = anchor.trades[i];
      if (t.shareAmount <= 0 || t.usdAmount <= 0) continue;
      const implied = t.usdAmount / t.shareAmount;
      const adj =
        t.side === "buy" ? implied / (1 + BUY_FEE) :
        t.side === "sell" ? implied * (1 + SELL_FEE) :
        implied;
      earliestKnownPriceCache.set(key, adj);
      return adj;
    }
    // Truly nothing — last resort: today's price.
    earliestKnownPriceCache.set(key, anchor.price);
    return anchor.price;
  };

  // Pick the best price for a token at time T. Snapshot is preferred
  // when its timestamp is within ±1h of T; otherwise fall back to the
  // fee-adjusted implied price of the latest buy/sell ≤ T.
  const priceAtTime = (anchor: Anchor, targetMs: number): number => {
    if (history && anchor.tokenIdx >= 0) {
      // Walk newest-first; the first snapshot ≤ target wins.
      for (let i = history.snapshots.length - 1; i >= 0; i--) {
        const snap = history.snapshots[i];
        if (snap.ts > targetMs + HOUR_MS) continue;
        if (Math.abs(snap.ts - targetMs) <= HOUR_MS) {
          const p = snap.prices[anchor.tokenIdx];
          if (p > 0) return p;
        }
        if (snap.ts <= targetMs) {
          const p = snap.prices[anchor.tokenIdx];
          if (p > 0) return p;
          break;
        }
      }
    }
    // Snapshot didn't cover this region — try trade indexer.
    const fromTrade = feeAdjustedTradeAnchor(anchor.trades, targetMs);
    if (fromTrade != null) return fromTrade;
    // Target predates all observed data for this token. Anchor to
    // the EARLIEST known price (snapshot or trade implied) instead
    // of today's spot — today's price would warp pre-data history.
    return earliestKnownPrice(anchor);
  };

  // Generate sample timestamps + compute total mcap at each.
  const series: PricePoint[] = [];
  for (let t = windowStart; t <= now; t += STEP_MS) {
    let total = 0;
    for (const anchor of anchorBySuffix.values()) {
      const supply = supplyAt(anchor, t);
      if (supply <= 0) continue;
      const price = priceAtTime(anchor, t);
      total += price * supply;
    }
    if (total > 0) series.push({ t, price: Math.round(total), volume: 0 });
  }
  // Cold-start trim. The trade indexer's first ~36 hours are sparse
  // (Apr 13 = 17 trades / 72 players, Apr 14 = 88 — vs Apr 15's 279)
  // because the indexer's first run picked up only a partial day.
  // With <1.5 trades/token, per-token price reconstruction over-
  // states mcap: feeAdjustedTradeAnchor returns a chunky launch
  // trade's implied price (avg execution across a wide curve range)
  // instead of the actual settled spot, and tokens with no early
  // trades fall back to a later "earliest known price" via the
  // priceAtTime fallback.
  //
  // Drop leading samples while the head exceeds the local trough by
  // > 2%. The trough = minimum of the next 8 samples (~24h smoothing
  // window). Stops once the head sits at-or-below the trough — i.e.
  // we've entered the indexer's "settled" coverage zone.
  const TROUGH_LOOKAHEAD = 8;
  const TROUGH_TOLERANCE = 1.02;
  while (series.length > TROUGH_LOOKAHEAD + 1) {
    const head = series[0].price;
    let trough = Infinity;
    for (let i = 1; i <= TROUGH_LOOKAHEAD; i++) {
      const p = series[i].price;
      if (p > 0 && p < trough) trough = p;
    }
    if (trough > 0 && head > trough * TROUGH_TOLERANCE) {
      series.shift();
    } else {
      break;
    }
  }
  // Pin the rightmost point at "now" with the live total so the
  // chart's endpoint matches the headline mcap stat.
  if (series.length === 0 || series[series.length - 1].t !== now) {
    series.push({ t: now, price: Math.round(totalMarketCapNow), volume: 0 });
  }
  return series;
}

// Wallets whose holdings shouldn't count toward "Active Shares" — these
// are platform-side custodians, not regular trader wallets:
//   - FDF Marketplace: the secondary-market escrow contract
//   - FOOTBALLFUN_CONTRACT: the Sport.fun ERC-1155 itself, which holds
//     every share that hasn't been minted out of the bonding curve yet
// All lowercase because readManyWalletsNflBalances keys its result map
// off the lowercased input addresses.
const NON_ACTIVE_WALLETS = [
  "0x4fdce033b9f30019337ddc5cc028dc023580585e",
  FOOTBALLFUN_CONTRACT.toLowerCase(),
];

// Module-level cache for the platform-wallet balance lookup. These
// balances change slowly (only when the marketplace lists/delists or
// when the bonding curve mints/burns) so a 5-minute TTL is a fair
// trade-off between freshness and avoiding a public-RPC call on every
// getPlayers() invocation. Without this cache, every ISR regeneration
// of the home page (and every player/wallet page render) was firing a
// fresh balanceOfBatch — when the RPC was slow or rate-limited, it
// could time out and starve the rest of the page render of budget.
let nonActiveBalanceCache: {
  ts: number;
  data: Map<string, WalletHolding[] | null>;
} | null = null;
// 60s matches the on-chain state cache — Active Shares drifts as soon
// as the bonding-curve balance changes (buys mint, sells burn), so we
// want both numbers refreshed together within a minute.
const NON_ACTIVE_CACHE_TTL_MS = 60_000;

async function getNonActiveBalances(
  priceByToken: Map<string, number>,
): Promise<Map<string, WalletHolding[] | null>> {
  const now = Date.now();
  if (nonActiveBalanceCache && now - nonActiveBalanceCache.ts < NON_ACTIVE_CACHE_TTL_MS) {
    return nonActiveBalanceCache.data;
  }
  try {
    const data = await readManyWalletsNflBalances(NON_ACTIVE_WALLETS, priceByToken);
    nonActiveBalanceCache = { ts: now, data };
    return data;
  } catch {
    // If the RPC fully fails, return whatever's cached (even if stale)
    // so getPlayers can finish. Active Shares may be slightly off until
    // the next successful refresh — better than blocking the whole page.
    if (nonActiveBalanceCache) return nonActiveBalanceCache.data;
    return new Map();
  }
}

export async function getPlayer(id: string): Promise<PlayerSummary | null> {
  const player = ROSTER_BY_ID.get(id);
  if (!player) return null;
  // Hit the per-token endpoint for fresher numbers.
  try {
    const [data, onchain] = await Promise.all([
      tget<TeneroTokenRow>(
        `/tokens/${encodeURIComponent(player.tokenAddress)}`,
        REVALIDATE.detail,
      ),
      readOnchainTokenState(),
    ]);
    // Apply the same Phase 1 on-chain override the home page uses so
    // the player page's displayed price/supplies/TVL match Sport.fun's
    // bonding-curve truth, and the deltas anchor on the on-chain spot.
    const onchainState = onchain?.get(player.tokenAddress);
    if (data && onchainState) {
      data.price_usd = onchainState.priceUsd;
      data.price = {
        ...data.price,
        current_price: onchainState.priceUsd,
        price_1h_ago: onchainState.priceUsd,
        price_4h_ago: onchainState.priceUsd,
        price_1d_ago: onchainState.priceUsd,
        price_7d_ago: onchainState.priceUsd,
        price_30d_ago: onchainState.priceUsd,
      };
      data.circulating_supply = onchainState.circulatingSupply;
      data.total_supply = onchainState.totalSupply;
      data.total_liquidity_usd = onchainState.tvlUsd;
      data.base_liquidity_usd = onchainState.poolCurrencyUsd;
    }
    const summary = buildPlayerSummary(player, data);
    summary.sparkline7d = tinySparkline(data);
    // Same delta strategy as getPlayers: snapshot primary, fee-
    // adjusted trade indexer fallback for windows the snapshot
    // can't reach yet. See getPlayers for full rationale.
    const spot = Number(data?.price?.current_price ?? 0);
    if (spot > 0) {
      const [priceHistory, tradeStore] = await Promise.all([
        readPriceHistory(),
        readTradeHistory(),
      ]);
      const BUCKET_MS = 5 * 60 * 1000;
      const bucketedNow = Math.floor(Date.now() / BUCKET_MS) * BUCKET_MS;
      const tokenTrades = (tradeStore?.trades ?? [])
        .filter((t) => t.tokenIdSuffix === player.tokenIdSuffix)
        .sort((a, b) => a.blockTime - b.blockTime);

      const anchorFor = (windowMs: number): number | null => {
        const target = bucketedNow - windowMs;
        if (priceHistory) {
          const fromSnap = priceAt(priceHistory, player.tokenIdSuffix, target);
          if (fromSnap != null) return fromSnap;
        }
        if (tokenTrades.length > 0) {
          return feeAdjustedTradeAnchor(tokenTrades, target);
        }
        return null;
      };

      const a1h  = anchorFor(3600_000);
      const a6h  = anchorFor(6 * 3600_000);
      const a24h = anchorFor(86_400_000);
      const a7d  = anchorFor(7 * 86_400_000);
      if (a1h != null) summary.change1h = +(((spot - a1h) / a1h) * 100).toFixed(2);
      if (a6h != null) summary.change6h = +(((spot - a6h) / a6h) * 100).toFixed(2);
      if (a24h != null) summary.change24h = +(((spot - a24h) / a24h) * 100).toFixed(2);
      if (a7d != null) summary.change7d = +(((spot - a7d) / a7d) * 100).toFixed(2);

      // Index-derived volume + trade count (see indexVolumeFor). The
      // player page reads this path, not getPlayers, so it needs the
      // same override or Tenero's stuck volume_1d_usd shows $0 here.
      if (tradeStore && tradeStore.trades.length > 0) {
        const { v24, v7, n24 } = indexVolumeFor(tokenTrades, spot, bucketedNow);
        summary.volume24h = sig(v24, 8);
        summary.volume7d = sig(v7, 8);
        summary.trades24h = n24;
      }
    }
    // Apply the same Active Shares definition as getPlayers — total
    // supply minus what the platform-side wallets hold.
    const priceByToken = new Map([[player.tokenAddress, summary.priceUsd]]);
    const nonActive = await getNonActiveBalances(priceByToken);
    let excluded = 0;
    for (const addr of NON_ACTIVE_WALLETS) {
      const holdings = nonActive.get(addr);
      if (!holdings) continue;
      const h = holdings.find((x) => x.tokenAddress === player.tokenAddress);
      if (h) excluded += h.balance;
    }
    summary.activeSupply = Math.max(0, summary.maxSupply - Math.round(excluded));
    // Holder count from the on-chain index, as in getPlayers: Next's data
    // cache can keep serving a months-old Tenero holder_count while
    // Tenero itself is down.
    const { readTokenHolders } = await import("./token-holders");
    const n = (await readTokenHolders())?.tokens[player.tokenIdSuffix]?.holderCount;
    if (n) summary.holders = n;
    return summary;
  } catch {
    // Fall back to the bulk list if the per-token call fails for any reason.
    const all = await getPlayers();
    return all.find((p) => p.id === id) ?? null;
  }
}

export async function getPriceSeries(id: string, tf: Timeframe): Promise<PricePoint[]> {
  const player = ROSTER_BY_ID.get(id);
  if (!player) return [];

  // Map our timeframes onto Tenero OHLC `period` values.
  const cfg: Record<Timeframe, { period: string; limit: number }> = {
    "1H":  { period: "1m",  limit: 60  },
    "24H": { period: "15m", limit: 96  },
    "7D":  { period: "1h",  limit: 168 },
    "30D": { period: "4h",  limit: 180 },
    "ALL": { period: "1d",  limit: 365 },
  };
  const { period, limit } = cfg[tf];
  const path = `/tokens/${encodeURIComponent(player.tokenAddress)}/ohlc?period=${period}&type=token&limit=${limit}`;
  // The upstream OHLC endpoint returns the most-recent N bars that had
  // ACTIVITY, not the last N chronological intervals. For low-activity
  // tokens those bars can span months — so a "24H" chart ends up showing
  // data going back to February. Filter on our side to the actual window.
  const windowSec: Record<Timeframe, number | null> = {
    "1H":  3600,
    "24H": 86_400,
    "7D":  7 * 86_400,
    "30D": 30 * 86_400,
    "ALL": null,
  };
  const cutoff = windowSec[tf];
  const nowSec = Math.floor(Date.now() / 1000);

  // Pull OHLC bars from the upstream first — bars represent actual
  // trade activity, so they're the canonical source when they exist.
  let ohlcPoints: PricePoint[] = [];
  try {
    const data = await tget<TeneroOhlcRow[]>(path, REVALIDATE.ohlc);
    if (Array.isArray(data)) {
      ohlcPoints = data
        .filter((row) => cutoff == null || Number(row.time ?? 0) >= nowSec - cutoff)
        .map((row) => ({
          t: row.time * 1000,
          price: Number(row.close),
          volume: Number(row.volume ?? 0),
        }));
    }
  } catch {
    /* fall through to snapshot-only */
  }

  // Augment with snapshot points within the same window — gives quiet
  // tokens a continuous line on the chart even when no trades hit. For
  // tokens with frequent OHLC activity this is mostly redundant but the
  // dedupe below keeps the output clean.
  const history = await readPriceHistory();
  const snapshotPoints: PricePoint[] = [];
  if (history && cutoff != null) {
    const cutoffMs = (nowSec - cutoff) * 1000;
    const idx = history.tokenIds.indexOf(player.tokenIdSuffix);
    if (idx >= 0) {
      for (const s of history.snapshots) {
        if (s.ts < cutoffMs) continue;
        const p = s.prices[idx];
        if (p > 0) snapshotPoints.push({ t: s.ts, price: p, volume: 0 });
      }
    }
  }

  // Merge OHLC + snapshot, dedupe by minute-bucket so we don't double
  // up when both sources happen to record the same window. OHLC wins on
  // duplicate buckets because it represents real trade activity.
  const bucketMs = 60_000;
  const merged = new Map<number, PricePoint>();
  for (const pt of snapshotPoints) merged.set(Math.floor(pt.t / bucketMs), pt);
  for (const pt of ohlcPoints) merged.set(Math.floor(pt.t / bucketMs), pt);
  return Array.from(merged.values()).sort((a, b) => a.t - b.t);
}

// Map an indexed (event-log derived) trade onto the legacy Trade
// interface so downstream UI doesn't need to know which source it
// came from. tokenIdSuffix → playerId via ROSTER_BY_TOKEN.
function indexedToTrade(
  t: IndexedTrade,
  spotByPlayerId?: Map<string, number>,
): Trade | null {
  const tokenAddress = `${FOOTBALLFUN_CONTRACT}:${t.tokenIdSuffix}`;
  const player = ROSTER_BY_TOKEN.get(tokenAddress);
  if (!player) return null;
  const side: "buy" | "sell" =
    t.side === "buy" || t.side === "swap-in" ? "buy" : "sell";
  // Value any trade missing a USD amount at shareAmount × spot.
  //
  // Two ways usdAmount can be 0:
  //   - swap legs: the indexer hard-codes 0 (token-for-token swaps have
  //     no paired USDC Transfer to read).
  //   - buys/sells: normally have a real amount, but the live tail can
  //     fail to fetch a tx receipt (RPC rate-limit), leaving no USDC
  //     moves to sum. That used to render "$0.00000 / $0" in the feed.
  //
  // The cause differs but the remedy is identical, so apply it to any
  // side rather than just swaps — a fresh trade should never surface as
  // $0 when we know the share count and the spot price.
  let totalUsd = t.usdAmount;
  if (totalUsd <= 0 && spotByPlayerId) {
    const spot = spotByPlayerId.get(player.id) ?? 0;
    if (spot > 0 && t.shareAmount > 0) {
      totalUsd = t.shareAmount * spot;
    }
  }
  const priceUsd = t.shareAmount > 0 && totalUsd > 0
    ? totalUsd / t.shareAmount
    : 0;
  return {
    id: `${t.txId}-${t.logIndex}`,
    playerId: player.id,
    side,
    flow: t.side,
    priceUsd,
    amount: t.shareAmount,
    totalUsd,
    wallet: t.wallet,
    txHash: t.txId,
    timestamp: t.blockTime,
  };
}

export async function getTrades(id: string, limit = 30): Promise<Trade[]> {
  const player = ROSTER_BY_ID.get(id);
  if (!player) return [];
  // Primary: our own event-log index.
  const history = await readTradeHistory();
  if (history && history.trades.length > 0) {
    // Spot lookup so swap legs are valued at shareAmount × spot. The
    // indexer hard-codes usdAmount = 0 for token-for-token swaps (no
    // paired USDC Transfer to read a price from), so without this every
    // SWAP IN / SWAP OUT on the player page renders $0.00000 / $0. The
    // global feed already does this; getTrades never did, so player
    // pages showed dollarless swaps. getPlayers() is memoized and
    // on-chain-backed (prices survive a Tenero outage), so the values
    // stay correct even while the upstream is down.
    const players = await getPlayers();
    const spotByPlayerId = new Map<string, number>(
      players.map((p) => [p.id, p.priceUsd]),
    );
    const out: Trade[] = [];
    for (const t of history.trades) {
      if (t.tokenIdSuffix !== player.tokenIdSuffix) continue;
      const trade = indexedToTrade(t, spotByPlayerId);
      if (trade) out.push(trade);
      if (out.length >= limit) break;
    }
    if (out.length > 0) return out;
  }
  // Fallback to Tenero during cold-start (before the indexer has
  // accumulated history) or if the index is unavailable.
  try {
    const data = await tget<ListResponse<TeneroTradeRow>>(
      `/tokens/${encodeURIComponent(player.tokenAddress)}/trades?limit=${limit}`,
      REVALIDATE.trades,
    );
    return (data?.rows ?? []).map((t) => mapTrade(t, player.id));
  } catch {
    return [];
  }
}

function mapTrade(t: TeneroTradeRow, playerId: string): Trade {
  const side: "buy" | "sell" = t.event_type === "sell" ? "sell" : "buy";
  const makerLc = (t.maker || "").toLowerCase();
  const recipientLc = (t.recipient || "").toLowerCase();
  const isSwap = makerLc === SWAP_ROUTER_LC || recipientLc === SWAP_ROUTER_LC;

  // Resolve the actual trader wallet. On swap legs the contract is on
  // one side, so the user lives on the other.
  let wallet: string;
  let flow: Trade["flow"];
  if (isSwap) {
    if (side === "buy") {
      // Contract sent the player share to the user — user gains a player.
      flow = "swap-in";
      wallet = makerLc === SWAP_ROUTER_LC ? t.recipient : t.maker;
    } else {
      // User sent the player share to the contract — user gives up a player.
      flow = "swap-out";
      wallet = recipientLc === SWAP_ROUTER_LC ? t.maker : t.recipient;
    }
  } else {
    flow = side; // "buy" or "sell"
    // Non-swap trades typically have maker === recipient (user trading
    // against the AMM); preferring recipient keeps backward compatibility.
    wallet = t.recipient || t.maker;
  }

  // `block_time` from the upstream API is already in milliseconds.
  // sig() rounding — Trade objects are props to the "use client"
  // RecentTrades table, so every digit ships twice (HTML + flight).
  return {
    id: `${t.tx_id}-${t.tx_index}-${t.event_index}`,
    playerId,
    side,
    flow,
    priceUsd: sig(Number(t.price_usd ?? t.price ?? 0), 8),
    amount: sig(Number(t.base_token_amount ?? 0), 8),
    totalUsd: sig(Number(t.amount_usd ?? 0), 8),
    wallet,
    txHash: t.tx_id,
    timestamp: Number(t.block_time),
  };
}

export interface FlowRollup {
  // 24h volume by trade type
  buyUsd: number;
  sellUsd: number;
  swapUsd: number;        // gross swap volume — counts both legs once
  // Trade counts
  buyCount: number;
  sellCount: number;
  swapCount: number;      // distinct swap events (pairs of legs)
  // Distinct wallets per category in the last 24h
  uniqueBuyers: number;
  uniqueSellers: number;
  uniqueSwappers: number;
  uniqueWallets24h: number; // union — distinct wallets that did anything 24h
  // Net Gold flow into the NFL market (buy − sell)
  netGoldFlowUsd: number;
  // Platform fees collected by category
  buyFeesUsd: number;     // 3%
  sellFeesUsd: number;    // 3%
  swapFeesUsd: number;    // 5%
  totalFeesUsd: number;
}

// Pull recent trades from our own event-log index ONCE, then derive
// both the live trade feed and the 24h flow rollup from the same data.
// Phase 2 of the on-chain migration: replaces 50+ Tenero /trades calls
// with a single snapshot file read (cached at 5 min on the data branch).
async function getNflTradesAndFlow(perPool = 50): Promise<{ trades: Trade[]; flow: FlowRollup }> {
  let classified: Trade[] = [];
  const history = await readTradeHistory();
  if (history && history.trades.length > 0) {
    // Build spot lookup so swap legs can be valued at shareAmount × spot
    // instead of the indexer's hard-coded $0.
    const players = await getPlayers();
    const spotByPlayerId = new Map<string, number>(
      players.map((p) => [p.id, p.priceUsd]),
    );
    // Index is pre-sorted by blockTime DESC; map to Trade and we're done.
    for (const t of history.trades) {
      const mapped = indexedToTrade(t, spotByPlayerId);
      if (mapped) classified.push(mapped);
    }
  } else {
    // Cold-start fallback: fan out to Tenero per-pool as before. Once
    // the indexer has accumulated history this branch never fires.
    const players = await getPlayers();
    const active = players.filter((p) => p.volume24h > 0 || p.trades24h > 0);
    const targets = active.length > 0 ? active : players.slice(0, 20);
    const fns = targets.map((p) => () => getTrades(p.id, perPool));
    const all = await chunked(fns, 4);
    classified = all.flat().sort((a, b) => b.timestamp - a.timestamp);
  }

  const cutoff = Date.now() - 24 * 3600 * 1000;
  // Track swap-in and swap-out volumes separately, then take the larger
  // of the two as the canonical "swap volume" — every swap emits one
  // of each leg, so summing both would double-count.
  let swapInUsd = 0, swapOutUsd = 0;
  let swapInCount = 0, swapOutCount = 0;
  let buyUsd = 0, sellUsd = 0, buyCount = 0, sellCount = 0;

  // Track distinct wallets per flow category for "unique buyers /
  // sellers / swappers" tiles.
  const buyers = new Set<string>();
  const sellers = new Set<string>();
  const swappers = new Set<string>();
  const allActive = new Set<string>();

  for (const t of classified) {
    if (t.timestamp < cutoff) continue;
    const w = t.wallet?.toLowerCase();
    if (w) allActive.add(w);
    switch (t.flow) {
      case "buy":
        buyUsd += t.totalUsd; buyCount++;
        if (w) buyers.add(w);
        break;
      case "sell":
        sellUsd += t.totalUsd; sellCount++;
        if (w) sellers.add(w);
        break;
      case "swap-in":
        swapInUsd += t.totalUsd; swapInCount++;
        if (w) swappers.add(w);
        break;
      case "swap-out":
        swapOutUsd += t.totalUsd; swapOutCount++;
        if (w) swappers.add(w);
        break;
    }
  }
  const swapUsd = Math.max(swapInUsd, swapOutUsd);
  const swapCount = Math.max(swapInCount, swapOutCount);

  const buyFeesUsd  = +(buyUsd  * FEE_RATE_BUY).toFixed(2);
  const sellFeesUsd = +(sellUsd * FEE_RATE_SELL).toFixed(2);
  const swapFeesUsd = +(swapUsd * FEE_RATE_SWAP).toFixed(2);

  const flow: FlowRollup = {
    buyUsd, sellUsd, swapUsd,
    buyCount, sellCount, swapCount,
    uniqueBuyers: buyers.size,
    uniqueSellers: sellers.size,
    uniqueSwappers: swappers.size,
    uniqueWallets24h: allActive.size,
    netGoldFlowUsd: buyUsd - sellUsd,
    buyFeesUsd, sellFeesUsd, swapFeesUsd,
    totalFeesUsd: +(buyFeesUsd + sellFeesUsd + swapFeesUsd).toFixed(2),
  };
  return { trades: classified, flow };
}

export async function getRecentTradesGlobal(limit = 50): Promise<Trade[]> {
  const { trades } = await getNflTradesAndFlow(8);
  return trades.slice(0, limit);
}

export async function getNflFlowRollup(): Promise<FlowRollup> {
  const { flow } = await getNflTradesAndFlow(50);
  return flow;
}

// Combined fetch — call this when the page needs both the trade feed
// and the flow rollup, so the underlying API calls are deduped.
//
// We used to pair swap legs by tx_id and drop orphans, but the upstream
// only returns the "received" leg of a player↔player swap in the token's
// /trades endpoint — the corresponding swap-out leg never appears in the
// other pool's feed. The pairing filter therefore stripped every swap,
// which is why visibly-recent Telegram-announced swaps were missing from
// the live feed. We now keep single-leg swaps as-is.
export async function getNflTradeFeedAndFlow(perPool = 100, feedLimit = 50): Promise<{
  trades: Trade[];
  flow: FlowRollup;
}> {
  const { trades, flow } = await getNflTradesAndFlow(perPool);
  return { trades: trades.slice(0, feedLimit), flow };
}

// Distinct user wallets holding ≥1 NFL share. Reads from the indexer
// snapshot at `.gridiron-cache/unique-holders.json` — populated by
// /api/holders/refresh on a cron. If the snapshot is empty (cold
// start, never run), falls back to a quick top-50-per-pool sample
// that's a conservative lower bound.
export interface UniqueHolderCount {
  count: number;
  largestPoolHolderCount: number;
  pools: number;
  source: "indexer" | "fallback-sample";
  ageMs: number | null;        // how stale the indexer snapshot is, ms
  fullScan: boolean;           // true if last indexer run paginated to convergence on every pool
}

const HOLDERS_SAMPLE_LIMIT = 50;

export async function getUniqueNflHolderCount(): Promise<UniqueHolderCount> {
  const { readLatestHolderCount } = await import("./holder-indexer");
  const snap = await readLatestHolderCount();
  if (snap) {
    return {
      count: snap.count,
      largestPoolHolderCount: snap.largestPoolHolderCount,
      pools: snap.pools,
      source: "indexer",
      ageMs: Date.now() - snap.ts,
      fullScan: snap.fullScan,
    };
  }

  // Fallback while no snapshot exists yet — single sweep of top-50.
  const fns = ROSTER.map((p) => async () => {
    try {
      const data = await tget<ListResponse<TeneroHolderRow>>(
        `/tokens/${encodeURIComponent(p.tokenAddress)}/holders?limit=${HOLDERS_SAMPLE_LIMIT}`,
        REVALIDATE.holders,
      );
      return data?.rows ?? [];
    } catch {
      return [] as TeneroHolderRow[];
    }
  });
  const results = await chunked(fns, 4);
  const set = new Set<string>();
  for (const rows of results) {
    for (const h of rows) {
      const addr = h.wallet_address?.toLowerCase();
      if (!addr) continue;
      if (addr === SWAP_ROUTER_LC) continue;
      if (Number(h.balance ?? 0) <= 0) continue;
      set.add(addr);
    }
  }
  const players = await getPlayers();
  const largest = players.reduce((m, p) => (p.holders > m ? p.holders : m), 0);

  return {
    count: set.size,
    largestPoolHolderCount: largest,
    pools: ROSTER.length,
    source: "fallback-sample",
    ageMs: null,
    fullScan: false,
  };
}

export async function getHolderHistory(): Promise<{ ts: number; count: number }[]> {
  const { readHolderSnapshot } = await import("./holder-indexer");
  const store = await readHolderSnapshot();
  return store.history;
}

// NFL-only daily volume series for the last `days` days. Sourced from
// the on-chain trade indexer (every NFL TransferSingle event over the
// last 30 days, with USDC amounts attributed via the paired USDC
// Transfer in the same tx). Falls back to summed daily OHLC volumes if
// the indexer hasn't published yet.
export async function getNflDailyVolume(days = 30): Promise<{ t: number; volumeUsd: number }[]> {
  const dayMs = 86_400_000;
  const todayDay = Math.floor(Date.now() / dayMs) * dayMs;
  const buckets = new Map<number, number>();

  const trades = await readTradeHistory();
  if (trades && trades.trades.length > 0) {
    // The indexer records usdAmount = 0 for swap legs because they have
    // no paired USDC Transfer (token-for-token through the pair). Pull
    // each token's current spot so we can value those swap legs at
    // shareAmount × spot — otherwise every swap goes uncounted and the
    // chart systematically under-represents reality.
    //
    // For a buy/sell tx the indexer already has the right USD value
    // from the matched USDC Transfer; use it directly. Swaps emit two
    // legs per tx (one swap-out + one swap-in) — dedupe on txId so we
    // only count one leg's value, never both.
    const players = await getPlayers();
    const spotBySuffix = new Map<string, number>();
    for (const p of players) {
      const roster = ROSTER_BY_ID.get(p.id);
      if (roster) spotBySuffix.set(roster.tokenIdSuffix, p.priceUsd);
    }
    const seenSwapTx = new Set<string>();
    for (const t of trades.trades) {
      let usd = t.usdAmount;
      if (t.side === "swap-in" || t.side === "swap-out") {
        if (seenSwapTx.has(t.txId)) continue;
        seenSwapTx.add(t.txId);
        if (usd <= 0) {
          const spot = spotBySuffix.get(t.tokenIdSuffix) ?? 0;
          usd = t.shareAmount * spot;
        }
      }
      if (usd <= 0) continue;
      const day = Math.floor(t.blockTime / dayMs) * dayMs;
      buckets.set(day, (buckets.get(day) ?? 0) + usd);
    }
  } else {
    // Fallback path: sum daily OHLC volumes per active player. Used
    // before the indexer accumulates trades.
    const players = await getPlayers();
    const active = players.filter((p) => p.volume24h > 0 || p.trades24h > 0);
    const targets = active.length > 0 ? active : players.slice(0, 20);
    const fns = targets.map((p) => () => getPriceSeries(p.id, "ALL"));
    const seriesList = await chunked(fns, 8);
    for (const series of seriesList) {
      for (const pt of series) {
        const day = Math.floor(pt.t / dayMs) * dayMs;
        buckets.set(day, (buckets.get(day) ?? 0) + (pt.volume || 0));
      }
    }
  }

  const out: { t: number; volumeUsd: number }[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const day = todayDay - i * dayMs;
    out.push({ t: day, volumeUsd: Math.round(buckets.get(day) ?? 0) });
  }
  return out;
}

// ---------- Hot players (On Fire page) ----------

export interface HotPlayerRow extends PlayerSummary {
  // Rolling volume windows in USD. 24h and 7d come straight from the
  // upstream `/tokens` metrics. 6h is computed from hourly OHLC bars
  // because the upstream doesn't expose that exact window.
  volume6h: number;
  // Momentum ratio: (24h volume × 7) ÷ 7d volume. >1 means today is
  // hotter than the player's weekly average → trending up. We use the
  // 24h/7d windows (rather than 6h/24h) because the upstream's short
  // windows collapse to $0 across the entire roster during offseason
  // quiet hours, which would leave heat empty for everyone. 24h/7d
  // always has data when a player has traded in the past week.
  heat: number;
}

// Fetch a single OHLC window directly. Mirrors `getPriceSeries` but lets
// callers pick an arbitrary period/limit so we can target the exact
// volume windows the On Fire page needs without bending the public
// Timeframe enum.
async function fetchOhlcBars(
  tokenAddress: string,
  period: string,
  limit: number,
): Promise<TeneroOhlcRow[]> {
  const path = `/tokens/${encodeURIComponent(tokenAddress)}/ohlc?period=${period}&type=token&limit=${limit}`;
  try {
    const data = await tget<TeneroOhlcRow[]>(path, REVALIDATE.ohlc);
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

/**
 * Build the On Fire leaderboard. Volume windows:
 *   - 6h  → sum of hourly OHLC bars whose timestamp falls in the last 6h
 *   - 24h → upstream `metrics.volume_1d_usd` (free, already on PlayerSummary)
 *   - 7d  → upstream `metrics.volume_7d_usd` (free)
 *
 * One OHLC fetch per active player, cached by Next.js for 5min via
 * REVALIDATE.ohlc, so the first render is the only slow one — after
 * that the page is essentially free.
 */
export async function getNflHotPlayers(): Promise<HotPlayerRow[]> {
  const players = await getPlayers();

  // Skip the OHLC fetches for players with zero recent activity — saves
  // ~half the API calls in the offseason without changing the leaderboard
  // (a cold player would rank last anyway).
  const active = players.filter((p) => p.volume24h > 0 || p.volume7d > 0);

  // CRITICAL: the upstream's OHLC endpoint returns the most-recent N bars
  // that had ACTIVITY — not the last N chronological hours. For sparse
  // tokens those bars can stretch back days, so summing the raw response
  // inflates short windows enormously. We request a generous limit, then
  // filter to the actual rolling 6h window via timestamp.
  const nowSec = Math.floor(Date.now() / 1000);
  const cutoff6h = nowSec - 6 * 3600;

  const fns = active.map((p) => async () => {
    const roster = ROSTER_BY_ID.get(p.id);
    if (!roster) return { id: p.id, volume6h: 0 };
    // 48 hourly bars-with-activity is plenty to cover the last 6h even
    // on the busiest player — and lets the timestamp filter do its job
    // when bars are sparse.
    const hourly = await fetchOhlcBars(roster.tokenAddress, "1h", 48);
    const volume6h = hourly.reduce(
      (a, b) => (Number(b.time ?? 0) >= cutoff6h ? a + Number(b.volume ?? 0) : a),
      0,
    );
    return { id: p.id, volume6h };
  });

  // Concurrency 8 — single fetch per player, plenty of headroom under
  // the upstream's 100/min budget.
  const results = await chunked(fns, 8);
  const byId = new Map(results.map((r) => [r.id, r]));

  return players.map((p) => {
    const r = byId.get(p.id);
    const volume6h = r?.volume6h ?? 0;
    // Heat compares today's volume to the player's weekly average so it
    // stays meaningful even when nothing has traded in the last 6h.
    const heat = p.volume7d > 0 ? (p.volume24h * 7) / p.volume7d : 0;
    return { ...p, volume6h, heat };
  });
}

// Paginate the holder list up to a generous cap so the breakdown
// buckets reflect the full population (not just the top 50). Tenero
// returns a `next` cursor when more rows are available.
async function fetchAllHolders(tokenAddress: string, maxPages = 14): Promise<TeneroHolderRow[]> {
  const out: TeneroHolderRow[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < maxPages; page++) {
    try {
      const path: string = `/tokens/${encodeURIComponent(tokenAddress)}/holders?limit=50` +
        (cursor ? `&cursor=${encodeURIComponent(cursor)}` : "");
      // Holder lists change slowly — use the long REVALIDATE.holders TTL
      // (30 min) instead of the 30s detail TTL. Without this, every
      // player-page render fired up to 14 sequential paginated requests.
      const data: ListResponse<TeneroHolderRow> | null = await tget<ListResponse<TeneroHolderRow>>(
        path,
        REVALIDATE.holders,
      );
      const rows = data?.rows ?? [];
      out.push(...rows);
      cursor = data?.next ?? null;
      if (!cursor || rows.length === 0) break;
    } catch {
      break;
    }
  }
  return out;
}

export async function getHolders(id: string): Promise<HolderBucket[]> {
  const player = ROSTER_BY_ID.get(id);
  if (!player) return [];
  // On-chain holder index first (Tenero's holder endpoint went dark in
  // Dec 2026); Tenero only if the index is missing this player.
  const { readTokenHolders } = await import("./token-holders");
  const indexed = (await readTokenHolders())?.tokens[player.tokenIdSuffix];
  let balances: number[];
  if (indexed) {
    balances = indexed.balances;
  } else {
    const rows = await fetchAllHolders(player.tokenAddress);
    balances = rows
      .filter((r) => r.wallet_address?.toLowerCase() !== SWAP_ROUTER_LC)
      .map((r) => Number(r.balance ?? 0))
      .filter((n) => Number.isFinite(n) && n > 0)
      .sort((a, b) => b - a);
  }
  if (balances.length === 0) return [];
  const total = balances.reduce((a, b) => a + b, 0) || 1;

  const buckets: HolderBucket[] = [
    { label: "Whales (>1%)",     count: 0, share: 0 },
    { label: "Large (0.1–1%)",   count: 0, share: 0 },
    { label: "Mid (0.01–0.1%)",  count: 0, share: 0 },
    { label: "Small (<0.01%)",   count: 0, share: 0 },
  ];
  for (const b of balances) {
    const pct = (b / total) * 100;
    if (pct > 1)         { buckets[0].count++; buckets[0].share += pct; }
    else if (pct > 0.1)  { buckets[1].count++; buckets[1].share += pct; }
    else if (pct > 0.01) { buckets[2].count++; buckets[2].share += pct; }
    else                 { buckets[3].count++; buckets[3].share += pct; }
  }
  for (const b of buckets) b.share = +b.share.toFixed(2);
  return buckets;
}

// Top N holders for the player detail page's "Largest Holders" table.
// Excludes the AMM router. Each row carries the share % of circulating
// supply so the table can render a bar without re-summing.
export interface TopHolder {
  address: string;
  balance: number;
  sharePct: number;
  startHoldingAt: number;
  lastActiveAt: number;
}
export async function getTopHolders(id: string, limit = 25): Promise<TopHolder[]> {
  const player = ROSTER_BY_ID.get(id);
  if (!player) return [];
  const { readTokenHolders } = await import("./token-holders");
  const indexed = (await readTokenHolders())?.tokens[player.tokenIdSuffix];
  if (indexed) {
    const total = indexed.totalHeld || 1;
    return indexed.top.slice(0, limit).map((r) => ({
      address: r.address,
      balance: r.balance,
      startHoldingAt: r.firstHeldAt,
      lastActiveAt: r.lastActiveAt,
      sharePct: +((r.balance / total) * 100).toFixed(3),
    }));
  }
  const rows = await fetchAllHolders(player.tokenAddress);
  const filtered = rows
    .filter((r) => r.wallet_address && r.wallet_address.toLowerCase() !== SWAP_ROUTER_LC)
    .map((r) => ({
      address: r.wallet_address,
      balance: Number(r.balance ?? 0),
      startHoldingAt: Number(r.start_holding_at ?? 0),
      lastActiveAt: Number(r.last_active_at ?? 0),
    }))
    .filter((r) => Number.isFinite(r.balance) && r.balance > 0);
  filtered.sort((a, b) => b.balance - a.balance);
  const total = filtered.reduce((a, r) => a + r.balance, 0) || 1;
  return filtered.slice(0, limit).map((r) => ({
    ...r,
    sharePct: +((r.balance / total) * 100).toFixed(3),
  }));
}

// Cross-pool wallet leaderboard. Aggregates each NFL pool's top
// holders into a global NFL-portfolio-value ranking — no per-wallet
// API calls needed since each holder row already carries balance,
// and we have current price per pool from getPlayers().
//
// Top-K per pool (default 100) trades exhaustiveness for speed;
// the wealthy wallets we care about are by definition in the top
// of every pool they touch, so K=100 captures essentially all of
// them while keeping the upstream call count bounded.
export interface TopNflWallet {
  address: string;
  nflValueUsd: number;
  positions: number;        // distinct NFL pools held
  topPositionPlayerId: string | null;
  topPositionUsd: number;
  firstHeldAt: number;      // earliest startHoldingAt across NFL holdings
  lastActiveAt: number;     // latest lastActiveAt across NFL holdings
  tier: WalletTier;
  funBalance: number;       // raw $FUN token count, decimal-adjusted
  funValueUsd: number;      // funBalance × current $FUN spot price
}
// Module-level memo for the leaderboard. Without this, every cold
// worker instance rebuilds the entire ranking from scratch — ~18k
// Tenero holder fetches (cached at the Next-fetch layer but still
// CPU-aggregated per render) and ~36k on-chain balanceOfBatch reads
// via Multicall for the top-500 refinement. That's the source of
// the "Top Wallets is slow" feedback.
//
// 3 minutes balances freshness against rebuild cost. The leaderboard
// moves slowly (new whales emerge over days, not minutes) so even
// 5-10 min would be safe. Keyed by `${limit}:${perPool}` because the
// function takes parameters; in practice only (500, 250) is used.
const topWalletsCache = new Map<string, { ts: number; promise: Promise<TopNflWallet[]> }>();
const TOP_WALLETS_CACHE_TTL_MS = 3 * 60_000;

export async function getTopNflWallets(limit = 100, perPool = 100): Promise<TopNflWallet[]> {
  const key = `${limit}:${perPool}`;
  const now = Date.now();
  const cached = topWalletsCache.get(key);
  if (cached && now - cached.ts < TOP_WALLETS_CACHE_TTL_MS) {
    return cached.promise;
  }
  // Prefer the cron-precomputed leaderboard if available — that path
  // is near-instant. Falls back to the live aggregation only when the
  // indexer JSON is missing/unreadable (e.g. before the first cron
  // run after deploy, or a transient GitHub raw outage).
  const promise = computeFromIndexerOrLive(limit, perPool).catch((err) => {
    if (topWalletsCache.get(key)?.promise === promise) topWalletsCache.delete(key);
    throw err;
  });
  topWalletsCache.set(key, { ts: now, promise });
  return promise;
}

async function computeFromIndexerOrLive(limit: number, perPool: number): Promise<TopNflWallet[]> {
  const index = await readTopWalletsIndex();
  if (index && index.wallets.length > 0) {
    return computeFromIndex(index, limit);
  }
  return computeTopNflWallets(limit, perPool);
}

// Multiply each indexed wallet's per-token balances by the current
// spot price to derive NFL portfolio value. NFL value is pure CPU
// from the indexer JSON, but $FUN balances are overlaid with a fresh
// multicall read because the indexer's sequential per-wallet RPC
// pattern silently writes 0 on transient failures — and those zeros
// would persist for 10 minutes until the next cron run, showing as
// dashes on the leaderboard even for wallets with significant $FUN.
async function computeFromIndex(index: TopWalletIndex, limit: number): Promise<TopNflWallet[]> {
  const players = await getPlayers();
  const priceBySuffix = new Map<string, number>();
  const playerIdBySuffix = new Map<string, string>();
  for (const p of players) {
    const roster = ROSTER_BY_ID.get(p.id);
    if (!roster) continue;
    priceBySuffix.set(roster.tokenIdSuffix, p.priceUsd);
    playerIdBySuffix.set(roster.tokenIdSuffix, p.id);
  }
  const funInfo = await getFunPriceInfo();
  const funPrice = funInfo.priceUsd;

  const ranked: TopNflWallet[] = [];
  for (const w of index.wallets) {
    let nflValueUsd = 0;
    let topPositionUsd = 0;
    let topPositionPlayerId: string | null = null;
    let positions = 0;
    for (const [suffix, balance] of Object.entries(w.balances)) {
      const price = priceBySuffix.get(suffix);
      if (!price || price <= 0) continue;
      const value = balance * price;
      if (value <= 0) continue;
      nflValueUsd += value;
      positions += 1;
      if (value > topPositionUsd) {
        topPositionUsd = value;
        topPositionPlayerId = playerIdBySuffix.get(suffix) ?? null;
      }
    }
    if (nflValueUsd <= 0) continue;
    // Indexer $FUN values are written as the source of truth here;
    // they get overlaid below with a live multicall read so any
    // wallet the indexer recorded as 0 due to a transient RPC error
    // gets its real balance back without waiting for the next cron.
    const funValueUsd = +(w.funBalance * funPrice).toFixed(2);
    ranked.push({
      address: w.address,
      nflValueUsd: +nflValueUsd.toFixed(2),
      positions,
      topPositionPlayerId,
      topPositionUsd: +topPositionUsd.toFixed(2),
      firstHeldAt: w.firstHeldAt,
      lastActiveAt: w.lastActiveAt,
      tier: tierForValue(nflValueUsd),
      funBalance: w.funBalance,
      funValueUsd,
    });
  }
  ranked.sort((a, b) => b.nflValueUsd - a.nflValueUsd);
  const top = ranked.slice(0, limit);

  // Live $FUN overlay. Multicall is 100 wallets/call → ~5 calls for
  // a 500-row leaderboard. Returns null per-wallet when its call
  // failed, in which case we keep the indexer's value rather than
  // overwriting with 0. Cached at the module level (60s TTL) so the
  // overlay doesn't refire on every render of the page.
  try {
    const funMap = await getOverlaidFunBalances(top.map((w) => w.address));
    for (let i = 0; i < top.length; i++) {
      const lower = top[i].address.toLowerCase();
      const live = funMap.get(lower);
      if (live == null) continue;  // null → multicall failed, keep indexer value
      top[i] = {
        ...top[i],
        funBalance: live,
        funValueUsd: +(live * funPrice).toFixed(2),
      };
    }
  } catch {
    // Overlay failure is non-fatal — fall through with indexer values.
  }

  return top;
}

// Cache the live $FUN overlay for a short window so successive page
// renders within ~1 minute don't re-fire the multicall. Keyed by the
// sorted wallet list to keep cache hits stable across requests.
let funOverlayCache: { ts: number; key: string; map: Map<string, number | null> } | null = null;
const FUN_OVERLAY_TTL_MS = 60_000;

async function getOverlaidFunBalances(
  addresses: string[],
): Promise<Map<string, number | null>> {
  const key = addresses.slice().sort().join(",");
  const now = Date.now();
  if (funOverlayCache && funOverlayCache.key === key && now - funOverlayCache.ts < FUN_OVERLAY_TTL_MS) {
    return funOverlayCache.map;
  }
  const map = await readManyFunBalances(addresses);
  funOverlayCache = { ts: now, key, map };
  return map;
}

async function computeTopNflWallets(limit: number, perPool: number): Promise<TopNflWallet[]> {
  const players = await getPlayers();
  // Pull top-K holders for each pool in parallel (chunked).
  const fns = players.map((p) => async () => {
    const rows = await fetchAllHolders(
      ROSTER_BY_ID.get(p.id)!.tokenAddress,
      Math.ceil(perPool / 50),
    );
    const filtered = rows
      .filter((r) => r.wallet_address && r.wallet_address.toLowerCase() !== SWAP_ROUTER_LC)
      .map((r) => ({
        address: r.wallet_address,
        balance: Number(r.balance ?? 0),
        startHoldingAt: Number(r.start_holding_at ?? 0),
        lastActiveAt: Number(r.last_active_at ?? 0),
      }))
      .filter((r) => Number.isFinite(r.balance) && r.balance > 0);
    filtered.sort((a, b) => b.balance - a.balance);
    return { player: p, rows: filtered.slice(0, perPool) };
  });
  const results = await chunked(fns, 6);

  type Agg = {
    nflValueUsd: number;
    positions: number;
    topPositionPlayerId: string | null;
    topPositionUsd: number;
    firstHeldAt: number;
    lastActiveAt: number;
  };
  const byAddr = new Map<string, Agg>();

  for (const { player, rows } of results) {
    const price = player.priceUsd;
    if (!Number.isFinite(price) || price <= 0) continue;
    for (const r of rows) {
      const addr = r.address.toLowerCase();
      const valueUsd = r.balance * price;
      if (valueUsd <= 0) continue;
      const cur = byAddr.get(addr) ?? {
        nflValueUsd: 0,
        positions: 0,
        topPositionPlayerId: null as string | null,
        topPositionUsd: 0,
        firstHeldAt: 0,
        lastActiveAt: 0,
      };
      cur.nflValueUsd += valueUsd;
      cur.positions += 1;
      if (valueUsd > cur.topPositionUsd) {
        cur.topPositionUsd = valueUsd;
        cur.topPositionPlayerId = player.id;
      }
      if (r.startHoldingAt && (cur.firstHeldAt === 0 || r.startHoldingAt < cur.firstHeldAt)) {
        cur.firstHeldAt = r.startHoldingAt;
      }
      if (r.lastActiveAt > cur.lastActiveAt) cur.lastActiveAt = r.lastActiveAt;
      byAddr.set(addr, cur);
    }
  }

  const aggregated: TopNflWallet[] = Array.from(byAddr.entries())
    .map(([address, v]) => ({
      address,
      nflValueUsd: +v.nflValueUsd.toFixed(2),
      positions: v.positions,
      topPositionPlayerId: v.topPositionPlayerId,
      topPositionUsd: +v.topPositionUsd.toFixed(2),
      firstHeldAt: v.firstHeldAt,
      lastActiveAt: v.lastActiveAt,
      tier: tierForValue(v.nflValueUsd),
      funBalance: 0,    // populated by the bulk $FUN reader below
      funValueUsd: 0,
    }))
    .sort((a, b) => b.nflValueUsd - a.nflValueUsd)
    .slice(0, limit);

  // Refine the top candidates with an on-chain balanceOfBatch read.
  // The aggregation above misses positions where the wallet ranks
  // outside our perPool window (e.g. a wallet sitting at #251 of a
  // pool when perPool=250), which can undercount NFL value by 30%+
  // for diversified holders. The on-chain read is exact and matches
  // what the wallet detail page renders.
  //
  // Bulk-batched via Multicall3 — earlier per-wallet RPC calls were
  // throttled by the public Base RPC and returned null for most
  // wallets, leaving the leaderboard stuck with aggregated estimates.
  const priceByToken = new Map(
    players.map((p) => [ROSTER_BY_ID.get(p.id)!.tokenAddress, p.priceUsd]),
  );
  const addresses = aggregated.map((w) => w.address);

  // NFL balances + $FUN balances + $FUN price all fetched in
  // parallel. $FUN reads are simple ERC-20 balanceOf calls so
  // multicall handles them cleanly (unlike the NFL nested-array
  // path that needs the flat-batch shape).
  const [refinementMap, funMap, funInfo] = await Promise.all([
    readManyWalletsNflBalances(addresses, priceByToken),
    readManyFunBalances(addresses),
    getFunPriceInfo(),
  ]);
  const funPrice = funInfo.priceUsd;

  const refined: TopNflWallet[] = aggregated.map((w) => {
    const lower = w.address.toLowerCase();
    // null = multicall failed; treat as "unknown", keep whatever
    // funBalance the aggregated row already had (currently 0, will
    // be overlaid from the indexer in the index-driven path).
    const funRead = funMap.get(lower);
    const funBalance = funRead == null ? w.funBalance : funRead;
    const funValueUsd = +(funBalance * funPrice).toFixed(2);

    const onchain = refinementMap.get(lower);
    if (onchain == null) {
      // RPC failed for NFL — keep aggregated NFL but still apply
      // refined $FUN.
      return { ...w, funBalance, funValueUsd };
    }
    let nflValueUsd = 0;
    let topPositionUsd = 0;
    let topPositionPlayerId: string | null = null;
    for (const h of onchain) {
      nflValueUsd += h.balanceValueUsd;
      if (h.balanceValueUsd > topPositionUsd) {
        topPositionUsd = h.balanceValueUsd;
        const player = ROSTER.find((r) => r.tokenAddress === h.tokenAddress);
        topPositionPlayerId = player?.id ?? null;
      }
    }
    return {
      ...w,
      nflValueUsd: +nflValueUsd.toFixed(2),
      positions: onchain.length,
      topPositionPlayerId: topPositionPlayerId ?? w.topPositionPlayerId,
      topPositionUsd: +topPositionUsd.toFixed(2),
      tier: tierForValue(nflValueUsd),
      funBalance,
      funValueUsd,
    };
  });

  // Re-sort after refinement so the leaderboard order reflects the
  // exact on-chain values, not the (possibly under-counted)
  // aggregated estimates. Filter out wallets whose refined value
  // came back as 0 — those are stale aggregations for wallets
  // that have since fully exited NFL.
  return refined
    .filter((w) => w.nflValueUsd > 0)
    .sort((a, b) => b.nflValueUsd - a.nflValueUsd);
}

export async function getPoolStats(id: string, player?: PlayerSummary): Promise<PoolStats | null> {
  // Accept an optional pre-fetched summary so callers (the player page)
  // don't trigger a second full getPlayer pipeline — that was firing
  // duplicate Tenero/RPC work on every render.
  const p = player ?? (await getPlayer(id));
  if (!p) return null;
  const fees24h = Math.round(p.volume24h * POOL_FEE_RATE);
  const apr = p.tvl > 0 ? +(((fees24h * 365) / p.tvl) * 100).toFixed(2) : 0;
  return {
    playerId: id,
    tvl: p.tvl,
    feeTier: POOL_FEE_RATE * 100,
    volume24h: p.volume24h,
    fees24h,
    apr,
    depthBuy: Math.round(p.tvl * 0.5),
    depthSell: Math.round(p.tvl * 0.5),
  };
}

// Module-level memo. getMarketOverview is heavy: getPlayers + the
// 30-day market-cap series reconstruction (sample 240 timestamps ×
// walk trades backward across 72 tokens). The mcap series in
// particular is pure CPU work that we don't want to repeat on every
// concurrent Suspense child that needs `overview`. 30s aligns with
// the playersCache TTL.
let marketOverviewCache: { ts: number; promise: Promise<MarketOverview> } | null = null;
const MARKET_OVERVIEW_CACHE_TTL_MS = 30_000;

export async function getMarketOverview(): Promise<MarketOverview> {
  const now = Date.now();
  if (marketOverviewCache && now - marketOverviewCache.ts < MARKET_OVERVIEW_CACHE_TTL_MS) {
    return marketOverviewCache.promise;
  }
  const promise = computeMarketOverview().catch((err) => {
    if (marketOverviewCache?.promise === promise) marketOverviewCache = null;
    throw err;
  });
  marketOverviewCache = { ts: now, promise };
  return promise;
}

async function computeMarketOverview(): Promise<MarketOverview> {
  const [players, fun] = await Promise.all([getPlayers(), getFunPriceInfo()]);

  const totalMarketCap = players.reduce((a, p) => a + p.marketCap, 0);
  const totalVolume24h = players.reduce((a, p) => a + p.volume24h, 0);
  const totalTrades24h = players.reduce((a, p) => a + p.trades24h, 0);
  const totalHolders   = players.reduce((a, p) => a + p.holders, 0);
  const totalTvl       = players.reduce((a, p) => a + p.tvl, 0);

  // Weighted 24h market-cap change, derived from each player's price change
  // weighted by current marketCap.
  const totalWeight = players.reduce((a, p) => a + p.marketCap, 0) || 1;
  const marketCapChange24h = +(
    players.reduce((a, p) => a + p.change24h * (p.marketCap / totalWeight), 0)
  ).toFixed(2);

  const HOUR_MS = 3600 * 1000;
  const now = Date.now();

  // Build the market-cap timeline directly from the price-snapshot
  // history. Each snapshot has on-chain mid spot AND circulating
  // supply per token, so total mcap at that snapshot's timestamp is
  // just Σ(prices[i] × supplies[i]).
  //
  // We previously reconstructed this from the trade indexer, but that
  // had two unfixable issues:
  //   1. The "implied price" (usdAmount / shareAmount) is the AVG
  //      execution price including fee + slippage — buys came out
  //      ~3% above the post-trade mid spot, sells ~3% below.
  //   2. Swap legs have usdAmount = 0, so the reconstructed step
  //      had price = 0, dropping the token's contribution to $0 at
  //      every swap timestamp — visible as sharp dips in the chart.
  //
  // The price-snapshot has neither issue: it stores the actual on-
  // chain mid spot (USDC reserve / pair shares) and the actual
  // circulating supply at each snapshot. Chart is as clean as the
  // snapshot cron's resolution (every 15 min).
  const [priceHistoryForChart, tradeStoreForChart] = await Promise.all([
    readPriceHistory(),
    readTradeHistory(),
  ]);
  const tradesByTokenForChart = buildTradesByTokenIndex(tradeStoreForChart?.trades ?? []);
  const marketCapSeries = buildMarketCapSeriesFromSnapshots(
    priceHistoryForChart,
    players,
    totalMarketCap,
    tradesByTokenForChart,
  );

  // 24h volume chart: split totalVolume24h across hourly buckets weighted by
  // each player's actual `volume_1d_usd` distribution (best we can do
  // without the time-binned global endpoint).
  const volumeSeries: PricePoint[] = Array.from({ length: 24 }, (_, i) => ({
    t: now - (23 - i) * HOUR_MS,
    price: 0,
    volume: Math.round(totalVolume24h / 24),
  }));

  return {
    totalMarketCap,
    marketCapChange24h,
    totalVolume24h,
    volumeChange24h: 0, // not exposed by the API in a single roll-up
    totalTrades24h,
    activeWallets24h: Math.round(totalHolders * 0.18),
    totalHolders,
    totalTvl,
    listedPlayers: ROSTER.length,
    marketCapSeries,
    volumeSeries,
    funPriceUsd: fun.priceUsd,
    funChange24h: fun.change24h,
  };
}

// ---------- Market stats (daily 90-day series) ----------

interface TeneroMarketStatRow {
  period: string;
  volume_usd: number;
  buy_volume_usd: number;
  sell_volume_usd: number;
  netflow_usd: number;
  unique_traders: number;
  unique_buyers: number;
  unique_sellers: number;
  unique_pools: number;
}

export async function getMarketStats(): Promise<MarketStatRow[]> {
  try {
    const data = await tget<TeneroMarketStatRow[]>("/market/stats", REVALIDATE.list);
    if (!Array.isArray(data)) return [];
    return data
      .map((d) => ({
        date: d.period,
        t: Date.parse(`${d.period}T00:00:00Z`),
        volumeUsd: Number(d.volume_usd ?? 0),
        buyVolumeUsd: Number(d.buy_volume_usd ?? 0),
        sellVolumeUsd: Number(d.sell_volume_usd ?? 0),
        netflowUsd: Number(d.netflow_usd ?? 0),
        uniqueTraders: Number(d.unique_traders ?? 0),
        uniqueBuyers: Number(d.unique_buyers ?? 0),
        uniqueSellers: Number(d.unique_sellers ?? 0),
        uniquePools: Number(d.unique_pools ?? 0),
      }))
      .sort((a, b) => a.t - b.t);
  } catch {
    return [];
  }
}

const WINDOW_DAYS: Record<WindowKey, number> = { "24h": 1, "7d": 7, "30d": 30 };

// Build a rollup over a recent window plus the immediately prior window of
// the same length, so the UI can show period-over-period comparisons.
export function rollupWindow(rows: MarketStatRow[], key: WindowKey): WindowStats {
  const days = WINDOW_DAYS[key];
  const sorted = rows.slice().sort((a, b) => b.t - a.t);
  const recent = sorted.slice(0, days);
  const prior = sorted.slice(days, days * 2);
  const sum = (xs: MarketStatRow[], pick: (r: MarketStatRow) => number) =>
    xs.reduce((a, r) => a + pick(r), 0);
  const uniqueTraders = (xs: MarketStatRow[]) => {
    // Approximation: average daily uniques over the window. Tenero doesn't
    // expose a true distinct-wallet rollup across multiple days.
    if (xs.length === 0) return 0;
    return Math.round(xs.reduce((a, r) => a + r.uniqueTraders, 0) / xs.length);
  };
  return {
    volumeUsd: sum(recent, (r) => r.volumeUsd),
    buyVolumeUsd: sum(recent, (r) => r.buyVolumeUsd),
    sellVolumeUsd: sum(recent, (r) => r.sellVolumeUsd),
    netflowUsd: sum(recent, (r) => r.netflowUsd),
    uniqueTraders: uniqueTraders(recent),
    prevVolumeUsd: sum(prior, (r) => r.volumeUsd),
    prevUniqueTraders: uniqueTraders(prior),
    prevNetflowUsd: sum(prior, (r) => r.netflowUsd),
  };
}

// ---------- Wallet portfolio ----------

interface TeneroHoldingRow {
  token_address: string;
  balance: number | string;
  balance_value_usd: number | string;
  start_holding_at: number;
  last_active_at: number;
  token: {
    address: string;
    symbol: string;
    name: string;
    image_url?: string;
    price_usd: number;
  };
}

const TIER_BREAKS: { min: number; tier: WalletTier }[] = [
  { min: 100_000, tier: "whale" },
  { min: 25_000,  tier: "shark" },
  { min: 5_000,   tier: "dolphin" },
  { min: 500,     tier: "fish" },
  { min: 0,       tier: "shrimp" },
];

export function tierForValue(usd: number): WalletTier {
  for (const b of TIER_BREAKS) if (usd >= b.min) return b.tier;
  return "shrimp";
}

export async function getWalletPortfolio(
  address: string,
  opts: { nflOnly?: boolean } = {},
): Promise<WalletProfile> {
  // Always returns a profile — even on upstream error or empty response —
  // so the wallet page can render a usable empty state instead of 404ing.
  let rows: TeneroHoldingRow[] = [];
  // The upstream `/wallets/.../holdings` endpoint is currently
  // case-sensitive in the opposite direction from most of its API:
  // it only returns rows for the EIP-55 checksummed form of the
  // address — lowercase comes back empty. Other endpoints (and our
  // on-chain reader) accept lowercase fine, so we checksum just for
  // this specific call. If checksumming throws (malformed input), we
  // fall back to whatever the caller passed.
  let queryAddress = address;
  try {
    queryAddress = getAddress(address);
  } catch {
    queryAddress = address;
  }
  // The upstream call is optional: when it fails (it 500s for long
  // stretches) we keep going with no upstream rows, because balances
  // come from the chain below. Only the hold/active timestamps and any
  // Soccer rows the chain read misses are lost.
  try {
    // Upstream rejects limit > 50 with `Request validation failed`. Page
    // through with cursors if a wallet holds more than 50 positions.
    const data = await tget<{ rows: TeneroHoldingRow[]; next: string | null }>(
      `/wallets/${encodeURIComponent(queryAddress)}/holdings?limit=50`,
      REVALIDATE.detail,
    );
    rows = data?.rows ?? [];
    // Tenero's wallet-holdings cursor pagination is flaky (500s
    // mid-stream for many wallets). We have to be resilient here
    // because Soccer holdings come EXCLUSIVELY through this endpoint
    // (NFL gets supplemented on-chain a few lines down, but we have
    // no on-chain enumeration for Soccer tokens). If we gave up on
    // the first failure, a wallet with 50+ Soccer positions would
    // see its portfolio truncated, which is exactly the underrepresentation
    // bug users have been flagging.
    //
    // Retry each cursor up to 3 times with exponential backoff, and
    // raise the page budget from 6 to 20 so wallets with 1000+
    // holdings actually get paged through (Tenero's typical max
    // useful response is ~500–1000 rows per wallet).
    let cursor = data?.next ?? null;
    let safety = 0;
    while (cursor && safety < 20) {
      let attempt = 0;
      let advanced = false;
      while (attempt < 3) {
        try {
          const page: { rows: TeneroHoldingRow[]; next: string | null } = await tget(
            `/wallets/${encodeURIComponent(queryAddress)}/holdings?limit=50&cursor=${encodeURIComponent(cursor!)}`,
            REVALIDATE.detail,
          );
          if (!page?.rows?.length) { cursor = null; advanced = true; break; }
          rows = rows.concat(page.rows);
          cursor = page.next ?? null;
          advanced = true;
          break;
        } catch {
          attempt++;
          if (attempt < 3) await new Promise((r) => setTimeout(r, 400 * attempt));
        }
      }
      if (!advanced) break; // 3 attempts on this cursor all failed — give up
      safety++;
    }
  } catch {
    rows = [];
  }

  try {
    if (opts.nflOnly) {
      const wanted = new Set(ROSTER.map((p) => p.tokenAddress));
      rows = rows.filter((r) => wanted.has(r.token_address));
    }
    const upstreamHoldings: WalletHolding[] = rows.map((r) => ({
      tokenAddress: r.token_address,
      symbol: r.token?.symbol ?? "",
      name: r.token?.name ?? "",
      imageUrl: r.token?.image_url,
      priceUsd: Number(r.token?.price_usd ?? 0),
      balance: Number(r.balance ?? 0),
      balanceValueUsd: Number(r.balance_value_usd ?? 0),
      startHoldingAt: Number(r.start_holding_at ?? 0),
      lastActiveAt: Number(r.last_active_at ?? 0),
    }));

    // The upstream caps holdings at 50 per page and 500s on cursor
    // follow-ups for many wallets, so a wallet with mixed soccer + NFL
    // positions might never surface its full NFL set. Pull those
    // directly on-chain (one batched RPC call) and merge — replacing
    // the upstream's NFL rows where they exist, supplementing where
    // they don't.
    const players = await getPlayers();
    const priceByToken = new Map(players.map((p) => [
      // ROSTER addresses are checksum-cased; players[i] uses player.id
      // and we need the canonical contract:tokenId form.
      ROSTER.find((r) => r.id === p.id)!.tokenAddress,
      p.priceUsd,
    ]));

    // Read BOTH NFL and Soccer balances on-chain in parallel. The
    // upstream /wallets/.../holdings endpoint is unreliable: it
    // returns 0 rows for many wallets even when they clearly hold
    // positions (we hit this on 0xeacbba9a..., among others). The
    // on-chain paths bypass that gap entirely.
    //
    // Soccer's token universe is dynamic (no fixed roster), so we
    // first enumerate it via Tenero's /tokens list (cached 1h), then
    // hand the list to readWalletSoccerBalances for a single batched
    // eth_call against SOCCERFUN_CONTRACT.
    const soccerUniverse = await getSoccerTokenUniverse().catch(() => []);
    const [onchainNfl, onchainSoccer] = await Promise.all([
      readWalletNflBalances(address, priceByToken),
      readWalletSoccerBalances(address, soccerUniverse),
    ]);

    const upstreamNflRows = upstreamHoldings.filter((h) =>
      ROSTER_BY_TOKEN.has(h.tokenAddress),
    );
    const upstreamNflByToken = new Map(
      upstreamNflRows.map((h) => [h.tokenAddress, h]),
    );

    // Merge NFL: on-chain wins for balance/value (it's the source
    // of truth); upstream contributes start/last-active timestamps.
    // If the on-chain RPC failed entirely (null), fall back to the
    // upstream NFL rows so we don't misrepresent a holder as $0.
    const mergedNfl: WalletHolding[] =
      onchainNfl != null
        ? onchainNfl.map((onchain) => {
            const u = upstreamNflByToken.get(onchain.tokenAddress);
            return {
              ...onchain,
              startHoldingAt: u?.startHoldingAt ?? 0,
              lastActiveAt: u?.lastActiveAt ?? onchain.lastActiveAt,
            };
          })
        : upstreamNflRows;

    // Soccer: same merge pattern. On-chain is canonical; upstream
    // provides timestamps where present. If on-chain failed, fall
    // back to whatever Tenero returned (likely incomplete, but
    // better than nothing).
    const upstreamSoccerRows = upstreamHoldings.filter(
      (h) => !ROSTER_BY_TOKEN.has(h.tokenAddress),
    );
    const upstreamSoccerByToken = new Map(
      upstreamSoccerRows.map((h) => [h.tokenAddress, h]),
    );
    const mergedSoccer: WalletHolding[] =
      onchainSoccer != null
        ? onchainSoccer.map((onchain) => {
            const u = upstreamSoccerByToken.get(onchain.tokenAddress);
            return {
              ...onchain,
              startHoldingAt: u?.startHoldingAt ?? 0,
              lastActiveAt: u?.lastActiveAt ?? onchain.lastActiveAt,
            };
          })
        : upstreamSoccerRows;

    const holdings: WalletHolding[] = [...mergedNfl, ...mergedSoccer];
    holdings.sort((a, b) => b.balanceValueUsd - a.balanceValueUsd);

    const totalValueUsd = holdings.reduce((a, h) => a + h.balanceValueUsd, 0);
    const firstSeenAt = holdings.reduce(
      (m, h) => (h.startHoldingAt && (!m || h.startHoldingAt < m) ? h.startHoldingAt : m),
      0,
    );
    const lastActiveAt = holdings.reduce(
      (m, h) => (h.lastActiveAt > m ? h.lastActiveAt : m),
      0,
    );
    const isNew = firstSeenAt > 0 && Date.now() - firstSeenAt < 7 * 24 * 3600 * 1000;

    return {
      address,
      totalValueUsd,
      holdingsCount: holdings.length,
      tier: tierForValue(totalValueUsd),
      isNew,
      firstSeenAt,
      lastActiveAt,
      holdings,
    };
  } catch {
    // Price or chain reads failed too: return an empty profile so the
    // page can still render.
    return {
      address,
      totalValueUsd: 0,
      holdingsCount: 0,
      tier: tierForValue(0),
      isNew: false,
      firstSeenAt: 0,
      lastActiveAt: 0,
      holdings: [],
    };
  }
}

// Per-wallet trades over a window. Used to compute "NFL vs other" flow
// rotation on the wallet portfolio page — what's actually moving in and
// out of NFL holdings, classified by base token contract.
export interface WalletDailyFlow {
  t: number;            // unix ms (start of UTC day)
  nflInUsd: number;     // USD value of NFL shares the wallet acquired that day
  nflOutUsd: number;    // USD value of NFL shares the wallet released that day
  otherInUsd: number;
  otherOutUsd: number;
}

export interface WalletFlowSummary {
  windowDays: number;
  nflNetUsd: number;          // net USD shift INTO NFL holdings
  otherNetUsd: number;        // net USD shift INTO non-NFL (soccer / etc.)
  nflInUsd: number;
  nflOutUsd: number;
  otherInUsd: number;
  otherOutUsd: number;
  daily: WalletDailyFlow[];
  totalTrades: number;
  rotationDirection: "into-nfl" | "out-of-nfl" | "neutral";
  // False when the Soccer/other side couldn't be fetched (Tenero down).
  // The NFL side comes from our own on-chain index and is always
  // available, so the chart can still render NFL flow and note that the
  // Soccer half is temporarily unavailable rather than showing $0.
  otherDataAvailable: boolean;
}

const NFL_CONTRACT_PREFIX = `${FOOTBALLFUN_CONTRACT.toLowerCase()}:`;

function isNflTokenAddress(addr: string | null | undefined): boolean {
  if (!addr) return false;
  return addr.toLowerCase().startsWith(NFL_CONTRACT_PREFIX);
}

interface TeneroWalletTradeRow {
  tx_id: string;
  event_type: "buy" | "sell" | string;
  maker: string;
  recipient: string;
  base_token_address: string;
  quote_token_address: string;
  base_token_amount?: string | number;
  amount_usd: number;
  price_usd?: number;
  block_time: number;
  base_token?: {
    address: string;
    symbol: string;
    name: string;
    image_url?: string;
  };
}

/**
 * Recent trade feed for a single wallet. Reads from our own event-log
 * index (NFL-only). Falls back to the Tenero /wallets/.../trades
 * endpoint for backward compatibility — but note the index covers
 * ONLY NFL trades, so a wallet's Soccer/other activity won't appear
 * unless the fallback is used.
 */
export async function getWalletTrades(
  address: string,
  limit = 30,
): Promise<WalletTradeRow[]> {
  const target = address.toLowerCase();

  // Primary: our own event-log index, NFL-only.
  const history = await readTradeHistory();
  if (history && history.trades.length > 0) {
    const out: WalletTradeRow[] = [];
    for (const t of history.trades) {
      if (t.wallet !== target) continue;
      const tokenAddress = `${FOOTBALLFUN_CONTRACT}:${t.tokenIdSuffix}`;
      const rosterPlayer = ROSTER_BY_TOKEN.get(tokenAddress);
      if (!rosterPlayer) continue;
      const side: "buy" | "sell" =
        t.side === "buy" || t.side === "swap-in" ? "buy" : "sell";
      const priceUsd = t.shareAmount > 0 && t.usdAmount > 0
        ? t.usdAmount / t.shareAmount
        : 0;
      out.push({
        // logIndex is unique per event within a tx, so swap legs
        // (same txId, same block time) get distinct uids.
        uid: `${t.txId}-${t.logIndex}`,
        txId: t.txId,
        timestamp: t.blockTime,
        side,
        isNfl: true,
        symbol: rosterPlayer.symbol,
        name: rosterPlayer.displayName,
        imageUrl: undefined,
        playerId: rosterPlayer.id,
        position: rosterPlayer.position,
        team: rosterPlayer.team,
        baseAmount: t.shareAmount,
        priceUsd,
        amountUsd: t.usdAmount,
      });
      if (out.length >= limit) break;
    }
    if (out.length > 0) return out;
  }

  // Fallback to Tenero — same case-sensitivity workaround as before.
  let queryAddress = address;
  try {
    queryAddress = getAddress(address);
  } catch {
    queryAddress = address;
  }

  let rows: TeneroWalletTradeRow[] = [];
  try {
    const data = await tget<{ rows: TeneroWalletTradeRow[]; next: string | null }>(
      `/wallets/${encodeURIComponent(queryAddress)}/trades?limit=${limit}`,
      REVALIDATE.wallet,
    );
    rows = data?.rows ?? [];
  } catch {
    return [];
  }

  return rows.map((r, i) => {
    const isNfl = isNflTokenAddress(r.base_token_address);
    const rosterPlayer = isNfl ? ROSTER_BY_TOKEN.get(r.base_token_address) : undefined;
    const side: "buy" | "sell" = r.event_type === "sell" ? "sell" : "buy";
    return {
      // Tenero rows carry no per-event index; the two legs of a swap
      // differ by base token, and the row index guarantees uniqueness
      // even in the rare same-token-twice-per-tx case.
      uid: `${r.tx_id}-${r.base_token_address}-${i}`,
      txId: r.tx_id,
      timestamp: Number(r.block_time ?? 0),
      side,
      isNfl,
      symbol: r.base_token?.symbol ?? "",
      name: r.base_token?.name ?? rosterPlayer?.displayName ?? "",
      imageUrl: r.base_token?.image_url,
      playerId: rosterPlayer?.id,
      position: rosterPlayer?.position,
      team: rosterPlayer?.team,
      baseAmount: Number(r.base_token_amount ?? 0),
      priceUsd: Number(r.price_usd ?? 0),
      amountUsd: Number(r.amount_usd ?? 0),
    };
  });
}

type RotationDirection = "into-nfl" | "out-of-nfl" | "neutral";

// Shared rotation classifier so the wallet-page flow chart badge
// (getWalletFlow) and the trade-feed icon (getWalletRotationQuick)
// never disagree for the same wallet. Two ways to qualify:
//   1. Cross-sport rotation — net NFL and net non-NFL both clear $25
//      and point opposite ways (bought NFL, sold soccer, or vice
//      versa). The strict, original meaning.
//   2. Standalone NFL move — |net NFL| ≥ $50 on its own. Covers the
//      case where soccer data is unavailable (Tenero down) or the
//      wallet simply accumulated/dumped NFL with fresh USDC. The
//      badge tooltip says "net inflow", which this matches.
function classifyRotation(nflNetUsd: number, otherNetUsd: number): RotationDirection {
  if (Math.abs(nflNetUsd) >= 25 && Math.abs(otherNetUsd) >= 25) {
    if (nflNetUsd > 0 && otherNetUsd < 0) return "into-nfl";
    if (nflNetUsd < 0 && otherNetUsd > 0) return "out-of-nfl";
  }
  if (Math.abs(nflNetUsd) >= 50) return nflNetUsd > 0 ? "into-nfl" : "out-of-nfl";
  return "neutral";
}

export async function getWalletFlow(address: string, windowDays = 7): Promise<WalletFlowSummary> {
  const cutoff = Date.now() - windowDays * 24 * 3600 * 1000;
  const dayMs = 24 * 3600 * 1000;
  const todayDay = Math.floor(Date.now() / dayMs) * dayMs;

  // Same case-sensitivity quirk as /wallets/.../holdings — the upstream
  // returns empty rows for lowercase addresses and full results for the
  // EIP-55 checksummed form. Convert just for this call.
  let queryAddress = address;
  try {
    queryAddress = getAddress(address);
  } catch {
    queryAddress = address;
  }

  const buckets = new Map<number, WalletDailyFlow>();
  const bucketFor = (blockTime: number): WalletDailyFlow => {
    const day = Math.floor(blockTime / dayMs) * dayMs;
    let bucket = buckets.get(day);
    if (!bucket) {
      bucket = { t: day, nflInUsd: 0, nflOutUsd: 0, otherInUsd: 0, otherOutUsd: 0 };
      buckets.set(day, bucket);
    }
    return bucket;
  };
  let nflInUsd = 0, nflOutUsd = 0, otherInUsd = 0, otherOutUsd = 0;
  let totalTrades = 0;

  // ---- NFL side: our own on-chain trade index (robust) ----
  // getWalletFlow used to read the ENTIRE chart from Tenero's
  // /wallets/.../trades. That made it a single point of failure — when
  // Tenero went down (as on 2026-07-19) the whole chart went to $0.
  // The NFL half is derivable from our own event-log index, which is
  // on-chain-sourced and independent of Tenero, so seed it from there
  // and it always works. side buy/swap-in → into NFL, sell/swap-out →
  // out of NFL. (An intra-NFL player↔player swap records both a
  // swap-in and a swap-out leg, so it nets ~0 — correct: it doesn't
  // change total NFL exposure.)
  const target2 = address.toLowerCase();
  const history = await readTradeHistory();
  if (history) {
    for (const t of history.trades) {
      if (t.wallet !== target2) continue;
      if (t.blockTime < cutoff) continue;
      totalTrades++;
      const bucket = bucketFor(t.blockTime);
      const usd = Number(t.usdAmount ?? 0);
      if (t.side === "buy" || t.side === "swap-in") {
        bucket.nflInUsd += usd; nflInUsd += usd;
      } else {
        bucket.nflOutUsd += usd; nflOutUsd += usd;
      }
    }
  }

  // ---- Soccer/other side: Tenero (only source we have) ----
  // Count ONLY non-NFL rows here — NFL is already covered by the index
  // above, so counting Tenero's NFL rows too would double-count. When
  // Tenero is down, otherDataAvailable stays false and the chart notes
  // the Soccer half is temporarily unavailable instead of implying $0.
  let otherDataAvailable = false;
  const collected: TeneroWalletTradeRow[] = [];
  let cursor: string | null = null;
  let safety = 0;
  try {
    do {
      const path: string = `/wallets/${encodeURIComponent(queryAddress)}/trades?limit=50` +
        (cursor ? `&cursor=${encodeURIComponent(cursor)}` : "");
      const data = await tget<{ rows: TeneroWalletTradeRow[]; next: string | null }>(
        path, REVALIDATE.wallet,
      );
      otherDataAvailable = true; // a successful response, even if empty
      const rows = data?.rows ?? [];
      for (const r of rows) collected.push(r);
      cursor = data?.next ?? null;
      // Stop once we've gone past the window.
      const oldest = rows[rows.length - 1]?.block_time ?? Number.MAX_SAFE_INTEGER;
      if (oldest < cutoff) break;
      safety++;
    } while (cursor && safety < 12);
  } catch {
    // Tenero down or rate-limited — leave otherDataAvailable false.
  }

  for (const r of collected) {
    if (Number(r.block_time) < cutoff) continue;
    if (isNflTokenAddress(r.base_token_address)) continue; // NFL counted from index
    totalTrades++;
    const usd = Number(r.amount_usd ?? 0);
    const bucket = bucketFor(Number(r.block_time));
    // event_type: "buy" → wallet gained that base token; "sell" → released
    if (r.event_type === "buy") { bucket.otherInUsd += usd; otherInUsd += usd; }
    else                        { bucket.otherOutUsd += usd; otherOutUsd += usd; }
  }

  // Build daily series (filling empty days with zeros) so charts are continuous.
  const daily: WalletDailyFlow[] = [];
  for (let i = windowDays - 1; i >= 0; i--) {
    const day = todayDay - i * dayMs;
    daily.push(buckets.get(day) ?? {
      t: day, nflInUsd: 0, nflOutUsd: 0, otherInUsd: 0, otherOutUsd: 0,
    });
  }

  const nflNetUsd = nflInUsd - nflOutUsd;
  const otherNetUsd = otherInUsd - otherOutUsd;
  const rotationDirection = classifyRotation(nflNetUsd, otherNetUsd);

  return {
    windowDays,
    nflNetUsd, otherNetUsd,
    nflInUsd, nflOutUsd, otherInUsd, otherOutUsd,
    daily,
    totalTrades,
    rotationDirection,
    otherDataAvailable,
  };
}

// ---------- Rotation quick-classifier ----------
//
// Lightweight version of getWalletFlow() that classifies whether a
// wallet is rotating INTO or OUT OF NFL, cheap enough to call for 50
// trade-feed wallets in parallel.
//
// The NFL side comes from our own on-chain trade index (readTradeHistory
// — Base event logs, independent of Tenero), so the trade-feed icon
// keeps working through a Tenero outage instead of going blank. The
// non-NFL (soccer) side is a best-effort single page of Tenero. Both
// feed classifyRotation(), the SAME logic getWalletFlow uses, so the
// feed icon and the wallet-page badge can't disagree for one wallet.
//
// Module-level cache (15 min) fronts tget's 5-min fetch cache.

const ROTATION_TTL_MS = 15 * 60 * 1000;
const rotationCache = new Map<string, { ts: number; direction: RotationDirection }>();

export async function getWalletRotationQuick(address: string): Promise<RotationDirection> {
  const lower = address.toLowerCase();
  const cached = rotationCache.get(lower);
  if (cached && Date.now() - cached.ts < ROTATION_TTL_MS) {
    return cached.direction;
  }

  const cutoff = Date.now() - 7 * 24 * 3600 * 1000;
  let nflInUsd = 0, nflOutUsd = 0, otherInUsd = 0, otherOutUsd = 0;

  // NFL side from our own index (robust). Value swap legs at
  // shareAmount × spot, same as the feed, so token-for-token swaps
  // aren't silently counted as $0.
  const history = await readTradeHistory();
  if (history) {
    const players = await getPlayers();
    const spotBySuffix = new Map<string, number>();
    for (const p of players) {
      const roster = ROSTER_BY_ID.get(p.id);
      if (roster) spotBySuffix.set(roster.tokenIdSuffix, p.priceUsd);
    }
    for (const t of history.trades) {
      if (t.wallet !== lower) continue;
      if (t.blockTime < cutoff) continue;
      let usd = Number(t.usdAmount ?? 0);
      if (usd <= 0 && (t.side === "swap-in" || t.side === "swap-out")) {
        usd = t.shareAmount * (spotBySuffix.get(t.tokenIdSuffix) ?? 0);
      }
      if (t.side === "buy" || t.side === "swap-in") nflInUsd += usd;
      else nflOutUsd += usd;
    }
  }

  // Soccer/other side: best-effort single page of Tenero (non-NFL rows
  // only; NFL is already covered above). Skipped silently when down.
  let queryAddress = address;
  try { queryAddress = getAddress(address); } catch { queryAddress = address; }
  try {
    const data = await tget<{ rows: TeneroWalletTradeRow[]; next: string | null }>(
      `/wallets/${encodeURIComponent(queryAddress)}/trades?limit=100`,
      REVALIDATE.wallet,
    );
    for (const r of data?.rows ?? []) {
      if (Number(r.block_time) < cutoff) continue;
      if (isNflTokenAddress(r.base_token_address)) continue;
      const usd = Number(r.amount_usd ?? 0);
      if (r.event_type === "buy") otherInUsd += usd; else otherOutUsd += usd;
    }
  } catch {
    // Tenero down — NFL side alone still drives classifyRotation's
    // standalone-move branch, so the icon isn't dead in the water.
  }

  const direction = classifyRotation(nflInUsd - nflOutUsd, otherInUsd - otherOutUsd);
  rotationCache.set(lower, { ts: Date.now(), direction });
  return direction;
}

// Lightweight wallet snapshot for trade-feed badges (no holdings detail).
export interface WalletSnapshot {
  address: string;
  totalValueUsd: number;     // NFL + soccer combined
  nflValueUsd: number;       // NFL-only — what the trade-feed badge surfaces
  tier: WalletTier;
  isNew: boolean;
  holdingsCount: number;
  // 7-day net-flow direction. "into-nfl" means the wallet has been
  // funding NFL buys by selling non-NFL positions in the last week —
  // shown as a small Repeat icon on the trade-feed badge.
  rotation?: RotationDirection;
}

const snapshotCache = new Map<string, WalletSnapshot>();

export async function getWalletSnapshot(address: string): Promise<WalletSnapshot> {
  const lower = address.toLowerCase();
  const cached = snapshotCache.get(lower);
  let base: WalletSnapshot;
  if (cached) {
    base = cached;
  } else {
    const profile = await getWalletPortfolio(address);
    if (profile) {
      const nflValueUsd = profile.holdings
        .filter((h) => ROSTER_BY_TOKEN.has(h.tokenAddress))
        .reduce((a, h) => a + h.balanceValueUsd, 0);
      base = {
        address: profile.address,
        totalValueUsd: profile.totalValueUsd,
        nflValueUsd,
        tier: profile.tier,
        isNew: profile.isNew,
        holdingsCount: profile.holdingsCount,
      };
    } else {
      base = { address, totalValueUsd: 0, nflValueUsd: 0, tier: "shrimp", isNew: false, holdingsCount: 0 };
    }
    snapshotCache.set(lower, base);
  }
  // Rotation is cached separately from the portfolio snapshot so a
  // wallet whose holdings haven't changed but whose recent flow has
  // can still flip "into-nfl" without invalidating the rest.
  try {
    const rotation = await getWalletRotationQuick(address);
    return { ...base, rotation };
  } catch {
    return base;
  }
}

export async function getWalletSnapshots(addresses: string[]): Promise<Map<string, WalletSnapshot>> {
  // Tenero's /wallets endpoint is case-sensitive (requires checksum case),
  // so dedupe by lowercase but call the API with the first-seen original
  // case. The result map is still keyed by lowercase so callers can look
  // up using `t.wallet.toLowerCase()` regardless of casing in the trade.
  const seen = new Map<string, string>();
  for (const a of addresses) {
    if (!a) continue;
    const lower = a.toLowerCase();
    if (!seen.has(lower)) seen.set(lower, a);
  }
  // getWalletSnapshot now fires TWO Tenero calls per wallet (portfolio
  // + rotation), so chunk to 8 concurrent to stay under the upstream
  // 429 ceiling on cold caches. Hot caches collapse to ~0 RPC anyway.
  const fns = Array.from(seen.values()).map(
    (a) => async (): Promise<readonly [string, WalletSnapshot]> => [
      a.toLowerCase(),
      await getWalletSnapshot(a),
    ],
  );
  const results = await chunked(fns, 8);
  return new Map(results);
}

// Re-export so callers can resolve token by address if needed in the future.
export { ROSTER, ROSTER_BY_ID, ROSTER_BY_TOKEN };
