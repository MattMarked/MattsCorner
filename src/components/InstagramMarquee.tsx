'use client';

import { useEffect, useState, type CSSProperties } from 'react';

interface MarqueeItem {
  handle: string;
  username: string;
  imageUrl: string;
  postUrl: string;
  caption?: string;
}

interface InstagramMarqueeProps {
  count?: number;
}

function generateSeed(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const values = new Uint32Array(2);
    crypto.getRandomValues(values);
    return `${values[0].toString(36)}${values[1].toString(36)}`;
  }
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
}

function MarqueeLink({
  item,
  index,
  total,
  duplicate = false,
}: {
  item: MarqueeItem;
  index?: number;
  total?: number;
  duplicate?: boolean;
}) {
  const style =
    index !== undefined && total !== undefined
      ? ({ '--index': index, '--total': total } as CSSProperties)
      : undefined;

  return (
    <a
      href={item.postUrl}
      target="_blank"
      rel="noopener noreferrer"
      className="marquee-item"
      style={style}
      title={`${item.handle} on Instagram`}
      tabIndex={duplicate ? -1 : undefined}
      aria-hidden={duplicate || undefined}
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={item.imageUrl}
        alt={`Latest Instagram post from @${item.handle}`}
        draggable={false}
        loading="eager"
        decoding="async"
      />
      <span className="marquee-item-handle">@{item.handle}</span>
    </a>
  );
}

export default function InstagramMarquee({ count = 10 }: InstagramMarqueeProps) {
  const [items, setItems] = useState<MarqueeItem[]>([]);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const seed = generateSeed();

    fetch(
      `/api/instagram-marquee?seed=${encodeURIComponent(seed)}&count=${count}`,
      { signal: controller.signal, cache: 'no-store' }
    )
      .then((res) => res.json())
      .then((data) => {
        if (data?.success && Array.isArray(data.data)) {
          setItems(data.data);
        }
      })
      .catch((error) => {
        if (error?.name !== 'AbortError') {
          console.warn('Failed to load Instagram marquee:', error);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoaded(true);
      });

    return () => controller.abort();
  }, [count]);

  if (loaded && items.length === 0) {
    return null;
  }

  return (
    <section
      className="marquee-shell"
      aria-label="Latest Instagram posts from Dublin food spots"
      aria-busy={!loaded}
    >
      {!loaded ? (
        <div className="marquee-loading">Loading latest Instagram posts…</div>
      ) : (
        <>
          <div className="marquee-container marquee-modern">
            {items.map((item, i) => (
              <MarqueeLink
                key={`${item.handle}-${item.postUrl}-${i}`}
                item={item}
                index={i + 1}
                total={items.length}
              />
            ))}
          </div>
          <div className="marquee-container marquee-fallback" aria-hidden="true">
            {[...items, ...items].map((item, index) => (
              <MarqueeLink
                key={`fallback-${item.handle}-${index}`}
                item={item}
                duplicate
              />
            ))}
          </div>
        </>
      )}
    </section>
  );
}
