import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useSelector } from 'react-redux';
import { MdChatBubbleOutline } from 'react-icons/md';
import { FaCoins, FaCogs, FaThLarge, FaTools, FaWallet } from 'react-icons/fa';
import AddonsRegistry from '../../services/AddonsRegistry';
import type { AddonAppDefinition, AddonManifest } from '../../types/addons';
import PageHeader from '../../components/ui/PageHeader';
import SectionCard from '../../components/ui/SectionCard';
import SectionHeader from '../../components/ui/SectionHeader';
import { DexAppTile } from './DexAppTile';
import ActionTile from '../../components/ui/ActionTile';
import SegmentedSubnav from '../../components/ui/SegmentedSubnav';
import TokenAvatar from '../../components/ui/TokenAvatar';
import WalletScreen from '../../components/ui/WalletScreen';
import {
  type AppsViewCategory,
  APP_BROWSE_CATEGORIES,
  compareAppsForBrowse,
  getAppCategory,
  getAppDescription,
  getAppIconFrame,
  groupAppsByCategory,
  isComingSoonApp,
  shouldHideApp,
} from './appsViewHelpers';
import { Capacitor } from '@capacitor/core';
import { hasCapability } from '../../platform/capabilities';
import { useI18n } from '../../i18n/useI18n';
import { selectCurrentNetwork } from '../../state/selectors/networkSelectors';
import { Network } from '../../state/slices/networkSlice';
import {
  getLocalizedAddonAppDescription,
  getLocalizedAddonAppName,
} from '../../services/addons/AddonLocale';
import FriendlyErrorPanel from '../../components/ui/FriendlyErrorPanel';
import RemoteImg from '../../components/RemoteImg';

type AppCard = {
  id: string;
  name: string;
  icon: string;
  description: string;
  category: AppsViewCategory;
  comingSoon?: boolean;
  disabled?: boolean;
};

type Filter = 'All' | AppCard['category'];

const DEFAULT_ICON = '/assets/images/OPTNWelcome1.png';

const FILTERS: Filter[] = ['All', ...APP_BROWSE_CATEGORIES];

const AppsView = () => {
  const navigate = useNavigate();
  const { t, locale } = useI18n();
  const currentNetwork = useSelector(selectCurrentNetwork);
  const devMode = import.meta.env.DEV;
  const isNativeRuntime = Capacitor.isNativePlatform();
  const cashFusionEnabled = hasCapability('cashFusion');
  const [cards, setCards] = useState<AppCard[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>('All');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let mounted = true;

    (async () => {
      try {
        setError(null);
        setLoading(true);
        const reg = AddonsRegistry();
        await reg.init();
        const manifests: AddonManifest[] = reg.getAddons();
        const out: AppCard[] = [];

        for (const m of manifests) {
          for (const a of (m.apps ?? []) as AddonAppDefinition[]) {
            const appId = `${m.id}:${a.id}`;
            const appName = a.name;
            const localizedAppName = getLocalizedAddonAppName(m, a, locale);
            const comingSoon = isComingSoonApp(appId, appName);
            const normalizedName = appName.toLowerCase();
            const resolvedIcon =
              normalizedName === 'airdrops'
                ? '/assets/images/OPTNUIkeyline2.png'
                : a.iconUri || m.iconUri || DEFAULT_ICON;
            out.push({
              id: appId,
              name: localizedAppName,
              icon: resolvedIcon as string,
              description: getLocalizedAddonAppDescription(m, a, locale),
              category: getAppCategory({ id: appId, name: appName }),
              comingSoon,
              disabled: comingSoon && !devMode,
            });
          }
        }

        out.push({
          id: 'optn.wallet.contracts',
          name: 'Contracts',
          icon: '/assets/images/OPTNUIkeyline2.png',
          description: t('apps.contractsDescription'),
          category: 'Wallet',
        });

        out.push({
          id: 'optn.wallet.quantumroot',
          name: 'Quantumroot',
          icon: '/assets/images/OPTNUIkeyline2.png',
          description: t('apps.quantumrootDescription'),
          category: 'Wallet',
        });

        const cashFusionApp: AppCard = {
          id: 'optn.wallet.cashfusion',
          name: 'CashFusion',
          icon: '/assets/images/OPTNUIkeyline2.png',
          description: t('apps.cashFusionDescription'),
          category: 'Wallet',
        };
        if (cashFusionEnabled) {
          out.push(cashFusionApp);
        }

        out.push({
          id: 'optn.wallet.nostr-chat',
          name: 'Chat',
          icon: DEFAULT_ICON,
          description: t('apps.chatDescription'),
          category: 'Utils',
        });

        if (mounted) {
          setCards(
            out
              .filter((app) => !shouldHideApp(app.id, app.name))
              .sort(compareAppsForBrowse)
          );
        }
      } catch (e: unknown) {
        if (mounted) {
          setError(e instanceof Error ? e.message : String(e));
        }
      } finally {
        if (mounted) setLoading(false);
      }
    })();

    return () => {
      mounted = false;
    };
  }, [cashFusionEnabled, devMode, locale, t]);

  const filteredCards = useMemo(
    () =>
      filter === 'All'
        ? cards
        : cards.filter((card) => card.category === filter),
    [cards, filter]
  );
  const groupedCards = useMemo(
    () => groupAppsByCategory(filteredCards),
    [filteredCards]
  );
  const categoryLabel = (category: AppsViewCategory): string =>
    category === 'Wallet'
      ? t('apps.wallet')
      : category === 'Token'
        ? t('apps.token')
        : category === 'Advanced'
          ? t('apps.advanced')
          : t('apps.utils');
  const categoryDescription = (category: AppsViewCategory): string =>
    category === 'Wallet'
      ? t('apps.walletBestFor')
      : category === 'Token'
        ? t('apps.tokenBestFor')
        : category === 'Advanced'
          ? t('apps.advancedBestFor')
          : t('apps.utilsBestFor');

  const renderAppCard = (app: AppCard) =>
    !app.disabled &&
    !(app.comingSoon && isNativeRuntime && !devMode) &&
    [
      'optn.builtin.demo:cauldronSwapApp',
      'optn.builtin.cauldron:cauldronSwapApp',
    ].includes(app.id) ? (
      <DexAppTile
        key={app.id}
        title={app.name}
        description={getAppDescription(app)}
        combined={currentNetwork === Network.MAINNET}
        onClick={() =>
          navigate(`/apps/${app.id}`, { state: { returnTo: '/apps' } })
        }
      />
    ) : (
      <ActionTile
        key={app.id}
        compact
        title={app.name}
        description={getAppDescription(app)}
        layout="horizontal"
        descriptionLines={2}
        className="overflow-hidden"
        style={{ height: '112px' }}
        disabled={
          app.disabled || (app.comingSoon && isNativeRuntime && !devMode)
        }
        trailing={
          isComingSoonApp(app.id, app.name) ? (
            <span className="inline-flex items-center rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-[11px] font-semibold text-amber-200">
              {t('apps.comingSoon')}
            </span>
          ) : null
        }
        onClick={
          app.disabled
            ? undefined
            : () => {
                if (app.id === 'optn.wallet.contracts') {
                  navigate('/contract', {
                    state: { returnTo: '/apps' },
                  });
                  return;
                }
                if (app.id === 'optn.wallet.quantumroot') {
                  navigate('/quantumroot', {
                    state: { returnTo: '/apps' },
                  });
                  return;
                }
                if (app.id === 'optn.wallet.cashfusion') {
                  // First-class app route — not Settings (that felt like a UI bug).
                  navigate('/cashfusion', {
                    state: { returnTo: '/apps' },
                  });
                  return;
                }
                if (app.id === 'optn.wallet.nostr-chat') {
                  navigate('/chat', { state: { returnTo: '/apps' } });
                  return;
                }
                if (app.name.toLowerCase().includes('paryonusd')) {
                  navigate('/paryon', {
                    state: { returnTo: '/apps' },
                  });
                  return;
                }
                if (
                  app.id ===
                  'optn.builtin.paper-wallet-sweep:paperWalletSweepApp'
                ) {
                  navigate('/paper-wallet-sweep', {
                    state: { returnTo: '/apps' },
                  });
                  return;
                }
                navigate(`/apps/${app.id}`, {
                  state: { returnTo: '/apps' },
                });
              }
        }
        icon={
          app.id === 'optn.builtin.cauldron:cauldronSwapApp' ||
          app.id === 'optn.builtin.events:airdropsApp' ||
          app.id === 'optn.wallet.contracts' ||
          app.id === 'optn.wallet.quantumroot' ||
          app.id === 'optn.wallet.cashfusion' ||
          app.id === 'optn.wallet.nostr-chat' ||
          app.id === 'optn.builtin.fundme:fundmeApp' ? (
            <div
              className={`flex h-8 w-8 items-center justify-center overflow-hidden rounded-2xl border border-[var(--wallet-border)] bg-[color-mix(in_oklab,var(--wallet-surface-strong)_72%,transparent)] ${getAppIconFrame(app)}`}
            >
              {app.id === 'optn.wallet.nostr-chat' ? (
                <MdChatBubbleOutline className="text-xl" aria-hidden="true" />
              ) : (
                <RemoteImg
                  src={app.icon}
                  alt={app.name}
                  className="h-full w-full object-contain p-1"
                />
              )}
            </div>
          ) : (
            <div
              className={`flex h-8 w-8 items-center justify-center rounded-2xl ${getAppIconFrame(app)}`}
            >
              <TokenAvatar
                iconUri={app.icon}
                name={app.name}
                sizeClassName="h-8 w-8"
              />
            </div>
          )
        }
      />
    );
  return (
    <WalletScreen maxWidthClassName="max-w-md">
      <div className="flex h-full min-h-0 flex-col gap-4">
        <PageHeader
          title={t('apps.title')}
          subtitle={
            currentNetwork === Network.CHIPNET
              ? t('network.chipnet')
              : undefined
          }
          compact
        />

        <SectionCard className="p-3 wallet-surface-strong">
          <SectionHeader
            title={t('apps.browse')}
            subtitle={t('apps.browseSubtitle')}
            compact
          />
          <SegmentedSubnav
            value={filter}
            onChange={setFilter}
            options={FILTERS.map((value) => ({
              value,
              icon:
                value === 'Wallet' ? (
                  <FaWallet />
                ) : value === 'Token' ? (
                  <FaCoins />
                ) : value === 'Advanced' ? (
                  <FaCogs />
                ) : value === 'Utils' ? (
                  <FaTools />
                ) : (
                  <FaThLarge />
                ),
              label:
                value === 'Wallet'
                  ? t('apps.wallet')
                  : value === 'Token'
                    ? t('apps.token')
                    : value === 'Advanced'
                      ? t('apps.advanced')
                      : value === 'Utils'
                        ? t('apps.utils')
                        : t('apps.all'),
            }))}
          />
        </SectionCard>

        {error && (
          <div className="space-y-1">
            <FriendlyErrorPanel
              title={t('apps.loadFailed')}
              message={t('apps.loadFailed')}
            />
            <details>
              <summary className="flex min-h-[44px] cursor-pointer items-center text-xs font-semibold wallet-muted">
                {t('send.technicalDetails')}
              </summary>
              <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-xl border border-[var(--wallet-border)] wallet-surface-strong p-3 text-[11px] wallet-muted">
                {error}
              </pre>
            </details>
          </div>
        )}

        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain pr-1 space-y-3">
          <div className="space-y-2.5">
            {loading && cards.length === 0 ? (
              <div aria-busy="true" aria-live="polite">
                {Array.from({ length: 3 }, (_, index) => (
                  <div
                    key={index}
                    className="h-28 animate-pulse rounded-2xl border border-[var(--wallet-border)] bg-[var(--wallet-surface)]"
                  />
                ))}
                <p className="text-center text-sm wallet-muted">
                  {t('apps.loadingApp')}
                </p>
              </div>
            ) : groupedCards.length > 0 ? (
              groupedCards.map((group) => (
                <SectionCard key={group.category} className="p-3">
                  <SectionHeader
                    title={categoryLabel(group.category)}
                    subtitle={categoryDescription(group.category)}
                    compact
                  />
                  <div className="space-y-2.5">
                    {group.apps.map(renderAppCard)}
                  </div>
                </SectionCard>
              ))
            ) : (
              <div className="rounded-2xl border border-[var(--wallet-border)] p-4 text-sm wallet-muted">
                {t('apps.empty')}
              </div>
            )}
          </div>
        </div>
      </div>
    </WalletScreen>
  );
};

export default AppsView;
