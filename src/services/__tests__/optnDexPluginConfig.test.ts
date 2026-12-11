import { afterEach, describe, expect, it } from 'vitest';
import {
  binToHex,
  createVirtualMachineBCH,
  hexToBin,
  lockingBytecodeToCashAddress,
  privateKeyToP2pkhLockingBytecode,
} from '@bitauth/libauth';
import {
  CAULDRON_NATIVE_BCH,
  OPTN_DEX_PLUGIN_ADDRESS_PLACEHOLDER,
  OPTN_DEX_PLUGIN_CONFIG,
  buildCauldronMerchantDirectPaymentRequest,
  buildCauldronMerchantPaymentRequest,
  buildCauldronPoolV0LockingBytecode,
  buildCauldronTradeRequest,
  buildOptnDexPluginOutputs,
  calcCauldronTradeWithTargetSupply,
  calculateOptnDexPluginTotalSatoshis,
  createCauldronPoolPair,
  resolveActiveOptnDexRecipients,
  toCauldronPoolTrade,
  type CauldronPool,
  type OptnDexPluginConfig,
} from '../cauldron';
import { protocolCharge, treasuryHex } from '../cauldron/guanaco';
import { DUST } from '../../utils/constants';

function deriveAddress(
  seedByte: number,
  prefix: 'bitcoincash' | 'bchtest' = 'bitcoincash'
): { address: string; lockingBytecode: Uint8Array } {
  const privateKey = new Uint8Array(32).fill(seedByte);
  const lockingBytecode = privateKeyToP2pkhLockingBytecode({
    privateKey,
    throwErrors: true,
  });
  const encoded = lockingBytecodeToCashAddress({
    prefix,
    bytecode: lockingBytecode,
  });
  if (typeof encoded === 'string') {
    throw new Error(encoded);
  }
  return {
    address: encoded.address,
    lockingBytecode,
  };
}

const TOKEN_CATEGORY = 'ab'.repeat(32);

function makePool(id: number, level?: number): CauldronPool {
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
      amountSatoshis: 100_000_000n,
      tokenCategory: TOKEN_CATEGORY,
      tokenAmount: 10_000_000n,
      lockingBytecode: buildCauldronPoolV0LockingBytecode(parameters),
    },
  };
}

const trader = deriveAddress(1);
const merchant = deriveAddress(2);
const chipnetTrader = deriveAddress(3, 'bchtest');
const recipientA = deriveAddress(11);
const recipientB = deriveAddress(12);
const recipientC = deriveAddress(13);

const TEST_PLUGIN_CONFIG: OptnDexPluginConfig = {
  bps: 25n,
  maxUsd: 1,
  maxSatoshis: 0n,
  recipients: [
    { id: 'CyberAshven', address: recipientA.address },
    { id: 'Lightswarm', address: recipientB.address },
    { id: 'SayoshiNakamario', address: recipientC.address },
  ],
};

const envBackup: Array<{ key: string; value: string | undefined }> = [];

function setTestEnv(key: string, value: string) {
  envBackup.push({ key, value: process.env[key] });
  process.env[key] = value;
}

afterEach(() => {
  while (envBackup.length > 0) {
    const entry = envBackup.pop()!;
    if (entry.value === undefined) {
      delete process.env[entry.key];
    } else {
      process.env[entry.key] = entry.value;
    }
  }
});

describe('optnDexPluginConfig', () => {
  it('configures CyberAshven and Lightswarm while keeping SayoshiNakamario as placeholder', () => {
    expect(OPTN_DEX_PLUGIN_CONFIG.bps).toBe(25n);
    expect(OPTN_DEX_PLUGIN_CONFIG.maxUsd).toBe(1);
    expect(OPTN_DEX_PLUGIN_CONFIG.recipients.map((r) => r.id)).toEqual([
      'CyberAshven',
      'Lightswarm',
      'SayoshiNakamario',
    ]);
    expect(OPTN_DEX_PLUGIN_CONFIG.recipients[0]?.address).toBe(
      'bitcoincash:qq7zv4hntp8rfx55eryvtwu2znhn8j33c5arwcggwq'
    );
    expect(OPTN_DEX_PLUGIN_CONFIG.recipients[1]?.address).toBe(
      'bitcoincash:qqnegf8gy3pjh2w2ydj4frc300ckef0n5vte8lxc9f'
    );
    expect(OPTN_DEX_PLUGIN_CONFIG.recipients[2]?.address).toBe(
      OPTN_DEX_PLUGIN_ADDRESS_PLACEHOLDER
    );
    expect(
      resolveActiveOptnDexRecipients(OPTN_DEX_PLUGIN_CONFIG, false).map(
        (r) => r.id
      )
    ).toEqual(['CyberAshven', 'Lightswarm']);
    expect(
      buildOptnDexPluginOutputs({
        recipientAddress: trader.address,
        netBchTradeSatoshis: 10_000_000n,
        bchUsdPrice: null,
        rotationSeed: 'seed:0',
        config: OPTN_DEX_PLUGIN_CONFIG,
        useEnvOverrides: false,
      }).map((o) => o.valueSatoshis)
    ).toEqual([12_500n, 12_500n]);
    expect(
      buildOptnDexPluginOutputs({
        recipientAddress: trader.address,
        netBchTradeSatoshis: 100_000_000n,
        bchUsdPrice: 500,
        rotationSeed: 'seed:0',
        config: {
          bps: 25n,
          maxUsd: 1,
          maxSatoshis: 0n,
          recipients: [
            { id: 'p1', address: OPTN_DEX_PLUGIN_ADDRESS_PLACEHOLDER },
            { id: 'p2', address: OPTN_DEX_PLUGIN_ADDRESS_PLACEHOLDER },
          ],
        },
        useEnvOverrides: false,
      })
    ).toEqual([]);
  });

  it('computes 0.25% with USD cap, satoshi cap, and dust floor', () => {
    expect(
      calculateOptnDexPluginTotalSatoshis({
        netBchTradeSatoshis: 10_000_000n,
        bps: 25n,
        maxUsd: 1,
        maxSatoshis: 0n,
        bchUsdPrice: null,
      })
    ).toBe(25_000n);

    // At $500/BCH, $1 cap is 200,000 sats; 0.25% of 1 BCH (250,000 sats) is capped.
    expect(
      calculateOptnDexPluginTotalSatoshis({
        netBchTradeSatoshis: 100_000_000n,
        bps: 25n,
        maxUsd: 1,
        maxSatoshis: 0n,
        bchUsdPrice: 500,
      })
    ).toBe(200_000n);

    expect(
      calculateOptnDexPluginTotalSatoshis({
        netBchTradeSatoshis: 100_000_000n,
        bps: 25n,
        maxUsd: 0,
        maxSatoshis: 50_000n,
        bchUsdPrice: null,
      })
    ).toBe(50_000n);

    // 200,000 * 25 / 10,000 = 500 sats < DUST (546) -> omitted.
    expect(
      calculateOptnDexPluginTotalSatoshis({
        netBchTradeSatoshis: 200_000n,
        bps: 25n,
        maxUsd: 1,
        maxSatoshis: 0n,
        bchUsdPrice: null,
      })
    ).toBe(0n);
  });

  it('validates mainnet addresses, deduplicates, splits evenly, and rotates deterministically near dust', () => {
    const active = resolveActiveOptnDexRecipients(
      {
        bps: 25n,
        maxUsd: 1,
        maxSatoshis: 0n,
        recipients: [
          { id: 'placeholder', address: OPTN_DEX_PLUGIN_ADDRESS_PLACEHOLDER },
          { id: 'chipnet', address: chipnetTrader.address },
          { id: 'invalid', address: 'bitcoincash:notvalid' },
          { id: 'a1', address: recipientA.address },
          { id: 'a2-dup', address: recipientA.address },
          { id: 'b', address: recipientB.address },
          { id: 'c', address: recipientC.address },
        ],
      },
      false
    );
    expect(active.map((r) => r.id)).toEqual(['a1', 'b', 'c']);

    // Skips when settlement recipient is chipnet.
    expect(
      buildOptnDexPluginOutputs({
        recipientAddress: chipnetTrader.address,
        netBchTradeSatoshis: 10_000_000n,
        config: TEST_PLUGIN_CONFIG,
        useEnvOverrides: false,
      })
    ).toEqual([]);

    // 1,000,000 * 0.25% = 2,500 sats >= 3 * 546 -> 834, 833, 833.
    const splitOutputs = buildOptnDexPluginOutputs({
      recipientAddress: trader.address,
      netBchTradeSatoshis: 1_000_000n,
      config: TEST_PLUGIN_CONFIG,
      useEnvOverrides: false,
    });
    expect(splitOutputs.map((o) => o.valueSatoshis)).toEqual([834n, 833n, 833n]);

    // 400,000 * 0.25% = 1,000 sats (< 3 * 546, >= 546) -> deterministic 1-of-3 rotation.
    const rot1 = buildOptnDexPluginOutputs({
      recipientAddress: trader.address,
      netBchTradeSatoshis: 400_000n,
      rotationSeed: `${'01'.repeat(32)}:0`,
      config: TEST_PLUGIN_CONFIG,
      useEnvOverrides: false,
    });
    const rot2 = buildOptnDexPluginOutputs({
      recipientAddress: trader.address,
      netBchTradeSatoshis: 400_000n,
      rotationSeed: `${'01'.repeat(32)}:0`,
      config: TEST_PLUGIN_CONFIG,
      useEnvOverrides: false,
    });
    expect(rot1).toHaveLength(1);
    expect(rot1[0].valueSatoshis).toBe(1000n);
    expect(rot1[0].valueSatoshis >= BigInt(DUST)).toBe(true);
    expect(binToHex(rot1[0].lockingBytecode)).toBe(
      binToHex(rot2[0].lockingBytecode)
    );
  });

  for (const buy of [true, false]) {
    it(
      'executes libauth VM for all seven Guanaco tiers + Cauldron with 3 recipients, buy=' +
        buy,
      () => {
        const input = buy ? CAULDRON_NATIVE_BCH : TOKEN_CATEGORY;
        const output = buy ? TOKEN_CATEGORY : CAULDRON_NATIVE_BCH;
        const trades = [undefined, 0, 1, 2, 3, 4, 5, 6].map((level, index) => {
          const p = makePool(index + 1, level);
          const pair = createCauldronPoolPair(p, input, output);
          const quote = calcCauldronTradeWithTargetSupply(
            pair,
            buy ? 1_000_000n : 100_000n
          )!;
          return toCauldronPoolTrade(p, input, output, quote);
        });

        const built = buildCauldronTradeRequest({
          poolTrades: trades,
          recipientAddress: trader.address,
          changeAddress: trader.address,
          optnPluginConfig: TEST_PLUGIN_CONFIG,
          bchUsdPrice: null,
          walletInputs: [
            {
              utxo: {
                address: trader.address,
                tx_hash: 'bb'.repeat(32),
                tx_pos: 0,
                value: buy ? 200_000_000 : 1_000_000,
                height: 0,
                amount: buy ? 200_000_000 : 1_000_000,
                ...(buy
                  ? {}
                  : { token: { category: TOKEN_CATEGORY, amount: 10_000_000n } }),
              },
              addressIndex: 0,
              pathName: 'receive',
              lockingBytecode: trader.lockingBytecode,
            },
          ],
        });

        expect((built.platformFeeSatoshis ?? 0n) > 0n).toBe(true);

        const tx = built.signRequest.transaction.transaction;
        if (typeof tx === 'string') {
          throw new Error('Expected unsigned transaction template');
        }

        const vm = createVirtualMachineBCH();
        for (let i = 0; i < trades.length; i += 1) {
          const state = vm.evaluate({
            inputIndex: i,
            sourceOutputs: built.sourceOutputs,
            transaction: tx,
          });
          expect(vm.stateSuccess(state)).toBe(true);
        }

        // Verify Guanaco tail royalties stay intact at the end of outputs.
        const royaltyStart = tx.outputs.length - 7;
        for (let i = 0; i < 7; i += 1) {
          const trade = trades[i + 1];
          const royalty = tx.outputs[tx.outputs.length - 1 - i];
          expect(binToHex(royalty.lockingBytecode)).toBe(treasuryHex);
          expect(royalty.valueSatoshis).toBe(
            protocolCharge(buy ? trade.supply : trade.demand, i)
          );
        }

        // Verify the 3 OPTN plugin outputs sit immediately before Guanaco royalties.
        const optnOutputs = tx.outputs.slice(royaltyStart - 3, royaltyStart);
        expect(optnOutputs.map((o) => binToHex(o.lockingBytecode))).toEqual([
          binToHex(recipientA.lockingBytecode),
          binToHex(recipientB.lockingBytecode),
          binToHex(recipientC.lockingBytecode),
        ]);
        const optnSum = optnOutputs.reduce((sum, o) => sum + o.valueSatoshis, 0n);
        expect(optnSum).toBe(built.platformFeeSatoshis);
        for (const out of optnOutputs) {
          expect(out.valueSatoshis >= BigInt(DUST)).toBe(true);
        }

        // Verify fee balance and net BCH settlement output on Token -> BCH.
        const totalInputs = built.sourceOutputs.reduce(
          (sum, source) => sum + source.valueSatoshis,
          0n
        );
        const totalOutputs = tx.outputs.reduce(
          (sum, out) => sum + out.valueSatoshis,
          0n
        );
        const actualFee = totalInputs - totalOutputs;
        expect(actualFee >= built.estimatedFeeSatoshis).toBe(true);
        expect(actualFee < built.estimatedFeeSatoshis + BigInt(DUST)).toBe(true);

        if (!buy) {
          const bchProceedsOutput = tx.outputs[trades.length];
          expect(bchProceedsOutput.valueSatoshis).toBe(
            built.totalDemand - (built.platformFeeSatoshis ?? 0n)
          );
        }
      }
    );
  }

  it('excludes plugin outputs from all merchant payment paths even when env overrides are active', () => {
    setTestEnv('VITE_OPTN_DEX_RECIPIENT_CYBERASHVEN', recipientA.address);
    const p = makePool(1, 0);
    const pair = createCauldronPoolPair(p, CAULDRON_NATIVE_BCH, TOKEN_CATEGORY);
    const quote = calcCauldronTradeWithTargetSupply(pair, 1_000_000n)!;
    const trade = toCauldronPoolTrade(p, CAULDRON_NATIVE_BCH, TOKEN_CATEGORY, quote);
    const walletInput = {
      utxo: {
        address: trader.address,
        tx_hash: 'cc'.repeat(32),
        tx_pos: 0,
        value: 50_000_000,
        height: 0,
        amount: 50_000_000,
      },
      addressIndex: 0,
      pathName: 'receive' as const,
      lockingBytecode: trader.lockingBytecode,
    };

    const cauldronMerchantNoTerms = buildCauldronMerchantPaymentRequest({
      poolTrades: [trade],
      walletInputs: [walletInput],
      merchantAddress: merchant.address,
      changeAddress: trader.address,
    });
    expect(cauldronMerchantNoTerms.platformFeeSatoshis).toBe(0n);

    const cauldronMerchantWithTerms = buildCauldronMerchantPaymentRequest({
      poolTrades: [trade],
      walletInputs: [walletInput],
      merchantAddress: merchant.address,
      changeAddress: trader.address,
      merchantPaymentTerms: {
        incomingAsset: 'bch',
        incomingAmountAtomic: trade.supply,
        directIncomingAmountAtomic: 0n,
        merchantBchAmountSatoshis: 0n,
        merchantTokenAmountAtomic: trade.demand,
      },
    });
    expect(cauldronMerchantWithTerms.platformFeeSatoshis).toBe(0n);

    const directMerchant = buildCauldronMerchantDirectPaymentRequest({
      walletInputs: [walletInput],
      merchantAddress: merchant.address,
      changeAddress: trader.address,
      paymentAsset: 'bch',
      amountAtomic: 500_000n,
    });
    expect(directMerchant.platformFeeSatoshis).toBe(0n);

    for (const req of [
      cauldronMerchantNoTerms,
      cauldronMerchantWithTerms,
      directMerchant,
    ]) {
      const tx = req.signRequest.transaction.transaction;
      if (typeof tx === 'string') throw new Error('Expected tx template');
      const recipientHex = binToHex(recipientA.lockingBytecode);
      expect(
        tx.outputs.some((out) => binToHex(out.lockingBytecode) === recipientHex)
      ).toBe(false);
    }
  });
});
