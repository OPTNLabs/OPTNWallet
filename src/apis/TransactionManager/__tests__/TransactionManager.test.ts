import { beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeCashAddress } from '@bitauth/libauth';

import type { TransactionHistoryItem, UTXO } from '../../../types/types';
import TransactionManager from '../TransactionManager';
import DatabaseService from '../../DatabaseManager/DatabaseService';
import ElectrumService from '../../../services/ElectrumService';
import TransactionBuilderHelper from '../TransactionBuilderHelper';
import { store } from '../../../state/store';
import OutboundTransactionTracker from '../../../services/OutboundTransactionTracker';
import { invoke } from '@tauri-apps/api/core';
import { isDesktopPlatform } from '../../../utils/platform';

const TOKEN_CATEGORY = 'ab'.repeat(32);
const TOKEN_RECIPIENT_PAYLOAD = Uint8Array.from([
  0x11,
  ...new Uint8Array(19).fill(0x22),
]);
const PLAIN_TOKEN_RECIPIENT = encodeCashAddress({
  payload: TOKEN_RECIPIENT_PAYLOAD,
  prefix: 'bitcoincash',
  type: 'p2pkh',
}).address;
const TOKEN_RECIPIENT = encodeCashAddress({
  payload: TOKEN_RECIPIENT_PAYLOAD,
  prefix: 'bitcoincash',
  type: 'p2pkhWithTokens',
}).address;

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('../../../wasm/optn-core', () => ({
  ensureOptnCoreAsync: vi.fn(async () => {}),
  transactionOutpoints: vi.fn(() =>
    JSON.stringify([{ txid: 'ab'.repeat(32), vout: 2 }])
  ),
}));
vi.mock('../../../utils/platform', () => ({
  isDesktopPlatform: vi.fn(() => false),
}));

vi.mock('../../../utils/cashAddress', async () => {
  const { decodeCashAddress, encodeCashAddress } = await import(
    '@bitauth/libauth'
  );
  return {
    toTokenAwareCashAddress: vi.fn((address: string) => {
      const decoded = decodeCashAddress(address);
      if (typeof decoded === 'string') {
        throw new Error(`Invalid recipient address: ${address}`);
      }
      if (
        decoded.type === 'p2pkhWithTokens' ||
        decoded.type === 'p2shWithTokens'
      ) {
        return address;
      }
      return encodeCashAddress({
        prefix: decoded.prefix,
        type: decoded.type === 'p2sh' ? 'p2shWithTokens' : 'p2pkhWithTokens',
        payload: decoded.payload,
      }).address;
    }),
  };
});

vi.mock('../../DatabaseManager/DatabaseService', () => ({
  default: vi.fn(),
}));

vi.mock('../../../services/ElectrumService', () => ({
  default: {
    getTransactionHistory: vi.fn(),
  },
}));

vi.mock('../TransactionBuilderHelper', () => ({
  default: vi.fn(),
}));

vi.mock('../../../services/OutboundTransactionTracker', () => ({
  default: {
    getByTxid: vi.fn(async () => null),
    trackAttempt: vi.fn(async () => null),
    markState: vi.fn(async () => null),
    remove: vi.fn(async () => null),
  },
}));

vi.mock('../../../state/store', () => ({
  store: {
    dispatch: vi.fn(),
    getState: vi.fn(() => ({ wallet_id: { currentWalletId: 7 } })),
  },
}));

describe('TransactionManager', () => {
  const mockedDatabaseService = vi.mocked(DatabaseService);
  const mockedElectrumService = vi.mocked(ElectrumService);
  const mockedTxBuilderHelper = vi.mocked(TransactionBuilderHelper);
  const mockedStore = vi.mocked(store);
  const mockedOutboundTracker = vi.mocked(OutboundTransactionTracker);

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isDesktopPlatform).mockReturnValue(false);
    mockedStore.getState.mockReturnValue({
      wallet_id: { currentWalletId: 7, sessionGeneration: 4 },
      network: { currentNetwork: 'chipnet' },
    } as never);
    mockedOutboundTracker.getByTxid.mockResolvedValue(null);
  });

  it('desktop send carries the selected session and signed bytes only to Rust', async () => {
    vi.mocked(isDesktopPlatform).mockReturnValue(true);
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command === 'optn_wallet_security') {
        return { active: 'wallet.optn', legacy_source_id: 7, epoch: 12 };
      }
      expect(command).toBe('optn_wallet_broadcast');
      expect(args).toEqual({
        request: {
          wallet_id: 7,
          epoch: 12,
          network: 'chipnet',
          raw_hex: '00aa',
        },
      });
      expect(mockedOutboundTracker.trackAttempt).toHaveBeenCalledWith(
        expect.objectContaining({
          spentInputs: [{ tx_hash: 'ab'.repeat(32), tx_pos: 2 }],
        })
      );
      return {
        status: 'accepted',
        txid: '5fb2f34274d4d0e4bda9300027bc9c9490466f1c736511d2c4d89a1897d00c9e',
        message: null,
      };
    });
    const result = await TransactionManager().sendTransaction('00aa');
    expect(result.broadcastState).toBe('broadcasted');
    expect(mockedTxBuilderHelper).not.toHaveBeenCalled();
    expect(mockedOutboundTracker.markState).toHaveBeenLastCalledWith(
      result.txid,
      'broadcasted',
      null,
      7
    );
    expect(mockedOutboundTracker.remove).not.toHaveBeenCalled();
  });

  it('refuses a failed Rust initialization before tracking or network handoff', async () => {
    vi.mocked(isDesktopPlatform).mockReturnValue(true);
    const { ensureOptnCoreAsync } = await import('../../../wasm/optn-core');
    vi.mocked(ensureOptnCoreAsync).mockRejectedValueOnce(
      new Error('WASM unavailable')
    );
    const result = await TransactionManager().sendTransaction('00aa');
    expect(result).toEqual({
      txid: null,
      errorMessage: 'Unable to read the signed transaction inputs.',
    });
    expect(mockedOutboundTracker.trackAttempt).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
    expect(mockedTxBuilderHelper).not.toHaveBeenCalled();
  });

  it('desktop rejects a wallet switch before native handoff without a network fallback', async () => {
    vi.mocked(isDesktopPlatform).mockReturnValue(true);
    vi.mocked(invoke).mockImplementation(async () => {
      mockedStore.getState.mockReturnValue({
        wallet_id: { currentWalletId: 7, sessionGeneration: 5 },
        network: { currentNetwork: 'chipnet' },
      } as never);
      return { active: 'wallet.optn', legacy_source_id: 7, epoch: 12 };
    });
    const result = await TransactionManager().sendTransaction('00aa');
    expect(result.txid).toBeNull();
    expect(vi.mocked(invoke)).toHaveBeenCalledExactlyOnceWith(
      'optn_wallet_security',
      { request: { command: 'status' } }
    );
    expect(mockedTxBuilderHelper).not.toHaveBeenCalled();
  });

  it('persists the approval requirement before handoff and refuses a recovery send', async () => {
    const send = vi.fn(async () => {
      expect(mockedOutboundTracker.trackAttempt).toHaveBeenCalledWith(
        expect.objectContaining({ requiresAuthorization: true })
      );
      return 'submitted-id';
    });
    mockedTxBuilderHelper.mockReturnValue({ sendTransaction: send } as never);
    const tm = TransactionManager();
    await tm.sendTransaction('00aa', 7, { check: vi.fn() });
    mockedOutboundTracker.getByTxid.mockResolvedValue({
      txid: 'submitted-id',
      state: 'submitted',
      walletId: 7,
      requiresAuthorization: true,
    } as never);
    const recovered = await tm.sendTransaction('00aa', 7);
    expect(send).toHaveBeenCalledTimes(1);
    expect(recovered.broadcastState).toBe('submitted');
    expect(mockedOutboundTracker.remove).not.toHaveBeenCalled();
  });

  it('desktop retains uncertain inputs if IPC fails or a later retry is refused', async () => {
    vi.mocked(isDesktopPlatform).mockReturnValue(true);
    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === 'optn_wallet_security') {
        return { active: 'wallet.optn', legacy_source_id: 7, epoch: 12 };
      }
      throw new Error('IPC closed after handoff');
    });
    const first = await TransactionManager().sendTransaction('00aa');
    expect(first.broadcastState).toBe('submitted');
    mockedOutboundTracker.getByTxid.mockResolvedValue({
      txid: first.txid,
      state: 'submitted',
      walletId: 7,
    } as never);
    vi.mocked(invoke).mockRejectedValue(new Error('wallet now closed'));
    const retry = await TransactionManager().sendTransaction('00aa', 7);
    expect(retry.broadcastState).toBe('submitted');
    expect(retry.txid).toBe(first.txid);
    expect(mockedOutboundTracker.remove).not.toHaveBeenCalled();
    expect(mockedTxBuilderHelper).not.toHaveBeenCalled();
  });

  it('fetchAndStoreTransactionHistory upserts fetched history in a transaction', async () => {
    const history: TransactionHistoryItem[] = [
      { tx_hash: 'a'.repeat(64), height: 100 },
      { tx_hash: 'b'.repeat(64), height: 101 },
    ];

    mockedElectrumService.getTransactionHistory.mockResolvedValue(
      history as never
    );

    const upsertStmt = {
      run: vi.fn(),
      free: vi.fn(),
    };

    const db = {
      exec: vi.fn(),
      prepare: vi.fn(() => upsertStmt),
    };

    mockedDatabaseService.mockReturnValue({
      getDatabase: vi.fn(() => db),
    } as never);

    const tm = TransactionManager();
    const result = await tm.fetchAndStoreTransactionHistory(
      7,
      'bitcoincash:q1'
    );

    expect(result).toEqual(history);
    expect(db.exec).toHaveBeenCalledWith('BEGIN TRANSACTION');
    expect(db.exec).toHaveBeenCalledWith('COMMIT');
    expect(upsertStmt.run).toHaveBeenCalledTimes(2);
    expect(upsertStmt.run).toHaveBeenNthCalledWith(1, [
      7,
      'a'.repeat(64),
      100,
      '',
    ]);
    expect(upsertStmt.run).toHaveBeenNthCalledWith(2, [
      7,
      'b'.repeat(64),
      101,
      '',
    ]);
    expect(upsertStmt.free).toHaveBeenCalledTimes(1);
  });

  it('does not persist a history result after the wallet session changes', async () => {
    const history: TransactionHistoryItem[] = [
      { tx_hash: 'c'.repeat(64), height: 1 },
    ];
    mockedElectrumService.getTransactionHistory.mockResolvedValue(
      history as never
    );
    const getDatabase = vi.fn();
    mockedDatabaseService.mockReturnValue({ getDatabase } as never);
    mockedStore.getState.mockReturnValue({
      wallet_id: { currentWalletId: 7, sessionGeneration: 2 },
    } as never);

    const tm = TransactionManager();
    const result = await tm.fetchAndStoreTransactionHistory(
      7,
      'bitcoincash:q1',
      1
    );

    expect(result).toEqual([]);
    expect(getDatabase).not.toHaveBeenCalled();
  });

  it('sendTransaction returns txid on success and errorMessage on failure', async () => {
    const sendTransaction = vi
      .fn()
      .mockResolvedValueOnce('txid-ok')
      .mockRejectedValueOnce(new Error('broadcast failed'));

    mockedTxBuilderHelper.mockReturnValue({
      sendTransaction,
      buildTransaction: vi.fn(),
    } as never);

    const tm = TransactionManager();

    await expect(tm.sendTransaction('00aa')).resolves.toEqual({
      txid: 'txid-ok',
      errorMessage: null,
      broadcastState: 'broadcasted',
    });

    const fail = await tm.sendTransaction('00bb');
    expect(fail.txid).toBeNull();
    expect(fail.errorMessage).toContain('broadcast failed');
  });

  it('keeps blank provider errors actionable', async () => {
    const sendTransaction = vi.fn().mockRejectedValue(new Error(''));

    mockedTxBuilderHelper.mockReturnValue({
      sendTransaction,
      buildTransaction: vi.fn(),
    } as never);

    const tm = TransactionManager();
    const result = await tm.sendTransaction('00ab');

    expect(result.txid).toBeNull();
    expect(result.errorMessage).toBe(
      'Error sending transaction: Broadcast failed without a reason.'
    );
  });

  it('uses an explicit wallet scope for route-owned broadcast tracking', async () => {
    const sendTransaction = vi.fn().mockResolvedValue('txid-scoped');

    mockedTxBuilderHelper.mockReturnValue({
      sendTransaction,
      buildTransaction: vi.fn(),
    } as never);

    const tm = TransactionManager();
    await tm.sendTransaction('00ac', 42);

    expect(mockedOutboundTracker.trackAttempt).toHaveBeenCalledWith(
      expect.objectContaining({ walletId: 42 })
    );
    expect(mockedOutboundTracker.markState).toHaveBeenCalledWith(
      expect.any(String),
      'broadcasted',
      null,
      42
    );
  });

  it('sendTransaction retries the same raw tx after an ambiguous broadcast failure', async () => {
    const sendTransaction = vi
      .fn()
      .mockRejectedValueOnce(
        new Error(
          'request(blockchain.transaction.broadcast) timed out after 12000ms'
        )
      )
      .mockResolvedValueOnce('txid-ok');

    mockedTxBuilderHelper.mockReturnValue({
      sendTransaction,
      buildTransaction: vi.fn(),
    } as never);

    const tm = TransactionManager();
    const rawTx = '01000000000100';

    const first = await tm.sendTransaction(rawTx);
    expect(first.txid).toMatch(/^[0-9a-f]{64}$/);
    expect(first.errorMessage).toBeNull();

    const second = await tm.sendTransaction(rawTx);
    expect(second).toEqual({
      txid: 'txid-ok',
      errorMessage: null,
      broadcastState: 'broadcasted',
    });
    expect(sendTransaction).toHaveBeenCalledTimes(2);
  });

  it('sendTransaction returns a friendly duplicate-input error and clears tracker', async () => {
    const sendTransaction = vi
      .fn()
      .mockRejectedValueOnce(new Error('bad-txns-inputs-duplicate (code 16)'));

    mockedTxBuilderHelper.mockReturnValue({
      sendTransaction,
      buildTransaction: vi.fn(),
    } as never);

    const tm = TransactionManager();
    const result = await tm.sendTransaction('01000000000100');

    expect(result.txid).toBeNull();
    expect(result.errorMessage).toContain(
      'spend the same input more than once'
    );
    expect(mockedOutboundTracker.remove).toHaveBeenCalled();
  });

  it('sendTransaction returns a friendly script-verification error and clears tracker', async () => {
    const sendTransaction = vi
      .fn()
      .mockRejectedValueOnce(
        new Error(
          'mandatory-script-verify-flag-failed (Script evaluated without error but finished with a false/empty top stack element) (code 16)'
        )
      );

    mockedTxBuilderHelper.mockReturnValue({
      sendTransaction,
      buildTransaction: vi.fn(),
    } as never);

    const tm = TransactionManager();
    const result = await tm.sendTransaction('02000000000100');

    expect(result.txid).toBeNull();
    expect(result.errorMessage).toContain('rejected by contract rules');
    expect(mockedOutboundTracker.remove).toHaveBeenCalled();
  });

  it('sendTransaction returns a friendly min-relay-fee error and clears tracker', async () => {
    const sendTransaction = vi
      .fn()
      .mockRejectedValueOnce(new Error('min relay fee not met (code 66)'));

    mockedTxBuilderHelper.mockReturnValue({
      sendTransaction,
      buildTransaction: vi.fn(),
    } as never);

    const tm = TransactionManager();
    const result = await tm.sendTransaction('03000000000100');

    expect(result.txid).toBeNull();
    expect(result.errorMessage).toContain('insufficient fee');
    expect(mockedOutboundTracker.remove).toHaveBeenCalled();
  });

  it('addOutput builds token output from existing token UTXO and dispatches it', () => {
    const tm = TransactionManager();

    const selectedUtxos: UTXO[] = [
      {
        address: 'bitcoincash:qsource',
        height: 0,
        tx_hash: 'c'.repeat(64),
        tx_pos: 1,
        value: 2000,
        token: { category: TOKEN_CATEGORY, amount: 100 },
      },
    ];

    const out = tm.addOutput(
      PLAIN_TOKEN_RECIPIENT,
      1,
      50,
      TOKEN_CATEGORY,
      selectedUtxos,
      [
        {
          address: PLAIN_TOKEN_RECIPIENT,
          tokenAddress: TOKEN_RECIPIENT,
        },
      ]
    );

    expect(out).toBeDefined();
    expect(out?.recipientAddress).toBe(TOKEN_RECIPIENT);
    expect(out?.token).toEqual({ category: TOKEN_CATEGORY, amount: 50 });
    expect(Number(out?.amount)).toBe(651);

    expect(mockedStore.dispatch).toHaveBeenCalledTimes(1);
  });

  it('addOutput converts token recipients when no wallet token-address mapping exists', () => {
    const tm = TransactionManager();

    const selectedUtxos: UTXO[] = [
      {
        address: 'bitcoincash:qsource',
        height: 0,
        tx_hash: 'c'.repeat(64),
        tx_pos: 1,
        value: 2000,
        token: { category: TOKEN_CATEGORY, amount: 100 },
      },
    ];

    const out = tm.addOutput(
      PLAIN_TOKEN_RECIPIENT,
      1,
      50,
      TOKEN_CATEGORY,
      selectedUtxos,
      []
    );

    expect(out).toBeDefined();
    expect(out?.recipientAddress).toBe(TOKEN_RECIPIENT);
    expect(out?.token).toEqual({ category: TOKEN_CATEGORY, amount: 50 });
  });

  it('buildTransaction auto-adds change output when possible', async () => {
    const buildTransaction = vi
      .fn()
      .mockResolvedValueOnce('00'.repeat(100)) // no-change estimate: 100 bytes
      .mockResolvedValueOnce('00'.repeat(110)) // with placeholder: 110 bytes
      .mockResolvedValueOnce('00'.repeat(110)); // final

    mockedTxBuilderHelper.mockReturnValue({
      buildTransaction,
      sendTransaction: vi.fn(),
    } as never);

    const tm = TransactionManager();

    const selectedUtxos: UTXO[] = [
      {
        address: 'bitcoincash:qsource',
        height: 0,
        tx_hash: 'd'.repeat(64),
        tx_pos: 0,
        value: 2000,
      },
    ];

    const outputs = [
      {
        recipientAddress: 'bitcoincash:qdest',
        amount: 1000,
      },
    ];

    const res = await tm.buildTransaction(
      outputs,
      null,
      'bitcoincash:qchange',
      selectedUtxos
    );

    expect(res.errorMsg).toBe('');
    expect(res.finalTransaction).toBe('00'.repeat(110));
    expect(res.finalOutputs).toHaveLength(2);
    expect(res.finalOutputs?.[1]).toMatchObject({
      recipientAddress: 'bitcoincash:qchange',
      amount: 879,
    });
  });

  it('rebuilds change when the final signed transaction is larger than its estimate', async () => {
    const buildTransaction = vi
      .fn()
      .mockResolvedValueOnce('00'.repeat(200)) // no-change estimate
      .mockResolvedValueOnce('00'.repeat(219)) // placeholder estimate
      .mockResolvedValueOnce('00'.repeat(233)) // final signed size grew
      .mockResolvedValueOnce('00'.repeat(233)); // rebuilt with sufficient fee

    mockedTxBuilderHelper.mockReturnValue({
      buildTransaction,
      sendTransaction: vi.fn(),
    } as never);

    const selectedUtxos: UTXO[] = [
      {
        address: 'bitcoincash:qsource',
        height: 0,
        tx_hash: '9'.repeat(64),
        tx_pos: 0,
        value: 2000,
      },
    ];

    const res = await TransactionManager().buildTransaction(
      [{ recipientAddress: 'bitcoincash:qdest', amount: 1000 }],
      null,
      'bitcoincash:qchange',
      selectedUtxos
    );

    expect(buildTransaction).toHaveBeenCalledTimes(4);
    expect(res.errorMsg).toBe('');
    expect(res.bytecodeSize).toBe(233);
    expect(res.finalOutputs?.[1]).toMatchObject({
      recipientAddress: 'bitcoincash:qchange',
      amount: 743,
    });
  });

  it('buildTransaction normalizes token-bearing outputs before building', async () => {
    const buildTransaction = vi
      .fn()
      .mockResolvedValueOnce('00'.repeat(100))
      .mockResolvedValueOnce('00'.repeat(100))
      .mockResolvedValueOnce('00'.repeat(100));

    mockedTxBuilderHelper.mockReturnValue({
      buildTransaction,
      sendTransaction: vi.fn(),
    } as never);

    const tm = TransactionManager();
    const selectedUtxos: UTXO[] = [
      {
        address: 'bitcoincash:qsource',
        height: 1,
        tx_hash: 'e'.repeat(64),
        tx_pos: 0,
        value: 3000,
        token: { category: TOKEN_CATEGORY, amount: 10 },
      },
    ];

    const outputs = [
      {
        recipientAddress: PLAIN_TOKEN_RECIPIENT,
        amount: 546,
        token: { category: TOKEN_CATEGORY, amount: 3n },
      },
    ];

    const res = await tm.buildTransaction(
      outputs,
      null,
      'bitcoincash:qchange',
      selectedUtxos
    );

    expect(res.errorMsg).toBe('');
    expect(buildTransaction).toHaveBeenNthCalledWith(1, selectedUtxos, [
      {
        recipientAddress: TOKEN_RECIPIENT,
        amount: 651n,
        token: { category: TOKEN_CATEGORY, amount: 3n },
      },
    ]);
    // The returned outputs must carry the same raised amount the builder
    // serialized, or a caller computing the fee sees a phantom surplus.
    expect(res.finalOutputs?.[0]).toMatchObject({
      recipientAddress: TOKEN_RECIPIENT,
      amount: 651n,
    });
  });

  it('buildTransaction enables implicit fungible token burn when requested', async () => {
    const buildTransaction = vi
      .fn()
      .mockResolvedValueOnce('00'.repeat(100))
      .mockResolvedValueOnce('00'.repeat(100))
      .mockResolvedValueOnce('00'.repeat(100));

    mockedTxBuilderHelper.mockReturnValue({
      buildTransaction,
      sendTransaction: vi.fn(),
    } as never);

    const tm = TransactionManager();
    const selectedUtxos: UTXO[] = [
      {
        address: 'bitcoincash:qsource',
        height: 1,
        tx_hash: 'f'.repeat(64),
        tx_pos: 0,
        value: 3000,
        token: { category: TOKEN_CATEGORY, amount: 10 },
      },
    ];

    const outputs = [
      {
        recipientAddress: PLAIN_TOKEN_RECIPIENT,
        amount: 546,
        token: { category: TOKEN_CATEGORY, amount: 3n },
      },
    ];

    const res = await tm.buildTransaction(
      outputs,
      null,
      'bitcoincash:qchange',
      selectedUtxos,
      true
    );

    expect(res.errorMsg).toBe('');
    expect(mockedTxBuilderHelper).toHaveBeenCalledWith({
      allowImplicitFungibleTokenBurn: true,
    });
  });

  it('buildTransaction returns error when no inputs are selected', async () => {
    mockedTxBuilderHelper.mockReturnValue({
      buildTransaction: vi.fn(),
      sendTransaction: vi.fn(),
    } as never);

    const tm = TransactionManager();
    const res = await tm.buildTransaction(
      [{ recipientAddress: 'bitcoincash:qdest', amount: 1000 }],
      null,
      'bitcoincash:qchange',
      []
    );

    expect(res.finalTransaction).toBe('');
    expect(res.finalOutputs).toEqual([
      { recipientAddress: 'bitcoincash:qdest', amount: 1000 },
    ]);
    expect(res.errorMsg).toContain('No inputs selected.');
  });
});
