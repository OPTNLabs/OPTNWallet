import React, { useState } from 'react';
import { resolveIpfsGatewayUrls } from '../../utils/ipfs';
import { FaBitcoin } from 'react-icons/fa';
import RemoteImg from '../RemoteImg';

type TokenAvatarProps = {
  iconUri?: string | null;
  name: string;
  fallbackClassName?: string;
  sizeClassName?: string;
};

const TokenAvatar: React.FC<TokenAvatarProps> = ({
  iconUri,
  name,
  fallbackClassName = 'text-[var(--wallet-accent-strong)]',
  sizeClassName = 'h-10 w-10',
}) => {
  const fallback = (
    <FaBitcoin className={`${fallbackClassName} text-[1.35rem]`} />
  );
  const [failure, setFailure] = useState({ uri: '', index: 0 });
  const sources = iconUri
    ? [
        ...new Set([
          ...(iconUri.startsWith('ipfs://') ? [] : [iconUri]),
          ...resolveIpfsGatewayUrls(iconUri),
        ]),
      ]
    : [];
  const index = failure.uri === iconUri ? failure.index : 0;
  const src = sources[index];
  return (
    <div
      className={`${sizeClassName} shrink-0 overflow-hidden rounded-2xl border border-[var(--wallet-border)] bg-[color-mix(in_oklab,var(--wallet-surface-strong)_72%,transparent)] flex items-center justify-center`}
    >
      {src ? (
        <RemoteImg
          key={src}
          src={src}
          onError={() => setFailure({ uri: iconUri!, index: index + 1 })}
          alt={name}
          className="h-full w-full object-cover"
          fallback={fallback}
        />
      ) : (
        fallback
      )}
    </div>
  );
};

export default TokenAvatar;
