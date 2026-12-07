import { Network } from '../../state/slices/networkSlice';
import { networkProfile } from '../../utils/networkProfile';

function env(name: string): string | undefined {
  const metaEnv: Record<string, unknown> =
    typeof import.meta !== 'undefined'
      ? (import.meta as ImportMeta & { env?: Record<string, unknown> }).env ??
        {}
      : {};
  const nodeEnv: Record<string, unknown> =
    typeof process !== 'undefined'
      ? (process as { env?: Record<string, unknown> }).env ?? {}
      : {};

  const viteValue = metaEnv[name];
  const nodeValue = nodeEnv[name];
  if (typeof viteValue === 'string') return viteValue;
  if (typeof nodeValue === 'string') return nodeValue;
  return undefined;
}

function normalizeBaseUrl(value: string): string {
  return value.replace(/\/+$/, '');
}

/** Cauldron serves mainnet and chipnet; any other network has no deployment. */
function isCauldronChipnet(network: Network): boolean {
  if (network === Network.CHIPNET) return true;
  if (network === Network.MAINNET) return false;
  throw new Error(
    `Cauldron is not available on ${networkProfile(network).label}.`
  );
}

export function getCauldronAppBaseUrl(network: Network): string {
  const override = isCauldronChipnet(network)
    ? env('VITE_CAULDRON_CHIPNET_BASE_URL') || env('CAULDRON_CHIPNET_BASE_URL')
    : env('VITE_CAULDRON_MAINNET_BASE_URL') || env('CAULDRON_MAINNET_BASE_URL');

  if (override) return normalizeBaseUrl(override);

  return normalizeBaseUrl('https://app.cauldron.quest');
}

export function getCauldronApiBaseUrl(network: Network): string {
  const override = isCauldronChipnet(network)
    ? env('VITE_CAULDRON_CHIPNET_API_BASE_URL') ||
      env('CAULDRON_CHIPNET_API_BASE_URL')
    : env('VITE_CAULDRON_MAINNET_API_BASE_URL') ||
      env('CAULDRON_MAINNET_API_BASE_URL');

  if (override) return normalizeBaseUrl(override);

  return normalizeBaseUrl(
    isCauldronChipnet(network)
      ? 'https://indexer-chipnet.riften.net/cauldron'
      : 'https://indexer.riften.net/cauldron'
  );
}

export function getGuanacoApiBaseUrl(): string {
  return normalizeBaseUrl(
    env('VITE_GUANACO_API_BASE_URL') || 'https://api.guanaco.fi'
  );
}

function normalizeServerList(raw: string): string[] {
  return raw
    .split(/[\n,\s]+/)
    .map((value) => value.trim())
    .filter(Boolean);
}

export function getCauldronRostrumServers(network: Network): string[] {
  const networkSpecific = isCauldronChipnet(network)
    ? env('VITE_CAULDRON_CHIPNET_ROSTRUM_SERVERS') ||
      env('CAULDRON_CHIPNET_ROSTRUM_SERVERS')
    : env('VITE_CAULDRON_MAINNET_ROSTRUM_SERVERS') ||
      env('CAULDRON_MAINNET_ROSTRUM_SERVERS');
  const shared =
    env('VITE_CAULDRON_ROSTRUM_SERVERS') || env('CAULDRON_ROSTRUM_SERVERS');

  const configured = normalizeServerList(networkSpecific || shared || '');
  if (configured.length > 0) {
    return configured;
  }

  // Selene currently points both networks at the same Cauldron Rostrum host.
  return ['rostrum.cauldron.quest:50004'];
}
