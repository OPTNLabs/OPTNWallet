import { DerivationPath, type WalletAdapter, type SignTransactionResult } from '@wizardconnect/wallet';
import type { SignTransactionRequest } from '@wizardconnect/core';
import WalletManager from '../../apis/WalletManager/WalletManager';
import KeyService from '../KeyService';
import { Network } from '../../state/slices/networkSlice';
import { derivePublicKeyFromXpub } from './derivation';
import {
  getOrCreateRuntimeRelayKey,
  hydrateRelayKeys,
} from './relayKeyStore';
import { signWizardConnectTransaction } from './signing';
import { store } from '../../state/store';
import { signWithTrezor, signWithLedger, signWithOneKey } from '../hardware/hardwareWalletSigning';
import getElectrumAdapter from '../ElectrumAdapter';
import { decodeWizardConnectTransaction } from './transaction';


import { parseNetwork } from '../../utils/networkProfile';
type WalletSnapshot = {
  walletId: number;
  walletName: string;
  mnemonic: string;
  passphrase: string;
  network: Network;
  accountPath: string;
  xpubs: Record<DerivationPath, string>;
};

export class OptnWizardWalletAdapter implements WalletAdapter {
  walletName: string;
  walletIcon: string;

  private snapshot: WalletSnapshot;

  private constructor(snapshot: WalletSnapshot) {
    this.snapshot = snapshot;
    this.walletName = snapshot.walletName;
    this.walletIcon = 'https://optnlabs.com/logo.png';
  }

  static async create(walletId: number): Promise<OptnWizardWalletAdapter> {
    const walletManager = WalletManager();
    const walletInfo = await walletManager.getWalletInfo(walletId);

    if (!walletInfo?.mnemonic) {
      throw new Error('Unable to load wallet mnemonic for WizardConnect');
    }

    const network =
      (parseNetwork(walletInfo.networkType) ?? Network.CHIPNET);
    const mnemonic = walletInfo.mnemonic;
    const passphrase = walletInfo.passphrase ?? '';
    const walletXpubs = await KeyService.getWalletXpubs(walletId);
    const xpubs = {
      [DerivationPath.Receive]: walletXpubs.receive,
      [DerivationPath.Change]: walletXpubs.change,
      [DerivationPath.Cauldron]: walletXpubs.defi,
    };

    await hydrateRelayKeys(walletId);
    return new OptnWizardWalletAdapter({
      walletId,
      walletName: walletInfo.wallet_name || 'OPTN Wallet',
      mnemonic,
      passphrase,
      network,
      accountPath: walletInfo.derivation_path,
      xpubs,
    });
  }

  getRelayPrivateKey(uri: string): Uint8Array {
    return getOrCreateRuntimeRelayKey(this.snapshot.walletId, uri);
  }

  getPublicKey(path: DerivationPath, index: bigint): Uint8Array {
    const xpub = this.getXpub(path);
    return derivePublicKeyFromXpub(xpub, index);
  }

  getXpub(path: DerivationPath): string {
    const xpub = this.snapshot.xpubs[path];
    if (!xpub) {
      throw new Error(`Missing xpub for path ${String(path)}`);
    }
    return xpub;
  }

  async signTransaction(request: SignTransactionRequest): Promise<SignTransactionResult> {
    const decoded = decodeWizardConnectTransaction(request.transaction);
    request = {
      ...request,
      transaction: { ...request.transaction, ...decoded },
    };
    const state = store.getState() as unknown as { hardwareWallet?: { type: string; connected: boolean } };
    const hw = state.hardwareWallet;

    if (hw?.connected && hw.type === 'trezor') {
      const signedTransaction = await signWithTrezor(
        request,
        this.snapshot.network,
        this.snapshot.accountPath
      );
      return { signedTransaction };
    }

    if (hw?.connected && hw.type === 'onekey') {
      const signedTransaction = await signWithOneKey(
        request,
        this.snapshot.network,
        this.snapshot.accountPath
      );
      return { signedTransaction };
    }

    if (hw?.connected && hw.type === 'ledger') {
      const adapter = getElectrumAdapter();
      const fetchRawTx = async (txid: string): Promise<string> => {
        const result = await adapter.request('blockchain.transaction.get', txid, false);
        return result as string;
      };
      const signedTransaction = await signWithLedger(
        request,
        this.snapshot.network,
        fetchRawTx,
        this.snapshot.accountPath
      );
      return { signedTransaction };
    }

    if (hw?.connected && hw.type === 'keystone') {
      // Keystone uses QR-based air-gap signing — cannot sign inline here.
      // The send UI must display the QR and collect the signed result separately.
      throw new Error(
        'Keystone signing requires QR interaction. Use the Keystone signing modal from the send screen.'
      );
    }

    const signedTransaction = await signWizardConnectTransaction(request, {
      mnemonic: this.snapshot.mnemonic,
      passphrase: this.snapshot.passphrase,
      network: this.snapshot.network,
      accountPath: this.snapshot.accountPath,
    });

    return { signedTransaction };
  }
}
