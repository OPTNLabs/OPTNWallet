import { buildCauldronPoolV0LockingBytecode } from '../../../../services/cauldron/script';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

import MerchantPayApp from '../MerchantPayApp';
import { Network } from '../../../../state/slices/networkSlice';
import {
  buildMerchantPaymentRequest,
  planMerchantTargetPayment,
} from '../merchantPayRequest';
import { toTokenAwareCashAddress } from '../../../../utils/cashAddress';
import { CAULDRON_NATIVE_BCH } from '../../../../services/cauldron';
import { I18nContext } from '../../../../i18n/I18nContext';
import { translate } from '../../../../i18n/translate';
import { AddonModuleI18nProvider } from '../../../../i18n/AddonModuleI18nProvider';

vi.mock('react-router-dom', () => ({
  useLocation: () => ({ pathname: '/apps/merchant-pay' }),
  useNavigate: () => vi.fn(),
}));

vi.mock('react-redux', () => ({
  useSelector: (selector: (state: unknown) => unknown) =>
    selector({
      wallet_id: { currentWalletId: 1 },
      preferences: { locale: 'en' },
    }),
}));

vi.mock('../../../../state/selectors/networkSelectors', () => ({
  selectCurrentNetwork: () => 'mainnet',
}));

vi.mock('../../../../components/ui/WalletScreen', () => ({
  default: ({
    children,
    scrollable,
    maxWidthClassName,
  }: {
    children: ReactNode;
    scrollable?: boolean;
    maxWidthClassName?: string;
  }) => (
    <div
      data-scrollable={String(scrollable)}
      data-max-width={maxWidthClassName}
    >
      {children}
    </div>
  ),
}));

vi.mock('../../../../services/cauldron', () => ({
  CAULDRON_NATIVE_BCH: 'bch',
  CauldronApiClient: class {},
  buildCauldronPoolV0ExchangeUnlockingBytecode: vi.fn(
    () => new Uint8Array([0x51])
  ),
  fetchNormalizedCauldronPools: vi.fn(),
  planAggregatedTradeForTargetSupply: vi.fn((pools, supply, demand, amount) => {
    const pool = pools[0];
    if (!pool) return null;
    const trade = {
      supplyTokenId: supply,
      demandTokenId: demand,
      supply: amount,
      demand: 1_000n,
      tradeFee: 10n,
      pool,
    };
    return {
      trades: [trade],
      summary: {
        supply: trade.supply,
        demand: trade.demand,
        tradeFee: trade.tradeFee,
        rateNumerator: 1n,
        rateDenominator: 1n,
      },
    };
  }),
  planMerchantTradeForTargetSupply: vi.fn((pools, supply, demand, amount) => {
    const pool = pools[0];
    if (!pool) return null;
    const trade = {
      supplyTokenId: supply,
      demandTokenId: demand,
      supply: amount,
      demand: 1_000n,
      tradeFee: 10n,
      pool,
    };
    return {
      trades: [trade],
      summary: {
        supply: trade.supply,
        demand: trade.demand,
        tradeFee: trade.tradeFee,
        rateNumerator: 1n,
        rateDenominator: 1n,
      },
    };
  }),
  planMerchantTradeForTargetDemand: vi.fn((pools, _supply, demand, amount) => {
    const pool = pools[0];
    if (!pool) return null;
    const trade = {
      supplyTokenId: CAULDRON_NATIVE_BCH,
      demandTokenId: demand,
      supply: 8_400_000n,
      demand: amount,
      tradeFee: 10n,
      pool,
    };
    return {
      trades: [trade],
      summary: {
        supply: trade.supply,
        demand: trade.demand,
        tradeFee: trade.tradeFee,
        rateNumerator: 1n,
        rateDenominator: 1n,
      },
    };
  }),
}));

vi.mock('../../cauldron/preflight', () => ({
  fetchCurrentCauldronPools: vi.fn(async () => []),
  fetchCurrentLiquidityPoolsFromChain: vi.fn(async ({ quotedPools }) => ({
    currentPools: quotedPools,
    missingQuotedPoolCount: 0,
  })),
  fetchCurrentQuotedPoolsFromChain: vi.fn(async ({ quotedPools }) => ({
    resolvedPools: quotedPools,
    missingQuotedPoolCount: 0,
  })),
}));

vi.mock('../../../../services/cauldron/amount', () => ({
  parseDecimalToAtomic: () => 0n,
}));

vi.mock('../../shared/useSmoothResetTransition', () => ({
  useSmoothResetTransition: () => ({
    contentClassName: '',
    runSmoothReset: async (task: () => void) => task(),
  }),
}));

describe('MerchantPayApp', () => {
  it('quotes the merchant price and splits the BCH payment by ratio', () => {
    const targetPlan = planMerchantTargetPayment({
      pools: [{} as never],
      merchantAsset: 'token',
      incomingAsset: 'bch',
      merchantAmountAtomic: 1_000n,
      conversionBps: 5_000n,
      stablecoinTokenId: 'aa'.repeat(32),
    });

    expect(targetPlan?.planned?.summary.demand).toBe(1_000n);
    expect(targetPlan?.customerPaysAtomic).toBe(8_400_000n);
    expect(targetPlan?.directIncomingAmountAtomic).toBe(4_200_000n);
  });

  it('keeps the conversion ratio available when the merchant price is BCH', () => {
    const targetPlan = planMerchantTargetPayment({
      pools: [{} as never],
      merchantAsset: 'bch',
      incomingAsset: 'bch',
      merchantAmountAtomic: 1_000n,
      conversionBps: 5_000n,
      stablecoinTokenId: 'aa'.repeat(32),
    });

    expect(targetPlan?.planned?.summary.supply).toBe(500n);
    expect(targetPlan?.planned?.summary.demand).toBe(1_000n);
    expect(targetPlan?.customerPaysAtomic).toBe(1_000n);
    expect(targetPlan?.directIncomingAmountAtomic).toBe(500n);
  });

  it('handles zero conversion without requiring a route or dividing by zero', () => {
    const targetPlan = planMerchantTargetPayment({
      pools: [],
      merchantAsset: 'bch',
      incomingAsset: 'bch',
      merchantAmountAtomic: 1_000n,
      conversionBps: 0n,
      stablecoinTokenId: 'aa'.repeat(32),
    });

    expect(targetPlan).toEqual({
      planned: null,
      customerPaysAtomic: 1_000n,
      directIncomingAmountAtomic: 1_000n,
      conversionBps: 0n,
    });
  });

  it('can quote a PUSD price with zero conversion using the BCH equivalent', () => {
    const targetPlan = planMerchantTargetPayment({
      pools: [{} as never],
      merchantAsset: 'token',
      incomingAsset: 'bch',
      merchantAmountAtomic: 1_000n,
      conversionBps: 0n,
      stablecoinTokenId: 'aa'.repeat(32),
    });

    expect(targetPlan).toEqual({
      planned: null,
      customerPaysAtomic: 8_400_000n,
      directIncomingAmountAtomic: 8_400_000n,
      conversionBps: 0n,
    });
  });

  it('uses a direct payment when both assets match', () => {
    const targetPlan = planMerchantTargetPayment({
      pools: [],
      merchantAsset: 'token',
      incomingAsset: 'token',
      merchantAmountAtomic: 500n,
      conversionBps: 10_000n,
      stablecoinTokenId: 'aa'.repeat(32),
    });

    expect(targetPlan).toEqual({
      planned: null,
      customerPaysAtomic: 500n,
      directIncomingAmountAtomic: 500n,
      conversionBps: 0n,
    });
  });

  it('renders the merchant screen without enabling wallet scrolling', () => {
    const html = renderToStaticMarkup(
      <I18nContext.Provider
        value={{
          locale: 'en',
          setLocale: vi.fn(),
          t: (key, values) => translate('en', key, values),
        }}
      >
        <AddonModuleI18nProvider moduleId="merchant-pay">
          <MerchantPayApp
            sdk={{ wallet: { listAddresses: vi.fn() } } as never}
            manifest={{ id: 'optn.builtin.merchant-pay' } as never}
            app={{ name: 'Merchant Pay' } as never}
          />
        </AddonModuleI18nProvider>
      </I18nContext.Provider>
    );

    expect(html).toContain('data-scrollable="false"');
    expect(html).toContain('PUSD');
    expect(html).toContain('Customer pays');
    expect(html).toContain('Merchant receives');
    expect(html).toContain('merchant-settlement-toggle');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('merchant-conversion-slider');
    expect(html).toContain('Request payment');
    expect(html).toContain('Request 0.00 PUSD');
  });

  it('builds a merchant transaction proposal from the current LP route', async () => {
    const tokenId =
      'b38a33f750f84c5c169a6f23cb873e6e79605021585d4f3408789689ed87f366';
    const pool = {
      version: '0' as const,
      parameters: { withdrawPublicKeyHash: new Uint8Array(20) },
      txHash: 'bb'.repeat(32),
      outputIndex: 0,
      ownerPublicKeyHash: null,
      ownerAddress: null,
      poolId: null,
      output: {
        amountSatoshis: 10_000_000n,
        tokenCategory: tokenId,
        tokenAmount: 10_000n,
        lockingBytecode: buildCauldronPoolV0LockingBytecode({
          withdrawPublicKeyHash: new Uint8Array(20),
        }),
      },
    };
    const trade = {
      supplyTokenId: CAULDRON_NATIVE_BCH,
      demandTokenId: tokenId,
      supply: 8_400_000n,
      demand: 1_000n,
      tradeFee: 10n,
      pool,
    };
    const request = await buildMerchantPaymentRequest({
      sdk: {
        utxos: {
          listForAddress: vi.fn(async () => [
            {
              address: 'bitcoincash:qpm2qsznhks23z7629mms6s4cwef74vcwvy22gdx6a',
              tokenAddress:
                'bitcoincash:qpm2qsznhks23z7629mms6s4cwef74vcwvy22gdx6a',
              tx_hash: 'aa'.repeat(32),
              tx_pos: 1,
              value: 12_345,
              amount: 12_345,
              height: 12,
            },
          ]),
        },
        wallet: {
          listAddresses: vi.fn(async () => [
            {
              address: 'bitcoincash:qpm2qsznhks23z7629mms6s4cwef74vcwvy22gdx6a',
            },
          ]),
        },
      } as never,
      currentNetwork: Network.MAINNET,
      selectedStablecoin: {
        tokenId,
        symbol: 'MUSD',
        name: 'Moria USD',
        decimals: 2,
      },
      draftQuote: {
        createdAt: 1_000_000,
        expiresAt: Date.now() + 120_000,
        merchantReceivesAtomic: 1_000n,
        merchantReceivesDisplay: '10.00 MUSD',
        customerPaysSats: 8_400_000n,
        customerPaysDisplay: '0.084 BCH',
        routePoolCount: 2,
        quoteProtectionBps: 100n,
        trades: [trade],
      },
    });

    expect(request.merchantReceivesDisplay).toBe('10.00 MUSD');
    expect(request.customerPaysDisplay).toBe('0.084 BCH');
    expect(request.merchantAddress).toBe(
      toTokenAwareCashAddress(
        'bitcoincash:qpm2qsznhks23z7629mms6s4cwef74vcwvy22gdx6a'
      )
    );
    expect(request.proposal.kind).toBe('cauldron-merchant-payment-proposal');
    expect(request.proposal.route.trades[0]?.pool.txHash).toBe('bb'.repeat(32));
    expect(request.proposalPayload.length).toBeGreaterThan(0);
    expect(request.detailsText).toContain('OPTN Merchant transaction proposal');
    expect(request.detailsText).toContain('Quote protection: 1.00%');
    expect(request.merchantAddressBaselineOutpoints).toEqual([
      `${'aa'.repeat(32)}:1`,
    ]);

    const refreshedRequest = await buildMerchantPaymentRequest({
      sdk: {
        utxos: {
          listForAddress: vi.fn(async () => []),
        },
        wallet: {
          listAddresses: vi.fn(async () => [
            {
              address: 'bitcoincash:qpm2qsznhks23z7629mms6s4cwef74vcwvy22gdx6a',
            },
          ]),
        },
      } as never,
      currentNetwork: Network.MAINNET,
      merchantAddress: request.merchantAddress,
      selectedStablecoin: {
        tokenId,
        symbol: 'MUSD',
        name: 'Moria USD',
        decimals: 2,
      },
      draftQuote: {
        createdAt: Date.now(),
        expiresAt: Date.now() + 120_000,
        merchantReceivesAtomic: 1_000n,
        merchantReceivesDisplay: '10.00 MUSD',
        exactTokenDemand: 1_000n,
        customerPaysSats: 8_500_000n,
        customerPaysDisplay: '0.085 BCH',
        routePoolCount: 2,
        quoteProtectionBps: 100n,
        trades: [trade],
      },
    });
    expect(refreshedRequest.customerPaysDisplay).toBe('0.084 BCH');
    expect(refreshedRequest.proposal.maxBchSats).toBe(8_400_000n);
    expect(refreshedRequest.proposal.route.summary.supply).toBe(8_400_000n);
    expect(refreshedRequest.proposal.merchantTokenAmountAtomic).toBe(1_000n);
    expect(refreshedRequest.merchantAddress).toBe(request.merchantAddress);
  });
});
