import { binToHex, cashAddressToLockingBytecode } from '@bitauth/libauth';
import { DUST } from '../../utils/constants';

export const OPTN_DEX_PLUGIN_ADDRESS_PLACEHOLDER =
  'DELETE_THIS_SECTION_PUT_ADDRESS_HERE';

const MAX_OPTN_DEX_PLUGIN_BPS = 1000n;

export type OptnDexPluginRecipient = {
  id: string;
  address: string;
  envKey?: string;
};

export type OptnDexPluginConfig = {
  bps: bigint;
  maxUsd: number;
  maxSatoshis: bigint;
  recipients: ReadonlyArray<OptnDexPluginRecipient>;
};

export type ActiveOptnDexRecipient = {
  id: string;
  address: string;
  lockingBytecode: Uint8Array;
};

export type OptnDexPluginOutput = ActiveOptnDexRecipient & {
  valueSatoshis: bigint;
};

export const OPTN_DEX_PLUGIN_CONFIG: OptnDexPluginConfig = {
  // 0.25% (25 bps) of net BCH trade value, capped at $1 USD when BCH-USD price is known.
  bps: 25n,
  maxUsd: 1,
  maxSatoshis: 0n,
  recipients: [
    {
      // CyberAshven: delete this section and put your bitcoincash: address here.
      id: 'CyberAshven',
      address: OPTN_DEX_PLUGIN_ADDRESS_PLACEHOLDER,
      envKey: 'VITE_OPTN_DEX_RECIPIENT_CYBERASHVEN',
    },
    {
      // Lightswarm: delete this section and put your bitcoincash: address here.
      id: 'Lightswarm',
      address: OPTN_DEX_PLUGIN_ADDRESS_PLACEHOLDER,
      envKey: 'VITE_OPTN_DEX_RECIPIENT_LIGHTSWARM',
    },
    {
      // SayoshiNakamario: delete this section and put your bitcoincash: address here.
      id: 'SayoshiNakamario',
      address: OPTN_DEX_PLUGIN_ADDRESS_PLACEHOLDER,
      envKey: 'VITE_OPTN_DEX_RECIPIENT_SAYOSHINAKAMARIO',
    },
  ],
};

function env(name: string): string | undefined {
  const metaEnv: Record<string, unknown> =
    typeof import.meta !== 'undefined'
      ? ((import.meta as ImportMeta & { env?: Record<string, unknown> }).env ??
        {})
      : {};
  const nodeEnv: Record<string, unknown> =
    typeof process !== 'undefined'
      ? ((process as { env?: Record<string, unknown> }).env ?? {})
      : {};

  const viteValue = metaEnv[name];
  const nodeValue = nodeEnv[name];
  if (typeof viteValue === 'string') return viteValue;
  if (typeof nodeValue === 'string') return nodeValue;
  return undefined;
}

export function resolveOptnDexPluginConfig(
  baseConfig: OptnDexPluginConfig = OPTN_DEX_PLUGIN_CONFIG,
  useEnvOverrides = true
): OptnDexPluginConfig {
  if (!useEnvOverrides) return baseConfig;

  let bps = baseConfig.bps;
  const rawBps = env('VITE_OPTN_DEX_PLUGIN_BPS') || env('OPTN_DEX_PLUGIN_BPS');
  if (rawBps && /^\d+$/.test(rawBps.trim())) {
    const parsedBps = BigInt(rawBps.trim());
    bps =
      parsedBps <= MAX_OPTN_DEX_PLUGIN_BPS
        ? parsedBps
        : MAX_OPTN_DEX_PLUGIN_BPS;
  }

  let maxUsd = baseConfig.maxUsd;
  const rawMaxUsd =
    env('VITE_OPTN_DEX_PLUGIN_MAX_USD') || env('OPTN_DEX_PLUGIN_MAX_USD');
  if (rawMaxUsd) {
    const parsedMaxUsd = Number(rawMaxUsd.trim());
    if (Number.isFinite(parsedMaxUsd) && parsedMaxUsd >= 0) {
      maxUsd = parsedMaxUsd;
    }
  }

  let maxSatoshis = baseConfig.maxSatoshis;
  const rawMaxSats =
    env('VITE_OPTN_DEX_PLUGIN_MAX_SATS') || env('OPTN_DEX_PLUGIN_MAX_SATS');
  if (rawMaxSats && /^\d+$/.test(rawMaxSats.trim())) {
    maxSatoshis = BigInt(rawMaxSats.trim());
  }

  const recipients = baseConfig.recipients.map((recipient) => {
    const overrideAddress = recipient.envKey
      ? env(recipient.envKey) || env(recipient.envKey.replace(/^VITE_/, ''))
      : undefined;
    return overrideAddress
      ? { ...recipient, address: overrideAddress }
      : recipient;
  });

  return {
    bps,
    maxUsd,
    maxSatoshis,
    recipients,
  };
}

export function resolveActiveOptnDexRecipients(
  config: OptnDexPluginConfig = OPTN_DEX_PLUGIN_CONFIG,
  useEnvOverrides = true
): ActiveOptnDexRecipient[] {
  const resolved = resolveOptnDexPluginConfig(config, useEnvOverrides);
  const seenBytecodeHex = new Set<string>();
  const active: ActiveOptnDexRecipient[] = [];

  for (const recipient of resolved.recipients) {
    const trimmed = recipient.address.trim();
    if (!trimmed || trimmed === OPTN_DEX_PLUGIN_ADDRESS_PLACEHOLDER) {
      continue;
    }
    if (!trimmed.toLowerCase().startsWith('bitcoincash:')) {
      continue;
    }

    const decoded = cashAddressToLockingBytecode(trimmed);
    if (typeof decoded === 'string' || decoded.bytecode.length === 0) {
      continue;
    }

    const bytecodeHex = binToHex(decoded.bytecode);
    if (seenBytecodeHex.has(bytecodeHex)) {
      continue;
    }
    seenBytecodeHex.add(bytecodeHex);
    active.push({
      id: recipient.id,
      address: trimmed,
      lockingBytecode: decoded.bytecode,
    });
  }

  return active;
}

export function calculateOptnDexPluginTotalSatoshis(args: {
  netBchTradeSatoshis: bigint;
  bps: bigint;
  maxUsd: number;
  maxSatoshis: bigint;
  bchUsdPrice?: number | null;
}): bigint {
  const { netBchTradeSatoshis, bps, maxUsd, maxSatoshis, bchUsdPrice } = args;
  if (bps <= 0n || netBchTradeSatoshis <= 0n) return 0n;

  let total = (netBchTradeSatoshis * bps) / 10_000n;
  if (
    maxUsd > 0 &&
    typeof bchUsdPrice === 'number' &&
    Number.isFinite(bchUsdPrice) &&
    bchUsdPrice > 0
  ) {
    const usdCapNum = Math.round((maxUsd * 1e8) / bchUsdPrice);
    if (Number.isSafeInteger(usdCapNum) && usdCapNum > 0) {
      const usdCapSatoshis = BigInt(usdCapNum);
      if (total > usdCapSatoshis) {
        total = usdCapSatoshis;
      }
    }
  }

  if (maxSatoshis > 0n && total > maxSatoshis) {
    total = maxSatoshis;
  }

  if (total < BigInt(DUST)) return 0n;
  return total;
}

function deterministicRotationIndex(seed: string, count: number): number {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % count;
}

export function buildOptnDexPluginOutputs(args: {
  recipientAddress: string;
  netBchTradeSatoshis: bigint;
  bchUsdPrice?: number | null;
  rotationSeed?: string;
  config?: OptnDexPluginConfig;
  useEnvOverrides?: boolean;
}): OptnDexPluginOutput[] {
  if (!args.recipientAddress.trim().toLowerCase().startsWith('bitcoincash:')) {
    return [];
  }

  const useEnvOverrides = args.useEnvOverrides ?? args.config === undefined;
  const resolved = resolveOptnDexPluginConfig(
    args.config ?? OPTN_DEX_PLUGIN_CONFIG,
    useEnvOverrides
  );
  const active = resolveActiveOptnDexRecipients(resolved, false);
  if (active.length === 0) return [];

  const totalSatoshis = calculateOptnDexPluginTotalSatoshis({
    netBchTradeSatoshis: args.netBchTradeSatoshis,
    bps: resolved.bps,
    maxUsd: resolved.maxUsd,
    maxSatoshis: resolved.maxSatoshis,
    bchUsdPrice: args.bchUsdPrice,
  });
  const dust = BigInt(DUST);
  if (totalSatoshis < dust) return [];

  const count = BigInt(active.length);
  if (totalSatoshis >= count * dust) {
    const base = totalSatoshis / count;
    const remainder = totalSatoshis % count;
    return active.map((recipient, index) => ({
      ...recipient,
      valueSatoshis: base + (BigInt(index) < remainder ? 1n : 0n),
    }));
  }

  const selectedIndex = deterministicRotationIndex(
    args.rotationSeed ?? '',
    active.length
  );
  return [
    {
      ...active[selectedIndex],
      valueSatoshis: totalSatoshis,
    },
  ];
}
