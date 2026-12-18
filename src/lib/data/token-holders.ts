import "server-only";

// Reader for data/token-holders.json on the `data` branch: per-player
// holder counts, every holder's balance and the top 100 holders with
// dates. Written by scripts/index-top-wallets.mjs from on-chain balance
// reads of every wallet that has ever held NFL shares. Replaces the
// Tenero holder endpoints, which stopped answering in Dec 2026.

export interface TokenHolderTop {
  address: string;
  balance: number;
  firstHeldAt: number;
  lastActiveAt: number;
}

export interface TokenHoldersEntry {
  holderCount: number;
  totalHeld: number;
  balances: number[];        // every holder, largest first
  top: TokenHolderTop[];     // largest 100
}

export interface TokenHolders {
  ts: number;
  uniqueHolders: number;
  tokens: Record<string, TokenHoldersEntry>;   // keyed by tokenIdSuffix
}

const REMOTE_URL = process.env.GRIDIRON_TOKEN_HOLDERS_URL
  ?? "https://raw.githubusercontent.com/brydisanto/fdf-dashboard/data/data/token-holders.json";

let cache: { fetchedAt: number; data: TokenHolders } | null = null;
const TTL_MS = 5 * 60 * 1000;   // the job runs every few hours; 5 min is plenty

export async function readTokenHolders(): Promise<TokenHolders | null> {
  if (cache && Date.now() - cache.fetchedAt < TTL_MS) return cache.data;
  try {
    // no-store + module cache: the file is over Next's 2MB fetch-cache
    // ceiling, same as the trade index.
    const res = await fetch(REMOTE_URL, { cache: "no-store", signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return cache?.data ?? null;
    const parsed = (await res.json()) as Partial<TokenHolders>;
    if (!parsed.tokens || typeof parsed.ts !== "number") return cache?.data ?? null;
    const data: TokenHolders = { ts: parsed.ts, uniqueHolders: parsed.uniqueHolders ?? 0, tokens: parsed.tokens };
    cache = { fetchedAt: Date.now(), data };
    return data;
  } catch {
    return cache?.data ?? null;
  }
}
