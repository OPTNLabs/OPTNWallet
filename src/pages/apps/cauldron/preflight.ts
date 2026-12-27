import { withTimeout } from '../../../utils/withTimeout';
import { SNAPSHOT_TIMEOUT_MS } from './refreshBudget';
import { binToHex, hexToBin } from '@bitauth/libauth';

import type { AddonSDK } from '../../../services/AddonsSDK';
import type { Network } from '../../../state/slices/networkSlice';
import type {
  CauldronActivePoolRow,
  CauldronPool,
  CauldronWalletPoolPosition,
} from '../../../services/cauldron';
import {
  getCauldronSubscriptionService,
  fetchNormalizedCauldronPools,
  normalizeCauldronPoolRow,
  tryParseCauldronPoolFromUtxo,
} from '../../../services/cauldron';
import type { UTXO } from '../../../types/types';

type CauldronChainPoolSdk = Pick<AddonSDK, 'chain'>;

type CachedChainQuery = {
  expiresAt: number;
  rows: CauldronActivePoolRow[];
};

const CHAIN_QUERY_CACHE_TTL_MS = 10_000;
const chainQueryCacheByClient = new WeakMap<
  CauldronChainPoolSdk['chain'],
  Map<string, CachedChainQuery>
>();
const inFlightChainQueriesByClient = new WeakMap<
  CauldronChainPoolSdk['chain'],
  Map<string, Promise<CauldronActivePoolRow[]>>
>();

export function getUtxoOutpointKey(utxo: UTXO): string {
  return `${utxo.tx_hash}:${utxo.tx_pos}`;
}

export function getPoolOutpointKey(
  pool: Pick<CauldronPool, 'txHash' | 'outputIndex'>
): string {
  return `${stripChaingraphHexBytes(pool.txHash)}:${pool.outputIndex}`;
}

export function assertWalletInputsStillAvailable(
  currentWalletUtxos: UTXO[],
  selectedInputs: UTXO[],
  operationLabel: string,
  translate?: (
    key: string,
    fallback: string,
    values?: Record<string, string | number>
  ) => string
) {
  const currentOutpoints = new Set(currentWalletUtxos.map(getUtxoOutpointKey));
  const missingInputs = selectedInputs.filter(
    (utxo) => !currentOutpoints.has(getUtxoOutpointKey(utxo))
  );
  if (missingInputs.length > 0) {
    throw new Error(
      translate
        ? translate(
            'module.staleWalletInputs',
            '{operation} needs refreshed wallet inputs. One or more selected UTXOs are no longer spendable.',
            { operation: operationLabel }
          )
        : `${operationLabel} needs refreshed wallet inputs. One or more selected UTXOs are no longer spendable.`
    );
  }
}

export function getPoolSelectionId(pool: CauldronPool): string {
  return pool.poolId ?? `${pool.txHash}:${pool.outputIndex}`;
}

function parsePositiveReserve(value: unknown, maximum: bigint): bigint | null {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) return null;
  if (
    typeof value !== 'number' &&
    typeof value !== 'bigint' &&
    typeof value !== 'string'
  )
    return null;
  const digits = String(value);
  if (!/^[1-9][0-9]{0,18}$/.test(digits)) return null;
  const amount = BigInt(digits);
  return amount <= maximum ? amount : null;
}

// Discovery may return many distinct locks. Limit simultaneous requests to the chain service.
async function mapChainQueries<T, R>(
  items: T[],
  query: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const index = next++;
      results[index] = await query(items[index]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(8, items.length) }, worker));
  return results;
}

async function queryPoolsForTokenId(
  sdk: CauldronChainPoolSdk,
  lockingBytecodeHex: string,
  tokenId: string,
  forceRefresh = false
): Promise<CauldronActivePoolRow[]> {
  const clientCache =
    chainQueryCacheByClient.get(sdk.chain) ??
    new Map<string, CachedChainQuery>();
  if (!chainQueryCacheByClient.has(sdk.chain)) {
    chainQueryCacheByClient.set(sdk.chain, clientCache);
  }

  const clientInFlight =
    inFlightChainQueriesByClient.get(sdk.chain) ??
    new Map<string, Promise<CauldronActivePoolRow[]>>();
  if (!inFlightChainQueriesByClient.has(sdk.chain)) {
    inFlightChainQueriesByClient.set(sdk.chain, clientInFlight);
  }

  const cacheKey = `${lockingBytecodeHex}:${tokenId}`;
  const cached = clientCache.get(cacheKey);
  if (!forceRefresh && cached && cached.expiresAt > Date.now()) {
    return cached.rows;
  }

  const inFlight = clientInFlight.get(cacheKey);
  if (inFlight) return inFlight;

  const request = (async () => {
    const response = await sdk.chain.queryUnspentByLockingBytecode(
      lockingBytecodeHex,
      tokenId
    );
    if (
      !Array.isArray(response?.data?.output) ||
      (Array.isArray(response.errors) && response.errors.length)
    ) {
      throw new Error(
        'The chain service could not verify the current pool outputs.'
      );
    }
    const rows = response.data.output as CauldronActivePoolRow[];
    if (!clientCache.has(cacheKey) && clientCache.size >= 512) {
      const oldest = clientCache.keys().next();
      if (!oldest.done) clientCache.delete(oldest.value);
    }
    clientCache.set(cacheKey, {
      expiresAt: Date.now() + CHAIN_QUERY_CACHE_TTL_MS,
      rows,
    });
    return rows;
  })();

  clientInFlight.set(cacheKey, request);
  try {
    return await request;
  } finally {
    clientInFlight.delete(cacheKey);
  }
}

async function resolvePoolsAgainstChain(args: {
  sdk: CauldronChainPoolSdk;
  pools: CauldronPool[];
  forceRefresh?: boolean;
  displayOnly?: boolean;
}): Promise<{
  resolvedByOutpoint: Map<string, CauldronPool>;
  missingCount: number;
}> {
  const { sdk, pools, forceRefresh = false } = args;
  const resolvedByOutpoint = new Map<string, CauldronPool>();
  let missingCount = 0;

  const uniquePools = [
    ...new Map(pools.map((pool) => [getPoolOutpointKey(pool), pool])).values(),
  ];

  const resolvedCandidates = await mapChainQueries(
    uniquePools,
    async (pool) => {
      const rows = await queryPoolsForTokenId(
        sdk,
        binToHex(pool.output.lockingBytecode),
        pool.output.tokenCategory.toLowerCase(),
        forceRefresh
      );
      const outpointKey = getPoolOutpointKey(pool);
      const exactRow = rows.find(
        (row) => getChainRowOutpointKey(row) === outpointKey
      );
      return { exactRow, outpointKey, pool };
    }
  );

  for (const candidate of resolvedCandidates) {
    const refreshed =
      candidate.exactRow &&
      rehydratePoolFromChainRow(
        candidate.pool,
        candidate.exactRow,
        args.displayOnly
      );
    if (!refreshed) {
      missingCount += 1;
      continue;
    }

    resolvedByOutpoint.set(candidate.outpointKey, refreshed);
  }

  return { resolvedByOutpoint, missingCount };
}

function rehydratePoolFromChainRow(
  pool: CauldronPool,
  row: Record<string, unknown>,
  displayOnly = false
): CauldronPool | null {
  if (!getChainRowOutpointKey(row)) return null;
  // An outpoint alone confirms presence for display, but cannot validate quoted reserves.
  if (
    displayOnly &&
    getChainRowOutpointKey(row) === getPoolOutpointKey(pool) &&
    Object.keys(row).every((key) =>
      [
        'transaction_hash',
        'txid',
        'tx_hash',
        'new_utxo_txid',
        'output_index',
        'tx_pos',
        'vout',
        'new_utxo_n',
      ].includes(key)
    )
  )
    return pool;
  const tokenCategory = stripChaingraphHexBytes(
    row.token_category ??
      row.token_id ??
      row.token ??
      row.category ??
      row.tokenCategory
  );
  if (tokenCategory !== pool.output.tokenCategory.toLowerCase()) return null;
  if (
    row.nonfungible_token_capability != null ||
    row.nonfungible_token_commitment != null
  )
    return null;
  const lockingHex = stripChaingraphHexBytes(
    row.locking_bytecode ?? row.lockingBytecode
  );
  if (lockingHex !== binToHex(pool.output.lockingBytecode)) return null;
  const amountSatoshis = parsePositiveReserve(
    row.value_satoshis ?? row.value ?? row.sats ?? row.amount,
    2100000000000000n
  );
  const tokenAmount = parsePositiveReserve(
    row.fungible_token_amount ??
      row.token_amount ??
      row.amount_token ??
      row.tokenAmount ??
      row.tokens,
    0x7fffffffffffffffn
  );
  if (amountSatoshis === null || tokenAmount === null) return null;
  const parsed = tryParseCauldronPoolFromUtxo(
    {
      tx_hash: stripChaingraphHexBytes(
        row.transaction_hash ?? row.txid ?? row.tx_hash ?? row.new_utxo_txid
      ),
      tx_pos: Number(
        row.output_index ??
          row.tx_pos ??
          row.vout ??
          row.new_utxo_n ??
          pool.outputIndex
      ),
      value: amountSatoshis,
      amount: amountSatoshis,
      token: {
        category: tokenCategory,
        amount: tokenAmount,
      },
      lockingBytecode: hexToBin(lockingHex),
    },
    pool.parameters
  );

  if (!parsed) return null;

  return {
    ...parsed,
    poolId: pool.poolId ?? null,
    ownerAddress: pool.ownerAddress ?? null,
    ownerPublicKeyHash: pool.ownerPublicKeyHash ?? null,
  };
}

export async function fetchCurrentQuotedPoolsFromChain(args: {
  sdk: CauldronChainPoolSdk;
  quotedPools: CauldronPool[];
  forceRefresh?: boolean;
}): Promise<{
  resolvedPools: CauldronPool[];
  missingQuotedPoolCount: number;
}> {
  const { sdk, quotedPools, forceRefresh = false } = args;
  const { resolvedByOutpoint, missingCount } = await resolvePoolsAgainstChain({
    sdk,
    pools: quotedPools,
    forceRefresh,
  });

  return {
    resolvedPools: quotedPools.flatMap((pool) => {
      const resolved = resolvedByOutpoint.get(getPoolOutpointKey(pool));
      return resolved ? [resolved] : [];
    }),
    missingQuotedPoolCount: missingCount,
  };
}

/**
 * Refresh the live liquidity behind a quoted route. A Cauldron pool may have
 * rolled to a successor outpoint while retaining the same locking bytecode;
 * merchant quoting can safely replan against that successor as long as the
 * buyer later performs the strict exact-outpoint validation.
 */
export async function fetchCurrentLiquidityPoolsFromChain(args: {
  sdk: CauldronChainPoolSdk;
  quotedPools: CauldronPool[];
  forceRefresh?: boolean;
}): Promise<{
  currentPools: CauldronPool[];
  missingQuotedPoolCount: number;
}> {
  const { sdk, quotedPools, forceRefresh = false } = args;
  const uniquePools = [
    ...new Map(
      quotedPools.map((pool) => [getPoolOutpointKey(pool), pool])
    ).values(),
  ];
  const currentPoolsByOutpoint = new Map<string, CauldronPool>();
  let missingQuotedPoolCount = 0;

  const candidates = await mapChainQueries(uniquePools, async (pool) => {
    const rows = await queryPoolsForTokenId(
      sdk,
      binToHex(pool.output.lockingBytecode),
      pool.output.tokenCategory.toLowerCase(),
      forceRefresh
    );
    const exactRow = rows.find(
      (row) => getChainRowOutpointKey(row) === getPoolOutpointKey(pool)
    );
    const rowsToRehydrate = exactRow ? [exactRow] : rows;
    const currentPools = rowsToRehydrate.flatMap((row) => {
      const refreshed = rehydratePoolFromChainRow(pool, row);
      if (refreshed) return [refreshed];
      return [];
    });
    return { currentPools };
  });

  for (const candidate of candidates) {
    if (candidate.currentPools.length === 0) {
      missingQuotedPoolCount += 1;
      continue;
    }
    for (const pool of candidate.currentPools) {
      currentPoolsByOutpoint.set(getPoolOutpointKey(pool), pool);
    }
  }

  return {
    currentPools: [...currentPoolsByOutpoint.values()],
    missingQuotedPoolCount,
  };
}

export async function fetchCurrentCauldronPools(args: {
  network: Network;
  tokenId: string;
}): Promise<CauldronPool[]> {
  const service = getCauldronSubscriptionService(args.network);
  let livePools: CauldronPool[] = [];
  const snapshotDeadline = Date.now() + SNAPSHOT_TIMEOUT_MS;
  const snapshot = fetchNormalizedCauldronPools(
    args.network,
    undefined,
    args.tokenId
  ).catch(() => []);
  let liveRows: CauldronActivePoolRow[] = [];
  let unsubscribe: (() => Promise<void>) | undefined;

  try {
    unsubscribe = await service.subscribe(args.tokenId, (rows) => {
      liveRows = rows;
    });
    livePools = liveRows
      .map((row) => normalizeCauldronPoolRow(row))
      .filter((pool): pool is CauldronPool => pool !== null)
      .filter((pool) => pool.output.tokenCategory === args.tokenId);
  } catch {
    // The public REST snapshot below is also a chain-derived source. It keeps
    // merchant/buyer preflight usable while a Cauldron Rostrum feed is empty
    // or temporarily unavailable.
  } finally {
    if (unsubscribe) await unsubscribe();
  }

  const indexed = await withTimeout(
    snapshot,
    Math.max(0, snapshotDeadline - Date.now()),
    'DEX snapshot'
  ).catch(() => []);
  if (!livePools.length) return indexed;
  return [
    ...indexed.filter((pool) => pool.version === 'guanaco-v1'),
    ...livePools,
  ];
}

export async function fetchCurrentQuotedPoolsFromCauldron(args: {
  network: Network;
  quotedPools: CauldronPool[];
}): Promise<{
  resolvedPools: CauldronPool[];
  missingQuotedPoolCount: number;
}> {
  const tokenId = args.quotedPools[0]?.output.tokenCategory ?? '';
  if (!tokenId) {
    return {
      resolvedPools: [],
      missingQuotedPoolCount: args.quotedPools.length,
    };
  }

  const currentPools = await fetchCurrentCauldronPools({
    network: args.network,
    tokenId,
  });
  const currentByOutpoint = new Map(
    currentPools.map((pool) => [getPoolOutpointKey(pool), pool])
  );
  const resolvedPools = args.quotedPools.flatMap((pool) => {
    const resolved = currentByOutpoint.get(getPoolOutpointKey(pool));
    return resolved ? [resolved] : [];
  });

  return {
    resolvedPools,
    missingQuotedPoolCount: args.quotedPools.length - resolvedPools.length,
  };
}

export async function fetchVisiblePoolsFromChain(args: {
  sdk: CauldronChainPoolSdk;
  visiblePools: CauldronPool[];
  forceRefresh?: boolean;
}): Promise<{
  confirmedPools: CauldronPool[];
  missingVisiblePoolCount: number;
}> {
  const { sdk, visiblePools, forceRefresh = false } = args;
  const { resolvedByOutpoint: confirmedByOutpoint, missingCount } =
    await resolvePoolsAgainstChain({
      sdk,
      pools: visiblePools,
      displayOnly: true,
      forceRefresh,
    });

  return {
    confirmedPools: visiblePools.flatMap((pool) => {
      const confirmed = confirmedByOutpoint.get(getPoolOutpointKey(pool));
      return confirmed ? [confirmed] : [];
    }),
    missingVisiblePoolCount: missingCount,
  };
}

function stripChaingraphHexBytes(value: unknown): string {
  if (!value) return '';
  return String(value)
    .trim()
    .toLowerCase()
    .replace(/^\\x/i, '')
    .replace(/^0x/i, '');
}

function getChainRowOutpointKey(row: Record<string, unknown>): string {
  const txHash = stripChaingraphHexBytes(
    row.transaction_hash ?? row.txid ?? row.tx_hash ?? row.new_utxo_txid
  );
  const rawIndex = row.output_index ?? row.tx_pos ?? row.vout ?? row.new_utxo_n;
  if (
    !/^[0-9a-f]{64}$/.test(txHash) ||
    (typeof rawIndex !== 'number' && typeof rawIndex !== 'string') ||
    !/^(0|[1-9][0-9]{0,9})$/.test(String(rawIndex))
  )
    return '';
  const outputIndex = Number(rawIndex);
  if (outputIndex > 0xffffffff) return '';
  return `${txHash}:${outputIndex}`;
}

export function resolveCurrentPoolForReview(
  reviewedPool: CauldronPool,
  visibleWalletPoolPositions: CauldronWalletPoolPosition[]
): CauldronPool {
  return (
    visibleWalletPoolPositions.find(
      (position) =>
        getPoolSelectionId(position.pool) === getPoolSelectionId(reviewedPool)
    )?.pool ?? reviewedPool
  );
}
