import { Moon, Sun } from 'lucide-react';

type Props = {
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  onHome: () => void;
  accountLabel?: string;
  onAccountClick: () => void;
  onSignOut: () => void;
};

export function Header({
  theme,
  onToggleTheme,
  onHome,
  accountLabel,
  onAccountClick,
  onSignOut,
}: Props) {
  return (
    <header className="site-header">
      <div className="container header-inner">
        <button className="brand" type="button" onClick={onHome} aria-label="PDFly home">
          <span className="brand-mark" aria-hidden="true">
            <svg viewBox="0 0 64 64" role="img">
              <path d="M18 10h19l13 13v31H18z" fill="currentColor" opacity="0.18" />
              <path d="M18 10h19l13 13v31H18z" fill="none" stroke="currentColor" strokeWidth="4" strokeLinejoin="round" />
              <path d="M37 10v13h13M26 35h16M26 43h11" fill="none" stroke="currentColor" strokeWidth="4" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </span>
          <span className="brand-name">PDFly</span>
        </button>

        <nav className="header-nav" aria-label="Main navigation">
          <a href="#tools">Tools</a>
          <a href="#how-it-works">How it works</a>
          <a href="#faq">FAQ</a>
        </nav>

        {accountLabel ? (
          <div className="account-actions">
            <span className="account-chip">{accountLabel}</span>
            <button className="button button-ghost button-small" type="button" onClick={onSignOut}>
              Sign out
            </button>
          </div>
        ) : (
          <button className="button button-secondary button-small" type="button" onClick={onAccountClick}>
            Sign in
          </button>
        )}

        <button
          className="icon-button"
          type="button"
          onClick={onToggleTheme}
          aria-label={theme === 'light' ? 'Switch to dark mode' : 'Switch to light mode'}
          title={theme === 'light' ? 'Dark mode' : 'Light mode'}
        >
          {theme === 'light' ? <Moon size={18} /> : <Sun size={18} />}
        </button>
      </div>
    </header>
  );
}
