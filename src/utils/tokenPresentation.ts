import {
  getBcmrMetadataStatusLabel,
  getBcmrMetadataStatusTone,
  type BcmrTokenMetadataState,
} from '../types/bcmr';
import { shortenHash } from './shortenHash';

export type TokenPresentationStatusTone =
  | 'accent'
  | 'muted'
  | 'warning'
  | 'danger';

export type TokenPresentationFallback = {
  name?: string | null;
  symbol?: string | null;
  decimals?: number | null;
  iconUri?: string | null;
};

export type TokenPresentation = {
  category: string;
  primaryLabel: string;
  secondaryLabel: string | null;
  name: string;
  symbol: string;
  decimals: number;
  iconUri: string | null;
  statusLabel: string | null;
  statusTone: TokenPresentationStatusTone | null;
  hasSnapshot: boolean;
  hasFallback: boolean;
  shortCategory: string;
};

function pickString(...values: Array<string | null | undefined>): string {
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (trimmed) return trimmed;
  }
  return '';
}

function pickNumber(...values: Array<number | null | undefined>): number {
  for (const value of values) {
    if (
      typeof value === 'number' &&
      Number.isInteger(value) &&
      value >= 0 &&
      value <= 18
    )
      return value;
  }
  return 0;
}

const GUA_CATEGORY =
  '742a7585d0d5cb35b2a45d26425e23b059b72e82d7036dd97e85da5ab57a8d6c';

// Offline copy of the GUA BCMR icon, keyed by its immutable IPFS content ID.
const GUA_BCMR_ICON =
  'bafkreib6ftaka4cs7v6vcnxvdb23bnwx64lq5z57v6nx4llwi47lzblite';

export function shortTokenCategory(category: string): string {
  return shortenHash(String(category ?? '').trim(), 4, 4);
}

export function formatAtomicTokenAmount(
  amount: bigint | number | string,
  decimals = 0
): string {
  const normalizedDecimals = pickNumber(decimals);
  if (normalizedDecimals <= 0) {
    return typeof amount === 'bigint' ? amount.toString() : String(amount);
  }

  const amountString =
    typeof amount === 'bigint'
      ? amount.toString()
      : typeof amount === 'number'
        ? Number.isFinite(amount)
          ? Math.trunc(amount).toString()
          : '0'
        : String(amount).trim();

  if (!amountString) return '0';

  const isNegative = amountString.startsWith('-');
  const unsigned = isNegative ? amountString.slice(1) : amountString;
  if (!/^\d+$/.test(unsigned)) return '0';

  if (unsigned.length <= normalizedDecimals) {
    const fractional = unsigned
      .padStart(normalizedDecimals, '0')
      .replace(/0+$/, '');
    return `${isNegative ? '-' : ''}0${fractional ? `.${fractional}` : ''}`;
  }

  const whole = unsigned.slice(0, unsigned.length - normalizedDecimals);
  const fractional = unsigned
    .slice(unsigned.length - normalizedDecimals)
    .replace(/0+$/, '');
  return `${isNegative ? '-' : ''}${whole}${fractional ? `.${fractional}` : ''}`;
}

export function getTokenPresentationStatusClassName(
  tone: TokenPresentationStatusTone
): string {
  switch (tone) {
    case 'accent':
      return 'wallet-accent-text';
    case 'warning':
      return 'wallet-warning-text';
    case 'danger':
      return 'wallet-danger-text';
    case 'muted':
    default:
      return 'wallet-muted';
  }
}

export function resolveTokenPresentation(
  category: string,
  metadata?: Pick<
    BcmrTokenMetadataState,
    | 'status'
    | 'freshness'
    | 'name'
    | 'symbol'
    | 'decimals'
    | 'iconUri'
    | 'snapshot'
    | 'isRefreshing'
    | 'identityStatus'
    | 'identityAssurance'
    | 'identityFinal'
  > | null,
  fallback?: TokenPresentationFallback | null
): TokenPresentation {
  // Legacy UTXO/cache metadata cannot override a scoped runtime observation.
  if (metadata?.identityStatus) fallback = null;
  const normalizedCategory = String(category ?? '').trim();
  const shortCategory = shortTokenCategory(normalizedCategory);
  const hasSnapshot = Boolean(metadata?.snapshot);
  const hasFallback = Boolean(
    fallback &&
      (fallback.name != null ||
        fallback.symbol != null ||
        fallback.decimals != null ||
        fallback.iconUri != null)
  );

  const fallbackName = pickString(fallback?.name);
  const fallbackSymbol = pickString(fallback?.symbol);
  const fallbackIconUri = pickString(fallback?.iconUri);
  const fallbackDecimals = pickNumber(fallback?.decimals);

  const isGua = normalizedCategory.toLowerCase() === GUA_CATEGORY;
  const name =
    [
      hasSnapshot && metadata?.snapshot?.name,
      hasSnapshot && metadata?.name,
      isGua ? 'Guanaco' : fallbackName,
    ].find(
      (value): value is string =>
        typeof value === 'string' &&
        !!value.trim() &&
        value.trim().toLowerCase() !== normalizedCategory.toLowerCase()
    ) || (isGua ? 'Guanaco' : '');
  const symbol = hasSnapshot
    ? pickString(metadata?.symbol, fallbackSymbol)
    : fallbackSymbol;
  // Placeholder snapshots and market rows can represent unknown precision as zero.
  const decimals = isGua
    ? 4 // Verified GUA BCMR denomination.
    : pickNumber(hasSnapshot ? metadata?.decimals : null, fallbackDecimals);
  const registeredIcon = pickString(metadata?.snapshot?.uris?.icon);
  // A runtime identity shows only an image the host fetched under the wallet's
  // transport policy; a URI there would make the webview contact its host.
  const iconUri = metadata?.identityStatus
    ? metadata.iconUri?.startsWith('data:image/')
      ? metadata.iconUri
      : null
    : hasSnapshot
      ? pickString(metadata?.iconUri, fallbackIconUri) || null
      : fallbackIconUri || null;
  const useCachedGuaIcon =
    isGua && (registeredIcon === `ipfs://${GUA_BCMR_ICON}` || !registeredIcon);

  const primaryLabel = pickString(name, symbol, shortCategory);
  const secondaryLabel = name && symbol && name !== symbol ? symbol : null;

  const shouldShowStatus =
    Boolean(metadata?.identityStatus) ||
    metadata?.status === 'loading' ||
    metadata?.isRefreshing === true ||
    metadata?.freshness === 'refreshing';
  const statusLabel = shouldShowStatus
    ? getBcmrMetadataStatusLabel(metadata)
    : null;
  const statusTone: TokenPresentationStatusTone | null = shouldShowStatus
    ? getBcmrMetadataStatusTone(metadata)
    : null;

  return {
    category: normalizedCategory,
    primaryLabel,
    secondaryLabel,
    name,
    symbol,
    decimals,
    iconUri: useCachedGuaIcon
      ? '/assets/images/gua-token.svg'
      : (!metadata?.identityStatus && isGua && registeredIcon) ||
        iconUri ||
        null,
    statusLabel,
    statusTone,
    hasSnapshot,
    hasFallback,
    shortCategory,
  };
}
