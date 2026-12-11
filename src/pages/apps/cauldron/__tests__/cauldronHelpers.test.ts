import { binToHex, cashAddressToLockingBytecode } from '@bitauth/libauth';
import { buildCauldronPoolV0LockingBytecode } from '../../../../services/cauldron/script';
import { derivePublicKeyHash } from '../../../../utils/derivePublicKeyHash';
import { describe, expect, it, vi } from 'vitest';
import OutboundTransactionTracker from '../../../../services/OutboundTransactionTracker';
import { CauldronApiClient } from '../../../../services/cauldron/api';
import { Network } from '../../../../state/slices/networkSlice';
import {
  fetchWalletCreatedCauldronPools,
  deserializePendingWalletPoolPositions,
  serializeForStorage,
  getTradeNetworkFee,
  getMerchantWalletBchDebit,
  parseWalletOwnedChainPools,
  resolvePoolWithdrawalOwnerAddress,
  formatTimestamp,
  getCreatedWalletPoolsStorageKey,
  getWalletPoolsStorageKey,
  shortTokenId,
} from '../cauldronHelpers';

describe('cauldronHelpers', () => {
  it('shows the fee actually paid and excludes BCH and token change from the wallet debit', () => {
    const changeAddress =
      'bitcoincash:qpm2qsznhks23z7629mms6s4cwef74vcwvy22gdx6a';
    const change = cashAddressToLockingBytecode(changeAddress);
    if (typeof change === 'string') throw new Error(change);
    const settlementOutputs = [
      { lockingBytecode: Uint8Array.of(1), valueSatoshis: 11000n },
      { lockingBytecode: change.bytecode, valueSatoshis: 600n },
      { lockingBytecode: change.bytecode, valueSatoshis: 87654n },
      { lockingBytecode: Uint8Array.of(2), valueSatoshis: 546n },
    ];
    const built = {
      walletInputs: [{ utxo: { value: 100000n } }],
      sourceOutputs: [{ valueSatoshis: 100000n }],
      signRequest: {
        transaction: { transaction: { outputs: settlementOutputs } },
      },
      changeAddress,
      settlementOutputs,
    } as unknown as Parameters<typeof getTradeNetworkFee>[0];
    expect(getTradeNetworkFee(built)).toBe(200n);
    expect(getMerchantWalletBchDebit(built)).toBe(11746n);
  });

  it('restores the owner, script and exact fee tier of a cached Guanaco pool', () => {
    const parameters = {
      withdrawPublicKeyHash: Uint8Array.from({ length: 20 }, (_, i) => i),
      feeLevel: 0,
    };
    const lockingBytecode = buildCauldronPoolV0LockingBytecode(parameters);
    const raw = serializeForStorage([
      {
        pool: {
          version: 'guanaco-v1',
          parameters,
          output: { lockingBytecode, tokenAmount: 27n },
        },
      },
    ]);
    const [position] = deserializePendingWalletPoolPositions(raw);
    expect(position.pool.parameters).toEqual(parameters);
    expect(position.pool.output.lockingBytecode).toEqual(lockingBytecode);
    expect(position.pool.output.tokenAmount).toEqual(27n);
  });

  it('keeps the shared token id shortening stable', () => {
    expect(shortTokenId('0123456789abcdef')).toBe('0123...cdef');
  });

  it('formats timestamps consistently', () => {
    const value = formatTimestamp(1);
    expect(typeof value).toBe('string');
    expect(value.length).toBeGreaterThan(0);
  });

  it('recovers owned Guanaco pools at the correct tier and rejects a different contract', () => {
    const ownerAddress =
      'bitcoincash:qpm2qsznhks23z7629mms6s4cwef74vcwvy22gdx6a';
    const withdrawPublicKeyHash = derivePublicKeyHash(ownerAddress);
    expect(
      resolvePoolWithdrawalOwnerAddress({
        addresses: [{ address: ownerAddress }],
        withdrawPublicKeyHash,
      })
    ).toBe(ownerAddress);
    expect(
      resolvePoolWithdrawalOwnerAddress({
        addresses: [{ address: ownerAddress }],
        withdrawPublicKeyHash: new Uint8Array(20),
      })
    ).toBe('');
    for (let feeLevel = 0; feeLevel < 7; feeLevel++) {
      const parameters = { withdrawPublicKeyHash, feeLevel };
      const rows = [
        {
          transaction_hash: 'ab'.repeat(32),
          output_index: 2,
          value_satoshis: '12000',
          fungible_token_amount: '450',
          token_category: 'cd'.repeat(32),
          locking_bytecode: binToHex(
            buildCauldronPoolV0LockingBytecode(parameters)
          ),
        },
      ];
      expect(
        parseWalletOwnedChainPools({
          rows: [{ ...rows[0], nonfungible_token_capability: 'none' }],
          ownerAddress,
          parameters,
        })
      ).toEqual([]);
      const recovered = parseWalletOwnedChainPools({
        rows,
        ownerAddress,
        parameters,
      });
      expect(recovered[0]?.pool).toMatchObject({
        version: 'guanaco-v1',
        parameters,
        outputIndex: 2,
        ownerAddress,
      });
      expect(
        parseWalletOwnedChainPools({
          rows,
          ownerAddress,
          parameters: { withdrawPublicKeyHash },
        })
      ).toEqual([]);
    }
  });

  it('keeps discovery scoped to the active wallet even when its history is empty', async () => {
    const history = vi
      .spyOn(OutboundTransactionTracker, 'listAll')
      .mockResolvedValue([]);
    try {
      const client = new CauldronApiClient(Network.MAINNET);
      expect(
        await fetchWalletCreatedCauldronPools(7, Network.MAINNET, client)
      ).toEqual([]);
      expect(history.mock.calls).toEqual([[7]]);
    } finally {
      history.mockRestore();
    }
  });

  it('scopes wallet pool storage by wallet id', () => {
    expect(getWalletPoolsStorageKey('mainnet', 7)).toBe(
      'optn.cauldron.wallet-pools:mainnet:7'
    );
    expect(getCreatedWalletPoolsStorageKey('mainnet', 7)).toBe(
      'optn.cauldron.created-wallet-pools:mainnet:7'
    );
  });
});
