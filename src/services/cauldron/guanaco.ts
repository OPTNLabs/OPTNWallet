import { getGuanacoApiBaseUrl } from './config';
import { binToHex, encodeDataPush, hash256, hexToBin } from '@bitauth/libauth';
import type { CauldronPool, CauldronPoolTrade } from './types';

export const guanacoBps = [1n, 5n, 30n, 100n, 10n, 20n, 50n] as const;
const feeScripts = [
  '02102796',
  '559502102796',
  '539502e80396',
  '016496',
  '02e80396',
  '529502e80396',
  '559502e80396',
];
export const treasuryHex = '76a914748e3dffdc1ab726e8d7d8d381e56034871fe62388ac';

export function poolDexLabel(feeLevel?: number): string {
  if (feeLevel === undefined) return 'Cauldron';
  return `Guanaco · ${Number(guanacoBps[feeLevel]) / 100}%`;
}

export function guanacoRedeem(owner: Uint8Array, level: number) {
  if (owner.length !== 20 || !Number.isInteger(level) || !feeScripts[level])
    throw new Error('Invalid Guanaco pool parameters');
  return hexToBin(
    '746376a914' +
      binToHex(owner) +
      '88ac67c0d1c0ce88c25288c0cdc0c788c0c6c0cc9490' +
      feeScripts[level] +
      '765a96c48cc09476cc5279a269cd19' +
      treasuryHex +
      '8894c0c6c0d095c0cc527994c0d395a17768'
  );
}

export function guanacoUnlock(owner: Uint8Array, level: number) {
  return encodeDataPush(guanacoRedeem(owner, level));
}

export function guanacoLock(owner: Uint8Array, level: number) {
  return Uint8Array.from([
    0xaa,
    32,
    ...hash256(guanacoRedeem(owner, level)),
    0x87,
  ]);
}

export function protocolCharge(delta: bigint, level: number) {
  const share = (delta * guanacoBps[level]) / 100000n;
  return share < 546n ? 546n : share;
}

export function routeDexLabel(trades: CauldronPoolTrade[]) {
  const names = [];
  if (trades.some((trade) => trade.pool.version === 'guanaco-v1'))
    names.push('Guanaco');
  if (trades.some((trade) => trade.pool.version === '0'))
    names.push('Cauldron');
  return names.join(' · ') || 'Direct';
}

export function routeProtocolCharge(trades: CauldronPoolTrade[]) {
  return trades.reduce((sum, trade) => {
    const level = trade.pool.parameters.feeLevel;
    if (level === undefined) return sum;
    return (
      sum +
      protocolCharge(
        trade.supplyTokenId === 'bch' ? trade.supply : trade.demand,
        level
      )
    );
  }, 0n);
}

// A full page contains at most 500 pool records. Bound the decoded bytes as
// well as the row count, since HTTP content length can be absent or compressed.
async function readPoolPage(response: Response) {
  const maxBytes = 1024 * 1024;
  if (!response.body) throw new Error('Missing Guanaco pool data');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let json = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel();
        throw new Error('Guanaco pool page exceeds size limit');
      }
      json += decoder.decode(value, { stream: true });
    }
    return JSON.parse(json + decoder.decode());
  } finally {
    reader.releaseLock();
  }
}

export async function readGuanacoPools(
  category?: string
): Promise<CauldronPool[]> {
  const hex64 = /^[0-9a-f]{64}$/;
  if (category !== undefined && !hex64.test(category))
    throw new Error('Invalid token category');
  const pools: CauldronPool[] = [];
  const seen = new Set<string>();
  let restarted = false;
  let snapshot: string | undefined;
  let total: number | undefined;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    let pages = 0;
    do {
      // Allow partial pages, but never follow thousands of short pages.
      if (++pages > 40) throw new Error('Guanaco pagination limit exceeded');
      const query = new URLSearchParams({
        protocol: 'guanaco',
        limit: '500',
        offset: String(pools.length),
      });
      if (category) query.set('category', category);
      if (snapshot) query.set('snapshot', snapshot);
      const response = await fetch(
        getGuanacoApiBaseUrl() + '/v1/pools?' + query,
        {
          signal: controller.signal,
          credentials: 'omit',
          referrerPolicy: 'no-referrer',
        }
      );
      if (response.status === 409 && snapshot && !restarted) {
        // A new block can invalidate the cursor between pages. Never mix snapshots.
        restarted = true;
        pools.length = 0;
        seen.clear();
        snapshot = undefined;
        total = undefined;
        continue;
      }
      if (!response.ok) throw new Error('Guanaco pools unavailable');
      const data = await readPoolPage(response);
      if (
        data?.network !== 'mainnet' ||
        data.state !== 'live' ||
        !Array.isArray(data.pools) ||
        !Number.isInteger(data.total) ||
        data.total < 0 ||
        data.total > 10000 ||
        data.offset !== pools.length ||
        data.pools.length > 500 ||
        pools.length + data.pools.length > data.total ||
        (!data.pools.length && pools.length !== data.total) ||
        typeof data.snapshot !== 'string' ||
        !data.snapshot ||
        data.snapshot.length > 256 ||
        (snapshot && (snapshot !== data.snapshot || total !== data.total))
      )
        throw new Error('Invalid Guanaco snapshot');
      total = data.total;
      snapshot = data.snapshot;
      for (const row of data.pools) {
        if (
          row?.protocol !== 'guanaco' ||
          row.version !== 'v1' ||
          typeof row.owner !== 'string' ||
          !/^[0-9a-f]{40}$/.test(row.owner) ||
          typeof row.txid !== 'string' ||
          !hex64.test(row.txid) ||
          !Number.isInteger(row.vout) ||
          row.vout < 0 ||
          row.vout > 0xffffffff ||
          typeof row.category !== 'string' ||
          !hex64.test(row.category) ||
          (category && category !== row.category) ||
          typeof row.satoshis !== 'string' ||
          !/^[1-9]\d{0,15}$/.test(row.satoshis) ||
          BigInt(row.satoshis) > 2100000000000000n ||
          typeof row.tokenAmount !== 'string' ||
          !/^[1-9]\d{0,18}$/.test(row.tokenAmount) ||
          BigInt(row.tokenAmount) > 0x7fffffffffffffffn
        )
          throw new Error('Invalid Guanaco pool');
        const owner = hexToBin(row.owner);
        const lock = guanacoLock(owner, row.feeLevel);
        const key = row.txid + ':' + row.vout;
        if (row.lockingBytecode !== binToHex(lock) || seen.has(key))
          throw new Error('Invalid Guanaco pool output');
        seen.add(key);
        pools.push({
          version: 'guanaco-v1',
          parameters: { withdrawPublicKeyHash: owner, feeLevel: row.feeLevel },
          txHash: row.txid,
          outputIndex: row.vout,
          ownerPublicKeyHash: row.owner,
          output: {
            amountSatoshis: BigInt(row.satoshis),
            tokenAmount: BigInt(row.tokenAmount),
            tokenCategory: row.category,
            lockingBytecode: lock,
          },
        });
      }
    } while (pools.length !== total);
    return pools;
  } finally {
    clearTimeout(timeout);
  }
}
