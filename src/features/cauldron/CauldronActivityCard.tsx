import React from 'react';
import { useSelector } from 'react-redux';

import type { RootState } from '../../state/store';
import { SATSINBITCOIN } from '../../utils/constants';
import { useI18n } from '../../i18n/useI18n';

type CauldronActivityCardProps = {
  walletId: number;
};

export const CauldronActivityCard: React.FC<CauldronActivityCardProps> = ({
  walletId,
}) => {
  const { t } = useI18n();
  const activity = useSelector(
    (state: RootState) =>
      state.walletSpecialActivity.byWallet[walletId]?.cauldron ?? null
  );

  if (
    !activity ||
    activity.status !== 'complete' ||
    activity.activityType !== 'cauldron' ||
    !('positionCount' in activity.payload) ||
    activity.payload.positionCount === 0
  ) {
    return null;
  }

  if (!Array.isArray(activity.payload.positions)) return null;
  const positions = activity.payload.positions.filter(
    (position) =>
      position &&
      typeof position.sats === 'string' &&
      /^\d{1,16}$/.test(position.sats)
  );
  return (
    <>
      {(['guanaco', 'cauldron'] as const).map((dex) => {
        const owned = positions.filter((p) => (p.dex ?? 'cauldron') === dex);
        if (!owned.length) return null;
        const totalBch =
          Number(owned.reduce((sum, p) => sum + BigInt(p.sats), 0n)) /
          SATSINBITCOIN;
        const tokenCount = new Set(owned.map((p) => p.tokenCategory)).size;

        return (
          <div
            key={dex}
            className="rounded-xl border border-[var(--wallet-accent)]/20 bg-[var(--wallet-surface)] p-4 space-y-2"
          >
            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="flex items-center gap-2">
                  <span className="text-sm font-semibold wallet-text-strong">
                    {dex === 'guanaco' ? 'Guanaco' : 'Cauldron'}
                  </span>
                  <span className="rounded-full border border-[var(--wallet-accent)]/30 bg-[var(--wallet-accent)]/10 px-1.5 py-0.5 text-[9px] font-bold text-[var(--wallet-accent)] uppercase tracking-wide">
                    DeFi
                  </span>
                </div>
                <div className="text-xl font-bold wallet-text-strong mt-0.5">
                  {totalBch.toFixed(8)} BCH
                </div>
              </div>
              <div className="text-right text-xs wallet-muted">
                <div>
                  {owned.length} {t('cauldron.active')}
                </div>
                <div>
                  {tokenCount} {t('cauldron.tokenCategories')}
                </div>
              </div>
            </div>
          </div>
        );
      })}
    </>
  );
};
