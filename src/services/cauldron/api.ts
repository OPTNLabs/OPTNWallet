import { readGuanacoPools } from './guanaco';
import { Network } from '../../state/slices/networkSlice';
import { getCauldronApiBaseUrl } from './config';
import type {
  CauldronActivePoolRecord,
  CauldronAggregatedApyResponse,
  CauldronPool,
  CauldronPoolHistoryEntry,
  CauldronPoolHistoryResponse,
  CauldronTokenListItemCached,
  CauldronIndexerHealth,
} from './types';

export type CauldronActivePoolRow =
  | CauldronActivePoolRecord
  | Record<string, unknown>;
export type CauldronTokenRow =
  | CauldronTokenListItemCached
  | Record<string, unknown>;

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  const text = await response.text().catch(() => '');
  if (!response.ok) {
    throw new Error(
      `Cauldron API request failed with HTTP ${response.status}${
        text ? `: ${text.slice(0, 160)}` : ''
      }`
    );
  }
  if (!text.trim()) {
    throw new Error('Cauldron API returned an empty response');
  }
  try {
    return JSON.parse(text) as T;
  } catch (error) {
    throw new Error(
      error instanceof Error
        ? `Cauldron API returned non-JSON content: ${error.message}`
        : 'Cauldron API returned non-JSON content'
    );
  }
}

const CAULDRON_API_CACHE_TTL_MS = 5_000;
const CAULDRON_API_CACHE_MAX_ENTRIES = 32;

type CachedCauldronRequest = {
  expiresAt: number;
  promise: Promise<unknown>;
};

const cauldronRequestCache = new Map<string, CachedCauldronRequest>();

function pruneCauldronApiCache(): void {
  const now = Date.now();
  for (const [key, entry] of cauldronRequestCache) {
    if (entry.expiresAt <= now) {
      cauldronRequestCache.delete(key);
    }
  }

  while (cauldronRequestCache.size > CAULDRON_API_CACHE_MAX_ENTRIES) {
    const oldestKey = cauldronRequestCache.keys().next().value;
    if (typeof oldestKey !== 'string') break;
    cauldronRequestCache.delete(oldestKey);
  }
}

function fetchJsonCached<T>(key: string, url: string): Promise<T> {
  const cached = cauldronRequestCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    cauldronRequestCache.delete(key);
    cauldronRequestCache.set(key, cached);
    return cached.promise as Promise<T>;
  }

  const promise: Promise<T> = fetchJson<T>(url).catch((error) => {
    const current = cauldronRequestCache.get(key);
    if (current?.promise === promise) {
      cauldronRequestCache.delete(key);
    }
    throw error;
  });

  cauldronRequestCache.set(key, {
    expiresAt: Date.now() + CAULDRON_API_CACHE_TTL_MS,
    promise,
  });
  pruneCauldronApiCache();
  return promise;
}

// Each instance reads the same public mainnet endpoint. Share in-flight
// requests across preflight, swap, and wallet-position discovery.
let guanacoSnapshot:
  | { expiresAt: number; pools: Promise<CauldronPool[]> }
  | undefined;

export function clearCauldronApiCache(): void {
  cauldronRequestCache.clear();
  guanacoSnapshot = undefined;
}

export class CauldronApiClient {
  listGuanacoPools(): Promise<CauldronPool[]> {
    if (this.network !== Network.MAINNET) return Promise.resolve([]);
    if (guanacoSnapshot && guanacoSnapshot.expiresAt > Date.now())
      return guanacoSnapshot.pools;

    const pools = readGuanacoPools().then(
      (result) => {
        if (guanacoSnapshot?.pools === pools)
          guanacoSnapshot.expiresAt = Date.now() + CAULDRON_API_CACHE_TTL_MS;
        return result;
      },
      (error) => {
        if (guanacoSnapshot?.pools === pools) guanacoSnapshot = undefined;
        throw error;
      }
    );
    guanacoSnapshot = { expiresAt: Infinity, pools };
    return pools;
  }

  constructor(
    readonly network: Network,
    readonly baseUrl = getCauldronApiBaseUrl(network)
  ) {}

  async getIndexerHealth(): Promise<CauldronIndexerHealth> {
    const rootUrl = this.baseUrl.replace(/\/cauldron\/?$/, '');
    const url = `${rootUrl}/health`;
    const health = await fetchJsonCached<unknown>(url, url);
    if (!health || typeof health !== 'object') {
      throw new Error('Unexpected Cauldron indexer health response shape');
    }
    const value = health as Record<string, unknown>;
    if (
      typeof value.chain_tip !== 'number' ||
      typeof value.indexed_height !== 'number' ||
      typeof value.status !== 'string' ||
      typeof value.version !== 'string'
    ) {
      throw new Error('Unexpected Cauldron indexer health response shape');
    }
    return value as unknown as CauldronIndexerHealth;
  }

  async listActivePools(
    params: {
      tokenId?: string;
      publicKeyHash?: string;
    } = {}
  ): Promise<CauldronActivePoolRow[]> {
    const search = new URLSearchParams();
    if (params.tokenId) search.set('token', params.tokenId);
    if (params.publicKeyHash) search.set('pkh', params.publicKeyHash);

    if (!search.toString()) {
      throw new Error(
        'Cauldron active-pools lookup requires a token id or public key hash'
      );
    }

    const url = `${this.baseUrl}/pool/active?${search.toString()}`;
    const payload = await fetchJsonCached<unknown>(url, url);
    if (Array.isArray(payload)) return payload as CauldronActivePoolRow[];
    if (payload && typeof payload === 'object') {
      const pools =
        (payload as { active?: unknown; pools?: unknown }).active ??
        (payload as { active?: unknown; pools?: unknown }).pools;
      if (Array.isArray(pools)) return pools as CauldronActivePoolRow[];
    }
    throw new Error('Unexpected Cauldron active-pools response shape');
  }

  async listCachedTokens(
    params: {
      limit?: number;
      offset?: number;
      by?: 'score' | 'volume' | 'tvl' | 'name' | 'symbol';
      order?: 'asc' | 'desc';
    } = {}
  ): Promise<CauldronTokenRow[]> {
    const search = new URLSearchParams();
    search.set('limit', String(params.limit ?? 500));
    search.set('offset', String(params.offset ?? 0));
    search.set('by', params.by ?? 'score');
    search.set('order', params.order ?? 'desc');

    const url = `${this.baseUrl}/tokens/list_cached?${search.toString()}`;
    const payload = await fetchJsonCached<unknown>(url, url);
    if (Array.isArray(payload)) return payload as CauldronTokenRow[];
    if (payload && typeof payload === 'object') {
      const tokens = (payload as { tokens?: unknown }).tokens;
      if (Array.isArray(tokens)) return tokens as CauldronTokenRow[];
    }
    throw new Error('Unexpected Cauldron token-list response shape');
  }

  async listCachedTokensByIds(tokenIds: string[]): Promise<CauldronTokenRow[]> {
    if (tokenIds.length === 0) return [];

    const search = new URLSearchParams({
      ids: tokenIds.join(','),
    });
    const url = `${this.baseUrl}/tokens/list_cached_by_ids?${search.toString()}`;
    const payload = await fetchJsonCached<unknown>(url, url);
    if (Array.isArray(payload)) return payload as CauldronTokenRow[];
    if (payload && typeof payload === 'object') {
      const tokens = (payload as { tokens?: unknown }).tokens;
      if (Array.isArray(tokens)) return tokens as CauldronTokenRow[];
    }
    throw new Error('Unexpected Cauldron token-list-by-ids response shape');
  }

  async getCurrentPrice(tokenId: string): Promise<Record<string, unknown>> {
    const url = `${this.baseUrl}/price/${encodeURIComponent(tokenId)}/current`;
    return fetchJsonCached<Record<string, unknown>>(url, url);
  }

  async getPoolHistory(
    poolId: string,
    startTimestamp?: number
  ): Promise<CauldronPoolHistoryResponse> {
    const search = new URLSearchParams();
    if (typeof startTimestamp === 'number' && Number.isFinite(startTimestamp)) {
      search.set('start', String(Math.trunc(startTimestamp)));
    }

    const url = `${this.baseUrl}/pool/history/${encodeURIComponent(poolId)}${
      search.size > 0 ? `?${search.toString()}` : ''
    }`;
    const response = await fetchJsonCached<unknown>(url, url);
    if (!response || typeof response !== 'object') {
      throw new Error('Unexpected Cauldron pool-history response shape');
    }

    const rawHistory = (response as { history?: unknown }).history;
    const normalizedHistory = Array.isArray(rawHistory)
      ? rawHistory.flatMap((entry) => {
          if (!entry || typeof entry !== 'object') return [];
          const typedEntry = entry as Record<string, unknown>;
          const tokens =
            typedEntry.tokens ??
            typedEntry.token_amount ??
            typedEntry.amount_token;
          if (tokens == null) return [];
          return [
            {
              ...typedEntry,
              sats:
                typedEntry.sats ??
                typedEntry.value ??
                typedEntry.value_satoshis ??
                0,
              tokens,
            } as CauldronPoolHistoryEntry,
          ];
        })
      : [];

    const tokenId = (response as { token_id?: unknown }).token_id;
    const ownerPkh = (response as { owner_pkh?: unknown }).owner_pkh;
    if (typeof tokenId !== 'string' || typeof ownerPkh !== 'string') {
      throw new Error('Unexpected Cauldron pool-history response shape');
    }

    return {
      history: normalizedHistory,
      token_id: tokenId,
      owner_pkh: ownerPkh,
    };
  }

  async getAggregatedApy(params: {
    tokenId?: string;
    publicKeyHash?: string;
    poolId?: string;
    startTimestamp?: number;
    endTimestamp?: number;
  }): Promise<CauldronAggregatedApyResponse> {
    const search = new URLSearchParams();
    if (params.tokenId) search.set('token', params.tokenId);
    if (params.publicKeyHash) search.set('pkh', params.publicKeyHash);
    if (params.poolId) search.set('pool', params.poolId);
    if (
      typeof params.startTimestamp === 'number' &&
      Number.isFinite(params.startTimestamp)
    ) {
      search.set('start', String(Math.trunc(params.startTimestamp)));
    }
    if (
      typeof params.endTimestamp === 'number' &&
      Number.isFinite(params.endTimestamp)
    ) {
      search.set('end', String(Math.trunc(params.endTimestamp)));
    }

    const url = `${this.baseUrl}/pool/aggregated_apy?${search.toString()}`;
    return fetchJsonCached<CauldronAggregatedApyResponse>(url, url);
  }
}
