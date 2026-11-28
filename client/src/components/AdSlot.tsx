import { useEffect, useRef } from 'react';

declare global {
  interface Window {
    adsbygoogle?: unknown[];
  }
}

let scriptInjected = false;

export function ensureAdsenseScript(publisherId: string): void {
  if (!publisherId || scriptInjected || typeof document === 'undefined') return;
  scriptInjected = true;
  const client = publisherId.startsWith('ca-') ? publisherId : `ca-${publisherId}`;
  const existing = document.querySelector('script[data-pdfly-adsense]');
  if (existing) return;

  const script = document.createElement('script');
  script.async = true;
  script.crossOrigin = 'anonymous';
  script.src = `https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=${encodeURIComponent(client)}`;
  script.dataset.pdflyAdsense = 'true';
  document.head.appendChild(script);
}

type Props = {
  publisherId: string;
  slot?: string;
  format?: 'auto' | 'horizontal' | 'rectangle';
  placement: string;
  nonPersonalized?: boolean;
};

export function AdSlot({
  publisherId,
  slot = 'auto',
  format = 'auto',
  placement,
  nonPersonalized = false,
}: Props) {
  const pushed = useRef(false);
  const previewMode =
    typeof window !== 'undefined' && window.location.search.includes('adpreview=1');

  useEffect(() => {
    if (!publisherId) return;
    ensureAdsenseScript(publisherId);
    if (pushed.current) return;
    pushed.current = true;
    try {
      (window.adsbygoogle = window.adsbygoogle || []).push({});
    } catch {
      /* AdSense script still loading or blocked by browser extension */
    }
  }, [publisherId]);

  if (!publisherId && !previewMode) return null;

  const client = publisherId.startsWith('ca-') ? publisherId : `ca-${publisherId}`;

  return (
    <aside className="ad-slot-card" aria-label="Sponsored advertisement">
      <span className="ad-slot-label">Sponsored</span>
      {publisherId ? (
        <ins
          className="adsbygoogle"
          style={{ display: 'block', minHeight: format === 'rectangle' ? '120px' : '90px' }}
          data-ad-client={client}
          data-ad-slot={slot}
          data-ad-format={format}
          data-npa={nonPersonalized ? '1' : undefined}
          data-full-width-responsive="true"
        />
      ) : (
        <div className="ad-slot-preview">
          AdSense Slot ({placement}) — Set <code>ADSENSE_PUBLISHER_ID</code> in env to go live
        </div>
      )}
    </aside>
  );
}
