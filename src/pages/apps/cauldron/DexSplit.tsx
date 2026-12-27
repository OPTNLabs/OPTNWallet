import type { CauldronPoolTrade } from '../../../services/cauldron/types';
import { protocolCharge } from '../../../services/cauldron/guanaco';

export function DexSplit({ trades }: { trades: CauldronPoolTrade[] }) {
  let guanaco = 0n;
  let total = 0n;
  let charge = 0n;
  for (const trade of trades) {
    const bch = trade.supplyTokenId === 'bch' ? trade.supply : trade.demand;
    total += bch;
    if (trade.pool.parameters.feeLevel !== undefined) {
      guanaco += bch;
      charge += protocolCharge(bch, trade.pool.parameters.feeLevel);
    }
  }
  if (!total) return null;
  const share = Number((guanaco * 10000n + total / 2n) / total);
  return (
    <div className="my-2 text-xs">
      <div
        className="h-2 overflow-hidden rounded-full bg-[#8873ff]"
        aria-hidden="true"
      >
        <div
          className="h-full bg-[#ff2bbd]"
          style={{ width: share / 100 + '%' }}
        />
      </div>
      <div className="mt-1 flex flex-wrap justify-between gap-x-2">
        <span>
          Guanaco <strong>{share / 100}%</strong>
        </span>
        <span>
          Cauldron <strong>{(10000 - share) / 100}%</strong>
        </span>
      </div>
      {charge > 0n && (
        <div className="mt-1 wallet-muted">
          Guanaco protocol fee · {charge.toString()} sats
        </div>
      )}
    </div>
  );
}
