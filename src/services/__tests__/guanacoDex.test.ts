import { Network } from '../../state/slices/networkSlice';
import { CauldronApiClient, clearCauldronApiCache } from '../cauldron/api';
import { derivePublicKeyHash } from '../../utils/derivePublicKeyHash';
import { expect, it, vi } from 'vitest';
import { binToHex, createVirtualMachineBCH, hexToBin } from '@bitauth/libauth';
import {
  buildCauldronPoolDepositRequest,
  buildCauldronPoolWithdrawRequest,
  extractCauldronPoolV0ParametersFromUnlockingBytecode,
  buildCauldronPoolV0ExchangeUnlockingBytecode,
  analyzeCauldronDirectionLiquidity,
  fetchNormalizedCauldronPools,
  planAggregatedTradeForTargetSupply,
  planAggregatedTradeForTargetDemand,
  planMerchantTradeForTargetSupply,
  buildCauldronTradeRequest,
  buildCauldronPoolV0LockingBytecode,
  calcCauldronTradeWithTargetSupply,
  calcCauldronTradeWithTargetDemand,
  createCauldronPoolPair,
  toCauldronPoolTrade,
  type CauldronPool,
} from '../cauldron';
import {
  readGuanacoPools,
  protocolCharge,
  treasuryHex,
} from '../cauldron/guanaco';

const address = 'bitcoincash:qpm2qsznhks23z7629mms6s4cwef74vcwvy22gdx6a';
const token = 'ab'.repeat(32);
function pool(id: number, level?: number): CauldronPool {
  const parameters = {
    withdrawPublicKeyHash: hexToBin('48859a3067fcd74142a646c17196c0bea89357f5'),
    feeLevel: level,
  };
  return {
    version: level === undefined ? '0' : 'guanaco-v1',
    parameters,
    txHash: id.toString(16).padStart(64, '0'),
    outputIndex: 0,
    output: {
      amountSatoshis: 100000000n,
      tokenCategory: token,
      tokenAmount: 10000000n,
      lockingBytecode: buildCauldronPoolV0LockingBytecode(parameters),
    },
  };
}

it('matches the public v1 contract fingerprint', () => {
  expect(binToHex(pool(1, 1).output.lockingBytecode)).toBe(
    'aa200c4f083f34d102eb0bf7a085377596a4edf32a4d59f5b555d1b7576b700f6c7587'
  );
});

for (const buy of [true, false])
  for (const exactIn of [true, false]) {
    it(
      'executes all seven Guanaco covenants and Cauldron together, buy=' +
        buy +
        ', exactInput=' +
        exactIn,
      () => {
        const input = buy ? 'bch' : token;
        const output = buy ? token : 'bch';
        const trades = [undefined, 0, 1, 2, 3, 4, 5, 6].map((level, index) => {
          const p = pool(index + 1, level);
          const pair = createCauldronPoolPair(p, input, output);
          const quote = (
            exactIn
              ? calcCauldronTradeWithTargetSupply
              : calcCauldronTradeWithTargetDemand
          )(pair, 100000n)!;
          return toCauldronPoolTrade(p, input, output, quote);
        });
        const built = buildCauldronTradeRequest({
          poolTrades: trades,
          recipientAddress: address,
          changeAddress: address,
          walletInputs: [
            {
              utxo: {
                address,
                tx_hash: 'bb'.repeat(32),
                tx_pos: 0,
                value: 100000000,
                height: 0,
                amount: 100000000,
                ...(buy
                  ? {}
                  : { token: { category: token, amount: 10000000n } }),
              },
              addressIndex: 0,
              pathName: 'receive',
              lockingBytecode: Uint8Array.of(0x51),
            },
          ],
        });
        const tx = built.signRequest.transaction.transaction;
        if (typeof tx === 'string') throw Error('Expected unsigned template');
        const vm = createVirtualMachineBCH();
        for (let i = 0; i < trades.length; i++) {
          const state = vm.evaluate({
            inputIndex: i,
            sourceOutputs: built.sourceOutputs,
            transaction: tx,
          });
          expect(vm.stateSuccess(state)).toBe(true);
        }
        for (let i = 0; i < 7; i++) {
          const t = trades[i + 1];
          const royalty = tx.outputs[tx.outputs.length - 1 - i];
          expect(binToHex(royalty.lockingBytecode)).toBe(treasuryHex);
          expect(royalty.valueSatoshis).toBe(
            protocolCharge(buy ? t.supply : t.demand, i)
          );
        }
      }
    );
  }

it('builds creation and owner withdrawal templates for every tier', () => {
  const funding = {
    utxo: {
      address,
      tx_hash: 'bb'.repeat(32),
      tx_pos: 0,
      value: 200000000,
      height: 0,
      amount: 200000000,
    },
    addressIndex: 0,
    pathName: 'receive' as const,
    lockingBytecode: Uint8Array.of(0x51),
  };
  for (let level = 0; level < 7; level++) {
    const p = pool(level + 1, level);
    p.parameters.withdrawPublicKeyHash = derivePublicKeyHash(address);
    p.output.lockingBytecode = buildCauldronPoolV0LockingBytecode(p.parameters);
    const built = buildCauldronPoolDepositRequest({
      feeLevel: level,
      walletInputs: [
        {
          ...funding,
          utxo: {
            ...funding.utxo,
            token: { category: token, amount: 10000000n },
          },
        },
      ],
      withdrawPublicKeyHash: p.parameters.withdrawPublicKeyHash,
      tokenCategoryHex: token,
      tokenAmount: p.output.tokenAmount,
      bchAmountSatoshis: p.output.amountSatoshis,
      ownerAddress: address,
      changeAddress: address,
    });
    expect(built.poolOutput.lockingBytecode).toEqual(p.output.lockingBytecode);
    const withdraw = buildCauldronPoolWithdrawRequest({
      pool: p,
      ownerInput: funding,
      recipientAddress: address,
    });
    expect(() =>
      buildCauldronPoolWithdrawRequest({
        pool: pool(1, level),
        ownerInput: funding,
        recipientAddress: address,
      })
    ).toThrow('withdrawal key');
    expect(() =>
      buildCauldronPoolWithdrawRequest({
        pool: {
          ...p,
          parameters: { ...p.parameters, feeLevel: (level + 1) % 7 },
        },
        ownerInput: funding,
        recipientAddress: address,
      })
    ).toThrow('pool contract');
    const small = buildCauldronPoolWithdrawRequest({
      pool: { ...p, output: { ...p.output, amountSatoshis: 1000n } },
      ownerInput: funding,
      recipientAddress: address,
    });
    expect(small.settlementOutputs[0].valueSatoshis).toBe(1000n);
    expect(small.settlementOutputs[1].valueSatoshis).toBe(
      BigInt(funding.utxo.amount) - small.estimatedFeeSatoshis
    );
    const boundary = 1000n + small.estimatedFeeSatoshis;
    const withdrawAt = (amountSatoshis: bigint, amount = funding.utxo.amount) =>
      buildCauldronPoolWithdrawRequest({
        pool: { ...p, output: { ...p.output, amountSatoshis } },
        ownerInput: {
          ...funding,
          utxo: { ...funding.utxo, amount, value: amount },
        },
        recipientAddress: address,
      });
    for (const contribution of [0n, 1n]) {
      const result = withdrawAt(boundary - contribution);
      expect(result.estimatedFeeSatoshis).toBe(small.estimatedFeeSatoshis);
      expect(result.settlementOutputs.map((o) => o.valueSatoshis)).toEqual([
        1000n,
        BigInt(funding.utxo.amount) - contribution,
      ]);
    }
    expect(() => withdrawAt(1000n, 1)).toThrow(
      'Owner BCH input is insufficient'
    );
    expect(withdraw.sourceOutputs[0].lockingBytecode).toEqual(
      built.poolOutput.lockingBytecode
    );
    expect(withdraw.settlementOutputs[0].token?.amount).toBe(
      p.output.tokenAmount
    );
    expect(
      extractCauldronPoolV0ParametersFromUnlockingBytecode(
        buildCauldronPoolV0ExchangeUnlockingBytecode(p.parameters)
      )?.parameters
    ).toEqual(p.parameters);
  }
});

it('routes a small swap to Cauldron when its net price wins, then uses both pools at larger size', () => {
  const pools = [pool(1, 0), pool(2)];
  const small = planAggregatedTradeForTargetSupply(pools, 'bch', token, 10000n);
  expect(small?.trades.map((t) => t.pool.version)).toEqual(['0']);
  const large = planAggregatedTradeForTargetSupply(
    pools,
    'bch',
    token,
    10000000n
  );
  expect(new Set(large?.trades.map((t) => t.pool.version))).toEqual(
    new Set(['0', 'guanaco-v1'])
  );
  expect(large?.summary.supply).toBe(10000000n);
});

it('compares single-DEX fees against split routes when preparing merchant payments', () => {
  const pools = [pool(1, 0), pool(2)];
  const small = planMerchantTradeForTargetSupply(pools, 'bch', token, 10000n);
  expect(small?.trades.map((trade) => trade.pool.version)).toEqual(['0']);
  const larger = planMerchantTradeForTargetSupply(
    pools,
    'bch',
    token,
    10000000n
  );
  expect(new Set(larger?.trades.map((trade) => trade.pool.version))).toEqual(
    new Set(['guanaco-v1', '0'])
  );
  expect(larger?.summary.supply).toBe(10000000n);
});

it('reads paginated public pool snapshots and rejects a mismatched contract', async () => {
  const p = pool(1, 2);
  const row = {
    owner: binToHex(p.parameters.withdrawPublicKeyHash),
    category: token,
    feeLevel: 2,
    lockingBytecode: binToHex(p.output.lockingBytecode),
    protocol: 'guanaco',
    version: 'v1',
    txid: p.txHash,
    vout: 0,
    satoshis: '10000',
    tokenAmount: '500',
  };
  const page = (offset: number, entry: typeof row) =>
    Response.json({
      network: 'mainnet',
      state: 'live',
      total: 2,
      snapshot: 'a',
      offset,
      pools: [entry],
    });
  const fetchMock = vi.spyOn(globalThis, 'fetch');
  try {
    fetchMock
      .mockResolvedValueOnce(page(0, row))
      .mockResolvedValueOnce(page(1, { ...row, vout: 1 }));
    const found = await readGuanacoPools(token);
    expect(found.map((p) => p.outputIndex)).toEqual([0, 1]);
    expect(String(fetchMock.mock.calls[1][0])).toContain('snapshot=a');
    fetchMock
      .mockResolvedValueOnce(page(0, row))
      .mockResolvedValueOnce(new Response(null, { status: 409 }))
      .mockResolvedValueOnce(page(0, { ...row, vout: 3 }))
      .mockResolvedValueOnce(page(1, { ...row, vout: 4 }));
    expect((await readGuanacoPools(token)).map((p) => p.outputIndex)).toEqual([
      3, 4,
    ]);
    fetchMock.mockResolvedValueOnce(page(0, { ...row, lockingBytecode: '51' }));
    await expect(readGuanacoPools(token)).rejects.toThrow(
      'Invalid Guanaco pool output'
    );
  } finally {
    fetchMock.mockRestore();
  }
});

it('never allocates two shares of one outpoint returned by discovery', () => {
  const p = pool(1, 0);
  const quote = planAggregatedTradeForTargetSupply(
    [p, p],
    'bch',
    token,
    10000000n
  );
  expect(quote?.trades).toHaveLength(1);
  expect(quote?.summary.supply).toBe(10000000n);
});

it('prefers a complete exact-output fill over a better partial rate', () => {
  const small = pool(1);
  small.output.amountSatoshis = 1000n;
  small.output.tokenAmount = 1000000n;
  const target = 1100000n;
  const quote = planAggregatedTradeForTargetDemand(
    [small, pool(2, 0)],
    'bch',
    token,
    target
  );
  expect(quote?.summary.demand).toBe(target);
});

it('rejects oversized pool pages before parsing JSON', async () => {
  const stub = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response(' '.repeat(1024 * 1024 + 1)));
  try {
    await expect(readGuanacoPools(token)).rejects.toThrow('size limit');
  } finally {
    stub.mockRestore();
  }
});

it('shares one mainnet snapshot across clients while isolating chipnet', async () => {
  clearCauldronApiCache();
  const stub = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
    Response.json({
      network: 'mainnet',
      state: 'live',
      total: 0,
      snapshot: 'block-a',
      offset: 0,
      pools: [],
    })
  );
  try {
    const a = new CauldronApiClient(Network.MAINNET);
    const b = new CauldronApiClient(Network.MAINNET);
    const pending = a.listGuanacoPools();
    expect(b.listGuanacoPools()).toBe(pending);
    expect(
      await new CauldronApiClient(Network.CHIPNET).listGuanacoPools()
    ).toEqual([]);
    expect(await pending).toEqual([]);
    expect(await b.listGuanacoPools()).toEqual([]);
    expect(stub).toHaveBeenCalledTimes(1);
  } finally {
    stub.mockRestore();
    clearCauldronApiCache();
  }
});

it('rejects quotes that would overflow the successor CashToken reserve', () => {
  const p = pool(1, 1);
  p.output.tokenAmount = 0x7fffffffffffffffn - 1n;
  const pair = createCauldronPoolPair(p, token, 'bch');
  expect(calcCauldronTradeWithTargetSupply(pair, 1000000000000000n)).toBeNull();
  expect(calcCauldronTradeWithTargetDemand(pair, 10000n)).toBeNull();
});

it('finds the largest executable token sale even if fees prevent reaching the reserve floor', () => {
  const p = pool(1, 0);
  const liquidity = analyzeCauldronDirectionLiquidity([p], token, 'bch');
  const pair = createCauldronPoolPair(p, token, 'bch');
  expect(liquidity.maxSupply).toBeGreaterThan(0n);
  expect(
    calcCauldronTradeWithTargetDemand(pair, liquidity.maxDemand)?.supply
  ).toBe(liquidity.maxSupply);
  expect(
    calcCauldronTradeWithTargetDemand(pair, liquidity.maxDemand + 1n)
  ).toBeNull();
});
// A P2SH32 successor needs 3 sats per byte, including the 1/3/5-byte FT amount.
it.each([
  [252n, 681n],
  [253n, 687n],
  [65535n, 687n],
  [65536n, 693n],
])(
  'pins the dust boundary for %s successor token units',
  (units, threshold) => {
    const p = pool(1, 0);
    p.output.amountSatoshis = 546n;
    // At this supply the fee rounds to zero and ceil(k / threshold) = units.
    p.output.tokenAmount = (units * threshold) / 546n;
    const pair = createCauldronPoolPair(p, 'bch', token);
    const supply = threshold - 546n;
    const trade = calcCauldronTradeWithTargetSupply(pair, supply);
    expect(trade?.supply).toBe(supply);
    expect(trade?.demand).toBe(p.output.tokenAmount - units);
    expect(calcCauldronTradeWithTargetSupply(pair, supply - 1n)).toBeNull();
  }
);

it('rejects a dust successor while allowing a larger swap from the same pool', () => {
  const p = pool(1, 0);
  p.output.amountSatoshis = 546n;
  const pair = createCauldronPoolPair(p, 'bch', token);
  expect(calcCauldronTradeWithTargetSupply(pair, 1n)).toBeNull();
  expect(calcCauldronTradeWithTargetSupply(pair, 300n)).not.toBeNull();
});

it('propagates the only indexer failure on chipnet and preserves partial discovery on mainnet', async () => {
  const client = {
    listActivePools: vi.fn().mockRejectedValue(new Error('indexer offline')),
    listGuanacoPools: vi.fn().mockResolvedValue([]),
  } as unknown as CauldronApiClient;
  await expect(
    fetchNormalizedCauldronPools(Network.CHIPNET, client, token)
  ).rejects.toThrow('indexer offline');
  await expect(
    fetchNormalizedCauldronPools(Network.MAINNET, client, token)
  ).resolves.toEqual([]);
});
