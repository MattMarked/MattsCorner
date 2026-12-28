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

export default function InstagramMarquee({ count = 20 }: InstagramMarqueeProps) {
  const [items, setItems] = useState<MarqueeItem[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [viewportWidth, setViewportWidth] = useState(0);

  useEffect(() => {
    const updateViewportWidth = () => setViewportWidth(window.innerWidth);
    updateViewportWidth();
    window.addEventListener('resize', updateViewportWidth);
    return () => window.removeEventListener('resize', updateViewportWidth);
  }, []);

  useEffect(() => {
    let cancelled = false;
    let controller: AbortController | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;

    const load = async () => {
      controller = new AbortController();
      const seed = generateSeed();

      try {
        const response = await fetch(
          `/api/instagram-marquee?seed=${encodeURIComponent(seed)}&count=${count}`,
          { signal: controller.signal, cache: 'no-store' }
        );
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }

        const data = await response.json();
        if (cancelled) return;

        if (data?.success && Array.isArray(data.data) && data.data.length > 0) {
          setItems(data.data);
          setLoaded(true);
          return;
        }

        // The endpoint responded but no profile could be resolved right now.
        // Keep the footer visible and retry with a gentle backoff.
        setLoaded(true);
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') return;
        if (cancelled) return;
        console.warn('Failed to load Instagram marquee:', error);
        // Another profile may succeed on a later attempt; never hide the footer.
        setLoaded(true);
      }

      if (!cancelled) {
        attempt += 1;
        const delay = Math.min(30000, 4000 * attempt);
        retryTimer = setTimeout(load, delay);
      }
    };

    load();

    return () => {
      cancelled = true;
      controller?.abort();
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [count]);

  // Keep images nearly adjacent (image width + small gap) and repeat the
  // selected profiles enough times to cover the whole viewport. The duration
  // scales with track length so the scroll speed stays consistent on any screen.
  const GAP = 8;
  const width = viewportWidth || 1440;
  const imageSize = Math.min(112, Math.max(72, width * 0.075));
  const step = imageSize + GAP;
  const copies =
    items.length > 0
      ? Math.max(
          1,
          Math.ceil((width + step) / (items.length * step))
        )
      : 1;
  const trackItems = Array.from({ length: copies }, () => items).flat();
  const fallbackItems = [...trackItems, ...trackItems];
  const trackLength = trackItems.length * step;
  const durationSeconds = Math.max(20, trackLength / 60);

  return (
    <section
      className="marquee-shell"
      aria-label="Latest Instagram posts from Dublin food spots"
      aria-busy={!loaded}
      style={{ '--d': `${durationSeconds.toFixed(1)}s` } as CSSProperties}
    >
      {items.length === 0 ? (
        <div className="marquee-loading">
          {loaded
            ? 'Latest Instagram posts unavailable — retrying…'
            : 'Loading latest Instagram posts…'}
        </div>
      ) : (
        <>
          <div className="marquee-container marquee-modern">
            {trackItems.map((item, i) => (
              <MarqueeLink
                key={`modern-${item.handle}-${i}`}
                item={item}
                index={i + 1}
                total={trackItems.length}
              />
            ))}
          </div>
          <div className="marquee-container marquee-fallback" aria-hidden="true">
            {fallbackItems.map((item, index) => (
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
