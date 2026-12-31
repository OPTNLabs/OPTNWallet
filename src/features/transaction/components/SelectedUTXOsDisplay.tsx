// src/components/transaction/SelectedUTXOsDisplay.tsx
import { useState, type KeyboardEvent } from 'react';
import { UTXO } from '../../../types/types';
import Popup from './Popup';
import { useSelector } from 'react-redux';
import { RootState } from '../../../state/store';
import useSharedTokenMetadata from '../../../hooks/useSharedTokenMetadata';
import BitcoinCashLogo from '../../../components/ui/BitcoinCashLogo';
import TokenIdentityBadge from '../../../components/ui/TokenIdentityBadge';
import {
  formatAtomicTokenAmount,
  resolveTokenPresentation,
} from '../../../utils/tokenPresentation';
import { coinDepth } from '../../../platform/desktop/fusionCoinDepth';
import { outpointKey } from '../../../platform/desktop/CoinLabelService';
import { FusionBadge } from '../../../components/FusionBadge';
import { selectWalletId } from '../../../state/slices/walletSlice';
import { useI18n } from '../../../i18n/useI18n';
import MaskedValue from '../../../components/ui/MaskedValue';

interface SelectedUTXOsDisplayProps {
  selectedUtxos: UTXO[];
  selectedAddresses: string[];
  selectedContractAddresses: string[];
  totalSelectedUtxoAmount: bigint;
  handleUtxoClick: (utxo: UTXO) => void;
}

// ---- BigInt-safe formatting helpers ----
const SATS_PER_BCH = 100_000_000n;

function toBigIntSats(v: unknown): bigint {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number') return BigInt(Math.trunc(v));
  if (typeof v === 'string' && v.trim() !== '') {
    try {
      return BigInt(v);
    } catch {
      return 0n;
    }
  }
  return 0n;
}

function formatSatsToBchString(satsLike: bigint | number): string {
  const sats =
    typeof satsLike === 'bigint' ? satsLike : BigInt(Math.trunc(satsLike));
  const sign = sats < 0n ? '-' : '';
  const abs = sats < 0n ? -sats : sats;

  const whole = abs / SATS_PER_BCH;
  const frac = abs % SATS_PER_BCH;

  const fracStr = frac.toString().padStart(8, '0').replace(/0+$/, '');

  return sign + whole.toString() + (fracStr ? `.${fracStr}` : '');
}

export default function SelectedUTXOsDisplay({
  selectedUtxos,
  selectedAddresses,
  selectedContractAddresses,
  totalSelectedUtxoAmount,
  handleUtxoClick,
}: SelectedUTXOsDisplayProps) {
  const { t } = useI18n();
  const [showPopup, setShowPopup] = useState(false);
  const tokenMetadata = useSharedTokenMetadata(
    selectedUtxos.map((u) => u.token?.category).filter((c): c is string => !!c)
  );

  const prices = useSelector((s: RootState) => s.priceFeed);
  const walletId = useSelector(selectWalletId);
  const bchUsd = prices['BCH-USD']?.price ?? 0;

  const togglePopup = () => setShowPopup((v) => !v);

  // Total BCH string (BigInt-safe)
  const totalBchStr = formatSatsToBchString(totalSelectedUtxoAmount);
  const totalBchNum = parseFloat(totalBchStr);
  const totalUsd = Number.isFinite(totalBchNum)
    ? (totalBchNum * bchUsd).toFixed(2)
    : '0.00';

  return (
    <div className="mb-4">
      {selectedUtxos.length > 0 ? (
        <div className="flex justify-between items-center mb-4">
          <div>
            <h3 className="text-lg font-semibold">
              {t('builder.selectedFunds')}
            </h3>
          </div>
          <button
            onClick={togglePopup}
            className="wallet-btn-primary font-bold py-1 px-2"
          >
            {t('builder.reviewFunds')}
          </button>
        </div>
      ) : selectedAddresses.length > 0 ||
        selectedContractAddresses.length > 0 ? (
        <div className="text-sm wallet-muted">
          {t('builder.noFundsSelected')}
        </div>
      ) : (
        <></>
      )}

      {showPopup && (
        <Popup closePopups={() => setShowPopup(false)}>
          <h3 className="text-lg font-semibold text-center mb-4">
            {t('builder.selectedFunds')}
          </h3>
          <div className="max-h-[50vh] overflow-y-auto">
            {selectedUtxos.length === 0 ? (
              <p>{t('builder.noUtxosSelected')}</p>
            ) : (
              selectedUtxos.map((utxo) => {
                const key = utxo.id ?? `${utxo.tx_hash}-${utxo.tx_pos}`;
                const isToken = !!utxo.token;
                const cat = utxo.token?.category;
                const meta = cat ? tokenMetadata[cat] : null;
                const fallback = utxo.token?.BcmrTokenMetadata
                  ? {
                      name: utxo.token.BcmrTokenMetadata.name,
                      symbol: utxo.token.BcmrTokenMetadata.token.symbol,
                      decimals: utxo.token.BcmrTokenMetadata.token.decimals,
                      iconUri: utxo.token.BcmrTokenMetadata.uris?.icon ?? null,
                    }
                  : null;
                const presentation = resolveTokenPresentation(
                  cat ?? '',
                  meta,
                  fallback
                );

                // BigInt-safe sats (handles contract UTXOs that may use bigint)
                const sats = toBigIntSats(utxo.amount ?? utxo.value);

                return (
                  <div
                    key={key}
                    onClick={() => handleUtxoClick(utxo)}
                    onKeyDown={(event: KeyboardEvent<HTMLDivElement>) => {
                      if (event.key !== 'Enter' && event.key !== ' ') return;
                      event.preventDefault();
                      handleUtxoClick(utxo);
                    }}
                    role="button"
                    tabIndex={0}
                    className="flex flex-col items-start mb-2 w-full break-words whitespace-normal border border-[var(--wallet-border)] p-2 rounded wallet-surface-strong"
                  >
                    {/* Address */}
                    <span className="w-full">
                      <MaskedValue
                        value={
                          meta
                            ? utxo.tokenAddress ?? utxo.address
                            : utxo.address
                        }
                        label={
                          meta
                            ? t('builder.tokenAddress')
                            : t('builder.bchAddress')
                        }
                        ariaLabel={
                          meta
                            ? t('builder.tokenAddress')
                            : t('builder.bchAddress')
                        }
                        embedded
                      />
                    </span>

                    {/* Conditional rendering based on whether it's a token */}
                    {isToken ? (
                      <span className="w-full">
                        {t('builder.amount')}:{' '}
                        {formatAtomicTokenAmount(
                          utxo.token!.amount,
                          presentation.decimals
                        )}{' '}
                        {presentation.symbol || t('utxo.tokens')}
                      </span>
                    ) : (
                      <>
                        <span className="w-full">
                          {formatSatsToBchString(sats)} BCH
                          {walletId > 0 && (
                            <FusionBadge
                              depth={coinDepth(
                                walletId,
                                outpointKey(utxo.tx_hash, utxo.tx_pos)
                              )}
                              className="ml-2"
                            />
                          )}
                        </span>
                        <span className="w-full">
                          {t('builder.txHash')}:{' '}
                          <MaskedValue
                            value={utxo.tx_hash}
                            label={t('history.transactionId')}
                            ariaLabel={t('history.transactionId')}
                            copySuccessMessageKey="history.transactionCopied"
                            className="text-xs"
                            embedded
                          />
                        </span>
                      </>
                    )}

                    {/* Contract Function */}
                    {utxo.contractFunction && (
                      <span className="w-full">
                        {t('builder.contractFunction')}: {utxo.contractFunction}
                      </span>
                    )}
                    {!utxo.unlocker && utxo.abi && (
                      <span className="wallet-danger-text w-full">
                        {t('builder.missingUnlocker')}
                      </span>
                    )}

                    {/* Token Metadata Preview */}
                    <div className="flex justify-between items-center mt-2">
                      {isToken ? (
                        <TokenIdentityBadge
                          presentation={presentation}
                          className="w-full"
                          avatarClassName="h-6 w-6"
                          primaryClassName="text-sm"
                          secondaryClassName="text-[11px]"
                          detail={
                            <span className="text-sm font-medium wallet-muted">
                              {utxo.token?.nft ? t('utxo.nft') : t('utxo.ft')}
                            </span>
                          }
                        />
                      ) : (
                        <>
                          <div className="flex items-center">
                            <BitcoinCashLogo className="text-3xl mr-2" />
                            <span className="font-medium">
                              {t('assets.bitcoinCash')}
                            </span>
                          </div>
                          <span />
                        </>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </Popup>
      )}

      {selectedUtxos.length > 0 && (
        <div className="mt-4">
          <h3 className="flex flex-col">
            <span>
              {`${t(
                selectedUtxos.length === 1
                  ? 'builder.selectedItem'
                  : 'builder.selectedItems',
                { count: selectedUtxos.length }
              )} - ${totalBchStr} BCH`}
            </span>
            <span>{`$ ${totalUsd} USD`}</span>
          </h3>
        </div>
      )}
    </div>
  );
}
