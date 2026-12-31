import { renderToStaticMarkup } from 'react-dom/server';
import { FaBitcoin } from 'react-icons/fa';
import { describe, expect, it, vi } from 'vitest';
import PriceFeed from '../../PriceFeed';
import BitcoinCashLogo from '../BitcoinCashLogo';
import TokenAvatar from '../TokenAvatar';

vi.mock('react-redux', () => ({
  useSelector: (selector: (state: unknown) => unknown) =>
    selector({ priceFeed: {} }),
}));

vi.mock('react-multi-carousel', () => ({
  default: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('../../../i18n/useI18n', () => ({
  useI18n: () => ({ locale: 'en', t: (key: string) => key }),
}));

const drawing = (markup: string) => markup.match(/<svg.*?<\/svg>/g) ?? [];
const shapes = (markup: string) => markup.match(/ d="[^"]+"/g) ?? [];

describe('BitcoinCashLogo', () => {
  it('is the green circle with the white symbol', () => {
    const markup = renderToStaticMarkup(<BitcoinCashLogo className="x" />);
    expect(markup).toContain('class="x"');
    expect(markup.match(/fill="[^"]+"/g)).toEqual([
      'fill="#0AC18E"',
      'fill="#FFFFFF"',
    ]);
  });

  it('takes the text color as one shape among other icons', () => {
    const [circle, symbol] = shapes(
      renderToStaticMarkup(<BitcoinCashLogo />)
    ).map((shape) => shape.slice(4, -1));
    const markup = renderToStaticMarkup(<BitcoinCashLogo mono />);
    expect(shapes(markup)).toEqual([` d="${circle}${symbol}"`]);
    expect(markup).toContain('fill="currentColor"');
    expect(markup).toContain('fill-rule="evenodd"');
  });

  it('stands for BCH in the price feed, and the Bitcoin logo for BTC', () => {
    const [btc, bch] = drawing(renderToStaticMarkup(<PriceFeed />));
    expect(shapes(btc)).toEqual(shapes(renderToStaticMarkup(<FaBitcoin />)));
    expect(shapes(bch)).toEqual(
      shapes(renderToStaticMarkup(<BitcoinCashLogo />))
    );
  });

  it('stands in for a token without an icon', () => {
    expect(shapes(renderToStaticMarkup(<TokenAvatar name="Token" />))).toEqual(
      shapes(renderToStaticMarkup(<BitcoinCashLogo mono />))
    );
  });
});
