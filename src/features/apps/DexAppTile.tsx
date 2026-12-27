import { MdChevronRight } from 'react-icons/md';

export function DexAppTile({
  title,
  description,
  combined,
  onClick,
}: {
  title: string;
  description: string;
  combined: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="wallet-card flex min-h-28 w-full items-center justify-between gap-3 p-4 text-start hover:brightness-[0.98]"
    >
      <span className="grid min-w-0 gap-1.5">
        <span className="text-lg font-semibold wallet-text-strong">
          {title}
        </span>
        <span
          className="flex flex-wrap items-center gap-2 text-sm font-medium wallet-text-strong"
          dir="ltr"
        >
          {combined && (
            <>
              <span className="inline-flex items-center gap-1">
                <img
                  src="/assets/images/guanaco.png"
                  alt=""
                  className="h-6 w-6 object-contain"
                />
                Guanaco
              </span>
              <span className="wallet-muted">+</span>
            </>
          )}
          <span className="inline-flex items-center gap-1">
            <img
              src="/assets/images/cauldron.png"
              alt=""
              className="h-6 w-6 object-contain"
            />
            Cauldron
          </span>
        </span>
        {combined && (
          <span className="text-xs wallet-muted">{description}</span>
        )}
      </span>
      <MdChevronRight
        aria-hidden="true"
        className="shrink-0 text-xl wallet-muted rtl:rotate-180"
      />
    </button>
  );
}
