import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import CauldronSwapApp from '../CauldronSwapApp';
import type { AddonSDK } from '../../../../services/AddonsSDK';
import type {
  AddonAppDefinition,
  AddonManifest,
} from '../../../../types/addons';

const context = vi.hoisted(() => ({ network: 'mainnet' }));
vi.mock('react-redux', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-redux')>()),
  useSelector: () => context.network,
}));
vi.mock('../../../../i18n/useI18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));
vi.mock('../../../../i18n/useAddonI18n', () => ({
  useAddonI18n: () => ({ t: (_key: string, fallback: string) => fallback }),
}));
vi.mock('../../../../hooks/useSharedTokenMetadata', () => ({
  default: () => ({}),
}));

it.each(['mainnet', 'chipnet'])(
  'renders the DEX swap screen on %s before a pool is selected',
  (network) => {
    context.network = network;
    const sdk = {
      wallet: { getContext: () => ({ walletId: 1 }) },
    } as unknown as AddonSDK;
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <CauldronSwapApp
          sdk={sdk}
          app={{ name: 'DEX' } as AddonAppDefinition}
          manifest={{} as AddonManifest}
        />
      </MemoryRouter>
    );
    expect(html).toContain('>Swap</button>');
    expect(html).toContain('>Pool</button>');
    expect(html).toContain('/assets/images/cauldron.png');
    expect(html.includes('/assets/images/guanaco.png')).toBe(
      network === 'mainnet'
    );
  }
);
