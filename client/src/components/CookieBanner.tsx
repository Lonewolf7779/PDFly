import { useState } from 'react';
import { Cookie } from 'lucide-react';

export type ConsentChoice = 'accepted' | 'essential' | null;

const CONSENT_KEY = 'pdfly-cookie-consent';

export function readCookieConsent(): ConsentChoice {
  try {
    const val = localStorage.getItem(CONSENT_KEY);
    if (val === 'accepted' || val === 'essential') return val;
    return null;
  } catch {
    return null;
  }
}

export function CookieBanner({
  onOpenPrivacy,
  onConsentChange,
}: {
  onOpenPrivacy: () => void;
  onConsentChange: (choice: Exclude<ConsentChoice, null>) => void;
}) {
  const [choice, setChoice] = useState<ConsentChoice>(() => readCookieConsent());

  if (choice !== null) return null;

  function choose(next: Exclude<ConsentChoice, null>) {
    try {
      localStorage.setItem(CONSENT_KEY, next);
    } catch {
      /* ignore */
    }
    setChoice(next);
    onConsentChange(next);
  }

  return (
    <div className="cookie-banner" role="region" aria-label="Cookie and privacy consent">
      <div className="cookie-banner-copy">
        <Cookie size={18} />
        <p>
          We process files privately with automatic deletion and use cookies to keep all 30 PDF
          tools free via relevant ads. Read our{' '}
          <button type="button" className="cookie-link" onClick={onOpenPrivacy}>
            Privacy &amp; Retention Policy
          </button>
          .
        </p>
      </div>
      <div className="cookie-banner-actions">
        <button
          type="button"
          className="button button-ghost button-small"
          onClick={() => choose('essential')}
        >
          Essential only
        </button>
        <button
          type="button"
          className="button button-primary button-small"
          onClick={() => choose('accepted')}
        >
          Accept all
        </button>
      </div>
    </div>
  );
}
