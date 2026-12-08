// src/services/TransactionService.ts

import DatabaseService from '../apis/DatabaseManager/DatabaseService';
import {
  ContractAddressRecord,
  Token,
  TransactionOutput,
  UTXO,
} from '../types/types';
import type { TokenCapability } from './cashtokens';
import ContractManager from '../apis/ContractManager/ContractManager';
import type { ContractInstanceRow } from '../apis/ContractManager/ContractManager';
import TransactionManager from '../apis/TransactionManager/TransactionManager';
import { store } from '../state/store';
import { logError, toErrorMessage } from '../utils/errorHandling';
import { isDesktopPlatform } from '../utils/platform';
import {
  assertCoinsNotHeld,
  coinHoldScope,
  type CoinHoldScope,
} from '../platform/desktop/coinHoldsBridge';
import { isDeterministicBroadcastError } from '../utils/broadcastErrors';
import { reservedOutpoints as reservedFusionOutpoints } from '../platform/desktop/fusionRoundState';
import OutboundTransactionTracker, {
  deriveTrackedTxid,
} from './OutboundTransactionTracker';
import WalletBackendSyncService from './WalletBackendSyncService';
import {
  collectRefreshAddresses,
  enrichTrackedAttempt,
  schedulePostBroadcastRefresh,
} from './transaction/helpers';

type UTXOWorkerServiceApi = {
  optimisticRemoveSpentByOutpoints: (
    outpoints: Array<{ tx_hash: string; tx_pos: number }>
  ) => void;
  requestUTXORefreshForMany: (addresses: string[], ms?: number) => void;
};

let utxoWorkerServicePromise: Promise<UTXOWorkerServiceApi> | null = null;

async function getUTXOWorkerService(): Promise<UTXOWorkerServiceApi> {
  if (!utxoWorkerServicePromise) {
    utxoWorkerServicePromise = import('../workers/UTXOWorkerService');
  }

  return utxoWorkerServicePromise;
}

async function clearRejectedBroadcastTracking(
  txid: string,
  routeWalletId: number | null
): Promise<void> {
  // TransactionManager historically used the Redux-active wallet while
  // route-scoped workflows used their own wallet id. Clear both scopes so a
  // deterministic node rejection cannot reserve the same multisig input (or
  // project a rejected change output) on one of the two stores.
  const activeWalletId = store.getState().wallet_id.currentWalletId ?? null;
  const walletIds = Array.from(new Set([routeWalletId, activeWalletId]));
  await Promise.all(
    walletIds.map((walletId) =>
      OutboundTransactionTracker.remove(txid, walletId)
    )
  );
}

async function refreshRejectedMultisigWallet(
  walletId: number | null
): Promise<void> {
  if (!walletId || walletId <= 0) return;
  try {
    const { refreshMultisigWalletUtxos } = await import(
      './WalletUtxoRefreshService'
    );
    await refreshMultisigWalletUtxos(walletId);
  } catch (error) {
    // The rejected transaction is still never treated as spent. A later
    // explicit refresh can recover the last chain-authoritative snapshot.
    logError('TransactionService.multisigRejectedBroadcastRefresh', error, {
      walletId,
    });
  }
}

export type BroadcastState = 'broadcasted' | 'submitted';
export type BroadcastResult = {
  txid: string | null;
  errorMessage: string | null;
  broadcastState?: BroadcastState;
  /** Outbound records that blocked this send by reserving one of its inputs. */
  conflictingTxids?: string[];
};

/**
 * Explicit recovery for an isolated multisig retry.
 *
 * An unresolved outbound record may represent a transaction that reached the
 * network even when the UI did not observe the response. The caller must
 * therefore identify the exact record and ask the user to confirm that it was
 * rejected or is absent before releasing it. This helper never clears the
 * standard wallet's tracker implicitly.
 */
export async function releaseMultisigOutboundLocks(
  walletId: number,
  txids: string[]
): Promise<string[]> {
  if (!Number.isSafeInteger(walletId) || walletId <= 0) return [];
  const wanted = new Set(
    txids
      .map((txid) => txid.trim().toLowerCase())
      .filter((txid) => txid.length > 0)
  );
  if (wanted.size === 0) return [];

  const active = await OutboundTransactionTracker.listActive(walletId);
  const matches = active.filter((record) =>
    wanted.has(record.txid.toLowerCase())
  );
  await Promise.all(
    matches.map((record) =>
      OutboundTransactionTracker.remove(record.txid, walletId)
    )
  );
  return matches.map((record) => record.txid);
}

export type SendTransactionOptions = {
  /** Revalidate the reviewed payment immediately before transport handoff. */
  assertAuthorized?: () => void;
  expiresAt?: number;
  /** Wallet scope for route-owned workflows such as mobile multisig. */
  walletId?: number;
  /** Keep multisig broadcast bookkeeping out of the standard wallet worker. */
  multisig?: boolean;
  source?: string;
  sourceLabel?: string | null;
  recipientSummary?: string | null;
  amountSummary?: string | null;
  sessionTopic?: string | null;
  dappName?: string | null;
  dappUrl?: string | null;
  requestId?: string | null;
  userPrompt?: string | null;
};

export type BatchedTransactionRequest = {
  rawTX: string;
  spentInputs?: UTXO[];
  options?: SendTransactionOptions;
};

async function checkSendCoinHolds(
  rawTX: string,
  scope: CoinHoldScope
): Promise<BroadcastResult | null> {
  // Persisted coin holds currently belong to the desktop capability only.
  if (!isDesktopPlatform()) return null;
  try {
    // Rust decodes the actual inputs; caller metadata is not authoritative.
    const { ensureOptnCoreAsync, transactionOutpoints } = await import(
      '../wasm/optn-core'
    );
    await ensureOptnCoreAsync();
    const outpoints = JSON.parse(transactionOutpoints(rawTX)) as Array<{
      txid: string;
      vout: number;
    }>;
    await assertCoinsNotHeld(
      scope,
      outpoints.map((input) => ({
        tx_hash: input.txid,
        tx_pos: input.vout,
      }))
    );
    return null;
  } catch (error) {
    return {
      txid: null,
      errorMessage: toErrorMessage(error, 'Unable to verify coin holds.'),
    };
  }
}

/**
 * TransactionService encapsulates all transaction-related business logic.
 */
class TransactionService {
  private dbService = DatabaseService();
  // Lazy: constructing ContractManager at module load hits a circular import
  // (TransactionService → ContractManager → AddonsRegistry → …) and Vitest
  // throws TDZ on `__vite_ssr_import_*` during OptnKeyManager tests.
  private contractManager: ReturnType<typeof ContractManager> | null = null;
  private transactionManager: ReturnType<typeof TransactionManager> | null =
    null;

  private getContractManager() {
    if (!this.contractManager) {
      this.contractManager = ContractManager();
    }
    return this.contractManager;
  }

  private getTransactionManager() {
    if (!this.transactionManager) {
      this.transactionManager = TransactionManager();
    }
    return this.transactionManager;
  }

  /**
   * Fetches addresses and UTXOs for a given walletId.
   *
   * @param walletId - The ID of the wallet.
   * @returns An object containing addresses, utxos, and contractAddresses.
   */
  async fetchAddressesAndUTXOs(walletId: number): Promise<{
    addresses: { address: string; tokenAddress: string }[];
    utxos: UTXO[];
    contractAddresses: ContractAddressRecord[];
  }> {
    await this.dbService.ensureDatabaseStarted();
    const db = this.dbService.getDatabase();

    if (!db) {
      throw new Error('Unable to get DB');
    }

    // Fetch addresses from keys table
    const addressesQuery = `SELECT address, token_address FROM keys WHERE wallet_id = ?`;
    const addressesStatement = db.prepare(addressesQuery);
    addressesStatement.bind([walletId]);

    const fetchedAddresses: { address: string; tokenAddress: string }[] = [];
    while (addressesStatement.step()) {
      const row = addressesStatement.getAsObject();
      if (
        typeof row.address === 'string' &&
        typeof row.token_address === 'string'
      ) {
        fetchedAddresses.push({
          address: row.address,
          tokenAddress: row.token_address,
        });
      }
    }
    addressesStatement.free();
    const tokenAddressByAddress = new Map(
      fetchedAddresses.map((item) => [item.address, item.tokenAddress])
    );

    // Fetch UTXOs from UTXOs table, but only those that belong to addresses
    // present in the keys table for this wallet (no private key loading required).
    const utxosQuery = `
      SELECT u.*
      FROM UTXOs u
      JOIN keys k
        ON k.wallet_id = u.wallet_id
       AND k.address = u.address
      WHERE u.wallet_id = ?
    `;
    const utxosStatement = db.prepare(utxosQuery);
    utxosStatement.bind([walletId]);

    const fetchedUTXOs: UTXO[] = [];
    while (utxosStatement.step()) {
      const row = utxosStatement.getAsObject();

      // Convert row fields to appropriate types
      const address =
        typeof row.address === 'string' ? row.address : String(row.address);
      const amount =
        typeof row.amount === 'number' ? row.amount : Number(row.amount);
      const txHash =
        typeof row.tx_hash === 'string' ? row.tx_hash : String(row.tx_hash);
      const txPos =
        typeof row.tx_pos === 'number' ? row.tx_pos : Number(row.tx_pos);
      const height =
        typeof row.height === 'number' ? row.height : Number(row.height);

      const tokenData = row.token
        ? (JSON.parse(String(row.token)) as Token)
        : undefined;

      const contractFunction =
        typeof row.contractFunction === 'string' &&
        row.contractFunction.length > 0
          ? row.contractFunction
          : undefined;

      const contractFunctionInputs =
        typeof row.contractFunctionInputs === 'string' &&
        row.contractFunctionInputs.length > 0
          ? JSON.parse(row.contractFunctionInputs)
          : undefined;

      // Validate data (no private key validation here; keys are only needed at signing time)
      if (!isNaN(amount) && !isNaN(txPos) && !isNaN(height)) {
        fetchedUTXOs.push({
          id: `${txHash}:${txPos}`,
          address: address,
          tokenAddress: tokenAddressByAddress.get(address) ?? '',
          amount: amount,
          tx_hash: txHash,
          tx_pos: txPos,
          height: height,
          token: tokenData,
          value: amount,
          // **Assign New Fields**
          contractFunction,
          contractFunctionInputs,
        });
      } else {
        logError('TransactionService.fetchAddressesAndUTXOs.invalidRow', row, {
          walletId,
        });
      }
    }
    utxosStatement.free();

    // Fetch contract instances
    const contractInstances: ContractInstanceRow[] =
      await this.getContractManager().fetchContractInstances();

    // Fetch contract UTXOs
    const contractUTXOs: UTXO[] = contractInstances.flatMap((contract) =>
      contract.utxos.map((utxo) => {
        const txHash = String(utxo.tx_hash);
        const txPos = Number(utxo.tx_pos);
        const amountNum = Number(utxo.amount);
        const heightNum =
          typeof utxo.height === 'number'
            ? utxo.height
            : Number(utxo.height ?? 0);
        const contractFunctionInputs =
          utxo.contractFunctionInputs &&
          typeof utxo.contractFunctionInputs === 'object'
            ? utxo.contractFunctionInputs
            : undefined;

        return {
          id: `${txHash}:${txPos}`,
          tx_hash: txHash,
          tx_pos: txPos,
          amount: amountNum,
          value: amountNum,
          height: heightNum,
          address: contract.address,
          tokenAddress: contract.token_address,
          contractName: contract.contract_name,
          abi: contract.abi,
          token:
            utxo.token && typeof utxo.token === 'object'
              ? (utxo.token as Token)
              : undefined,
          contractFunction: utxo.contractFunction || undefined,
          contractFunctionInputs,
        } as UTXO;
      })
    );

    const allUTXOs = [...fetchedUTXOs, ...contractUTXOs];

    // Fetch contractAddresses
    const contractAddressList = contractInstances.map((contract) => ({
      address: contract.address,
      tokenAddress: contract.token_address,
      contractName: contract.contract_name,
      abi: contract.abi,
    }));

    return {
      addresses: fetchedAddresses,
      utxos: allUTXOs,
      contractAddresses: contractAddressList,
    };
  }

  async fetchWalletAddresses(walletId: number): Promise<{
    addresses: { address: string; tokenAddress: string }[];
    defaultChangeAddress: string;
  }> {
    await this.dbService.ensureDatabaseStarted();
    const db = this.dbService.getDatabase();

    if (!db) {
      throw new Error('Unable to get DB');
    }

    const addressesQuery = `SELECT address, token_address FROM keys WHERE wallet_id = ?`;
    const addressesStatement = db.prepare(addressesQuery);
    addressesStatement.bind([walletId]);

    const addresses: { address: string; tokenAddress: string }[] = [];
    while (addressesStatement.step()) {
      const row = addressesStatement.getAsObject();
      if (
        typeof row.address === 'string' &&
        typeof row.token_address === 'string'
      ) {
        addresses.push({
          address: row.address,
          tokenAddress: row.token_address,
        });
      }
    }
    addressesStatement.free();

    return {
      addresses,
      defaultChangeAddress: addresses[0]?.address ?? '',
    };
  }

  /**
   * Adds a new transaction output.
   *
   * @param recipientAddress - The recipient address.
   * @param transferAmount - The amount to transfer.
   * @param tokenAmount - The token amount to transfer.
   * @param selectedTokenCategory - The selected token category.
   * @param selectedUtxos - The selected UTXOs.
   * @param addresses - The list of addresses.
   * @returns The newly created TransactionOutput or undefined.
   */
  addOutput(
    recipientAddress: string,
    transferAmount: number,
    tokenAmount: number | bigint,
    selectedTokenCategory: string,
    selectedUtxos: UTXO[],
    addresses: { address: string; tokenAddress: string }[],
    nftCapability?: TokenCapability,
    nftCommitment?: string
  ): TransactionOutput | undefined {
    return this.getTransactionManager().addOutput(
      recipientAddress,
      transferAmount,
      tokenAmount,
      selectedTokenCategory,
      selectedUtxos,
      addresses,
      nftCapability,
      nftCommitment
    );
  }

  /**
   * Builds a transaction.
   *
   * @param outputs - The transaction outputs.
   * @param contractFunctionInputs - The contract function inputs.
   * @param changeAddress - The change address.
   * @param selectedUtxos - The selected UTXOs.
   * @returns An object containing bytecode size, final transaction, final outputs, and any error message.
   */
  async buildTransaction(
    outputs: TransactionOutput[],
    contractFunctionInputs: Record<string, unknown> | null,
    changeAddress: string,
    selectedUtxos: UTXO[],
    allowImplicitFungibleTokenBurn = false
  ): Promise<{
    bytecodeSize: number;
    finalTransaction: string;
    finalOutputs: TransactionOutput[] | null;
    errorMsg: string;
  }> {
    try {
      await assertCoinsNotHeld(coinHoldScope(), selectedUtxos);
    } catch (error) {
      return {
        bytecodeSize: 0,
        finalTransaction: '',
        finalOutputs: null,
        errorMsg: toErrorMessage(error, 'Unable to verify coin holds.'),
      };
    }
    return await this.getTransactionManager().buildTransaction(
      outputs,
      contractFunctionInputs,
      changeAddress,
      selectedUtxos,
      allowImplicitFungibleTokenBurn
    );
  }

  /**
   * Sends a transaction.
   *
   * @param rawTX - The raw transaction hex string.
   * @returns An object containing the transaction ID and any error message.
   */
  async sendTransaction(
    rawTX: string,
    spentInputs?: UTXO[],
    options?: SendTransactionOptions
  ): Promise<BroadcastResult> {
    const currentWalletId =
      options?.walletId ?? store.getState().wallet_id.currentWalletId ?? null;
    const holdScope = coinHoldScope(currentWalletId ?? undefined);
    const currentTxid = deriveTrackedTxid(rawTX);
    const activeOutbound = currentWalletId
      ? (await OutboundTransactionTracker.listActive(currentWalletId)).filter(
          (record) => !isDeterministicBroadcastError(record.lastError)
        )
      : [];
    const requestedOutpoints = new Set(
      (spentInputs ?? []).map((input) => `${input.tx_hash}:${input.tx_pos}`)
    );
    const fusionReserved = currentWalletId
      ? reservedFusionOutpoints(currentWalletId)
      : new Set<string>();
    const conflictingFusionRound =
      fusionReserved.size > 0 &&
      (requestedOutpoints.size === 0 ||
        [...requestedOutpoints].some((outpoint) =>
          fusionReserved.has(outpoint)
        ));
    if (conflictingFusionRound) {
      return {
        txid: null,
        errorMessage:
          requestedOutpoints.size > 0
            ? 'A Fusion round is already using one of these UTXOs.'
            : 'A Fusion round is in progress. Wait for it to finish before sending.',
      };
    }

    const conflictingPending = activeOutbound.find(
      (record) =>
        (!currentTxid || record.txid !== currentTxid) &&
        (requestedOutpoints.size === 0 ||
          record.spentOutpoints.some((outpoint) =>
            requestedOutpoints.has(`${outpoint.tx_hash}:${outpoint.tx_pos}`)
          ))
    );

    if (conflictingPending) {
      return {
        txid: null,
        errorMessage:
          requestedOutpoints.size > 0
            ? 'Another outgoing transaction is already using one of these UTXOs.'
            : 'Another outgoing transaction is still syncing. Wait for it to appear in history before sending a new one.',
        conflictingTxids: [conflictingPending.txid],
      };
    }

    // Send-time live outpoint check: HOT SQL cache is not trust-forever.
    if (spentInputs && spentInputs.length > 0) {
      try {
        const { verifyOutpointsStillUnspent } = await import(
          '../platform/desktop/WalletLedgerService'
        );
        const check = await verifyOutpointsStillUnspent(
          spentInputs.map((u) => ({
            tx_hash: u.tx_hash,
            tx_pos: u.tx_pos,
            address: u.address,
          }))
        );
        if (check.ok === false) {
          return { txid: null, errorMessage: check.message };
        }
      } catch {
        /* verification is best-effort; broadcast still protected by the node */
      }
    }

    const holdError = await checkSendCoinHolds(rawTX, holdScope);
    if (holdError) return holdError;
    const transactionManager = this.getTransactionManager();
    const res: BroadcastResult = await transactionManager.sendTransaction(
      rawTX,
      currentWalletId,
      options?.assertAuthorized
        ? { check: options.assertAuthorized, expiresAt: options.expiresAt }
        : undefined
    );
    const trackedTxid = deriveTrackedTxid(rawTX);

    if (res?.errorMessage || !res?.txid) {
      const errorMessage =
        res?.errorMessage?.trim() ||
        (!res?.txid
          ? 'Broadcast failed without a reason. Refresh wallet history before retrying.'
          : null);
      if (trackedTxid) {
        if (options?.multisig) {
          await clearRejectedBroadcastTracking(trackedTxid, currentWalletId);
        } else {
          await OutboundTransactionTracker.remove(trackedTxid, currentWalletId);
        }
      }
      if (options?.multisig && errorMessage) {
        await refreshRejectedMultisigWallet(currentWalletId);
      }
      return { ...res, errorMessage };
    }

    if (res?.txid) {
      await enrichTrackedAttempt(rawTX, spentInputs, {
        ...options,
        walletId: holdScope.walletId,
      });
      void WalletBackendSyncService.observeTransaction(
        currentWalletId ?? 0,
        res.txid,
        rawTX
      );
    }

    // Refresh wallet addresses after any successful hand-off, but only
    // remove spendable UTXOs optimistically when broadcast was definite.
    if (res?.txid && options?.multisig) {
      void import('./WalletUtxoRefreshService')
        .then(({ refreshMultisigWalletUtxos }) =>
          refreshMultisigWalletUtxos(currentWalletId ?? 0)
        )
        .catch((error) => {
          logError('TransactionService.multisigPostBroadcastRefresh', error, {
            walletId: currentWalletId,
          });
        });
    } else if (res?.txid) {
      const { optimisticRemoveSpentByOutpoints, requestUTXORefreshForMany } =
        await getUTXOWorkerService();

      if (spentInputs?.length && res.broadcastState === 'broadcasted') {
        const outpoints = spentInputs.map((u) => ({
          tx_hash: u.tx_hash,
          tx_pos: u.tx_pos,
        }));
        optimisticRemoveSpentByOutpoints(outpoints);
      }

      schedulePostBroadcastRefresh(
        requestUTXORefreshForMany,
        await collectRefreshAddresses(spentInputs, currentWalletId)
      );
    }

    return res;
  }

  async sendTransactionBatch(
    requests: BatchedTransactionRequest[]
  ): Promise<BroadcastResult[]> {
    const currentWalletId = store.getState().wallet_id.currentWalletId ?? null;
    const holdScopes = requests.map((request) =>
      coinHoldScope(request.options?.walletId)
    );
    const activeOutbound = currentWalletId
      ? await OutboundTransactionTracker.listActive(currentWalletId)
      : [];
    const reserved = new Set(
      activeOutbound.flatMap((record) =>
        record.spentOutpoints.map(
          (outpoint) => `${outpoint.tx_hash}:${outpoint.tx_pos}`
        )
      )
    );
    if (currentWalletId) {
      for (const outpoint of reservedFusionOutpoints(currentWalletId)) {
        reserved.add(outpoint);
      }
    }
    const seenBatchOutpoints = new Set<string>();

    for (const request of requests) {
      for (const utxo of request.spentInputs ?? []) {
        const outpointKey = `${utxo.tx_hash}:${utxo.tx_pos}`;
        if (reserved.has(outpointKey) || seenBatchOutpoints.has(outpointKey)) {
          return [
            {
              txid: null,
              errorMessage:
                'Another outgoing transaction is already using one of these UTXOs.',
            },
          ];
        }
        seenBatchOutpoints.add(outpointKey);
      }
    }

    const results: BroadcastResult[] = [];
    // Refuse a known-held batch before handing off any of its transactions.
    for (const [index, request] of requests.entries()) {
      const holdError = await checkSendCoinHolds(
        request.rawTX,
        holdScopes[index]
      );
      if (holdError) return [holdError];
    }
    const refreshAddresses = new Set<string>();
    const { optimisticRemoveSpentByOutpoints, requestUTXORefreshForMany } =
      await getUTXOWorkerService();

    for (const [index, request] of requests.entries()) {
      const requestWalletId = holdScopes[index].walletId;
      // Holds can change while an earlier batch item is being handed off.
      const holdError = await checkSendCoinHolds(
        request.rawTX,
        holdScopes[index]
      );
      if (holdError) {
        results.push(holdError);
        break;
      }
      const result = await this.getTransactionManager().sendTransaction(
        request.rawTX,
        requestWalletId
      );
      results.push(result);

      const trackedTxid = deriveTrackedTxid(request.rawTX);
      if (result?.errorMessage || !result?.txid) {
        if (trackedTxid) {
          await OutboundTransactionTracker.remove(trackedTxid, requestWalletId);
        }
        break;
      }

      await enrichTrackedAttempt(request.rawTX, request.spentInputs, {
        ...request.options,
        walletId: requestWalletId,
      });
      void WalletBackendSyncService.observeTransaction(
        requestWalletId,
        result.txid ?? '',
        request.rawTX
      );

      if (
        request.spentInputs?.length &&
        result.broadcastState === 'broadcasted'
      ) {
        optimisticRemoveSpentByOutpoints(
          request.spentInputs.map((u) => ({
            tx_hash: u.tx_hash,
            tx_pos: u.tx_pos,
          }))
        );
      }

      const addresses = await collectRefreshAddresses(
        request.spentInputs,
        requestWalletId
      );
      for (const address of addresses) {
        refreshAddresses.add(address);
      }
    }

    if (refreshAddresses.size > 0) {
      schedulePostBroadcastRefresh(
        requestUTXORefreshForMany,
        Array.from(refreshAddresses)
      );
    }

    return results;
  }
}

// Export a singleton instance
const instance = new TransactionService();
export default instance;
