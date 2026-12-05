import { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  Check,
  CheckCircle2,
  Loader2,
  Lock,
  Search,
  ShieldCheck,
  Sparkles,
  Upload,
  WandSparkles,
  X,
  Zap,
} from 'lucide-react';
import { processFiles } from './api';
import { fetchCurrentUser, logout, type AuthUser } from './authApi';
import { AccountPanel } from './components/AccountPanel';
import { AdSlot } from './components/AdSlot';
import { CookieBanner, readCookieConsent, type ConsentChoice } from './components/CookieBanner';
import { Dropzone, FileList } from './components/Dropzone';
import { Footer } from './components/Footer';
import { Header } from './components/Header';
import { LegalPage, type LegalSlug } from './components/LegalPage';
import { PdfEditor } from './components/PdfEditor';
import { ResultPanel } from './components/ResultPanel';
import { ToolCard } from './components/ToolCard';
import { ToolOptions } from './components/ToolOptions';
import type { EditorTool } from './editorTypes';
import { getTool, getToolBySlug, TOOL_CATEGORIES, TOOLS } from './tools';
import type {
  JobStage,
  ProcessResult,
  ToolCategory,
  ToolId,
  ToolOptions as Options,
} from './types';

const STEPS = [
  { icon: Upload, title: 'Choose from 30 tools', text: 'Edit text in place, convert Word/Excel/PPT, OCR, protect or compress.' },
  { icon: WandSparkles, title: 'Customize & process', text: 'Set target KB, passwords, OCR language or layout options in one click.' },
  { icon: Zap, title: 'Download or chain', text: 'Grab your clean file watermark-free or send it straight into the next tool.' },
];

const LEGAL_SLUGS: LegalSlug[] = ['privacy', 'terms', 'about', 'contact'];

function resolveRouteFromLocation(): { tool: ToolId | null; legal: LegalSlug | null } {
  try {
    const pathname = window.location.pathname.replace(/^\/+|\/+$/g, '').toLowerCase();
    if ((LEGAL_SLUGS as string[]).includes(pathname)) {
      return { tool: null, legal: pathname as LegalSlug };
    }
    if (pathname) {
      const matched = getToolBySlug(pathname);
      if (matched && matched.id !== 'edit' && matched.id !== 'sign') {
        return { tool: matched.id, legal: null };
      }
    }
    const hashMatch = /^#tool=([a-z-]+)$/i.exec(window.location.hash);
    if (hashMatch) {
      const matched = getToolBySlug(hashMatch[1]);
      if (matched && matched.id !== 'edit' && matched.id !== 'sign') {
        return { tool: matched.id, legal: null };
      }
    }
  } catch {
    /* ignore */
  }
  return { tool: null, legal: null };
}

export default function App() {
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    try {
      return localStorage.getItem('pdfly-theme') === 'dark' ? 'dark' : 'light';
    } catch {
      return 'light';
    }
  });
  const [activeTool, setActiveTool] = useState<ToolId | null>(() => resolveRouteFromLocation().tool);
  const [legalPage, setLegalPage] = useState<LegalSlug | null>(() => resolveRouteFromLocation().legal);
  const [category, setCategory] = useState<ToolCategory>('all');
  const [query, setQuery] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [options, setOptions] = useState<Options>(() => {
    const initial = resolveRouteFromLocation().tool;
    return initial ? getTool(initial).defaults : {};
  });
  const [busy, setBusy] = useState(false);
  const [stage, setStage] = useState<JobStage>('uploading');
  const [error, setError] = useState('');
  const [result, setResult] = useState<ProcessResult | null>(null);
  const [editorSession, setEditorSession] = useState<{ file: File; mode: EditorTool } | null>(null);
  const [pendingEditorMode, setPendingEditorMode] = useState<EditorTool>('text');
  const [user, setUser] = useState<AuthUser | null>(null);
  const [showAccount, setShowAccount] = useState(false);
  const [adsenseId, setAdsenseId] = useState<string>(
    () => (import.meta.env.VITE_ADSENSE_CLIENT as string | undefined) ?? '',
  );
  const [cookieConsent, setCookieConsent] = useState<ConsentChoice>(() => readCookieConsent());

  const workspaceRef = useRef<HTMLElement>(null);
  const editorInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    void fetchCurrentUser().then(setUser);
    fetch('/api/config/public')
      .then((r) => (r.ok ? r.json() : null))
      .then((cfg: { adsensePublisherId?: string } | null) => {
        if (cfg?.adsensePublisherId) setAdsenseId(cfg.adsensePublisherId);
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    function onPopState() {
      const resolved = resolveRouteFromLocation();
      setLegalPage(resolved.legal);
      setActiveTool(resolved.tool);
      if (resolved.tool) {
        setOptions(getTool(resolved.tool).defaults);
        setFiles([]);
        setResult(null);
        setError('');
      }
    }
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  // Dynamic SEO Title, Meta Description & JSON-LD Schema for all 30 tool pages
  useEffect(() => {
    const current = activeTool ? getTool(activeTool) : null;
    const title = legalPage
      ? `${legalPage.charAt(0).toUpperCase() + legalPage.slice(1)} — PDFly`
      : current
        ? `${current.name} Online Free — No Watermark | PDFly`
        : 'PDFly — 30 Free Online PDF Tools: Edit, Compress, Merge, Word & OCR';

    const description = current
      ? `${current.name}: ${current.description} 100% free online tool with no watermarks or signup required.`
      : 'Free 30-tool online PDF studio. Click existing PDF text to edit in place, convert PDF to Word/Excel/PPT, compress under 200KB, OCR, protect and unlock PDFs.';

    document.title = title;
    const metaDesc = document.querySelector('meta[name="description"]');
    if (metaDesc) metaDesc.setAttribute('content', description);

    let ldScript = document.querySelector('script[data-pdfly-jsonld]');
    if (!ldScript) {
      ldScript = document.createElement('script');
      ldScript.setAttribute('type', 'application/ld+json');
      ldScript.setAttribute('data-pdfly-jsonld', 'true');
      document.head.appendChild(ldScript);
    }
    ldScript.textContent = JSON.stringify({
      '@context': 'https://schema.org',
      '@type': 'WebApplication',
      name: current ? `PDFly ${current.name}` : 'PDFly Online PDF Suite',
      applicationCategory: 'BusinessApplication',
      operatingSystem: 'Any',
      offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
      description,
    });
  }, [activeTool, legalPage]);

  async function handleSignOut() {
    await logout();
    setUser(null);
  }

  function toggleTheme() {
    setTheme((current) => {
      const next = current === 'light' ? 'dark' : 'light';
      document.documentElement.dataset.theme = next;
      try {
        localStorage.setItem('pdfly-theme', next);
      } catch {
        /* storage unavailable */
      }
      return next;
    });
  }

  function goHome() {
    setActiveTool(null);
    setLegalPage(null);
    try {
      window.history.pushState(null, '', '/');
    } catch {
      /* ignore */
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function openLegal(slug: LegalSlug) {
    setActiveTool(null);
    setLegalPage(slug);
    try {
      window.history.pushState(null, '', `/${slug}`);
    } catch {
      /* ignore */
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function selectTool(id: ToolId) {
    if (id === 'edit' || id === 'sign') {
      setPendingEditorMode(id === 'sign' ? 'sign' : 'text');
      editorInputRef.current?.click();
      return;
    }
    const def = getTool(id);
    setLegalPage(null);
    setActiveTool(id);
    setFiles([]);
    setOptions(def.defaults);
    setResult(null);
    setError('');
    try {
      window.history.pushState(null, '', `/${def.slug}`);
    } catch {
      /* ignore */
    }
    window.setTimeout(() => {
      workspaceRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 50);
  }

  function continueWithTool(nextId: ToolId, nextFile: File) {
    if (nextId === 'edit' || nextId === 'sign') {
      setEditorSession({ file: nextFile, mode: nextId === 'sign' ? 'sign' : 'text' });
      return;
    }
    const def = getTool(nextId);
    setLegalPage(null);
    setActiveTool(nextId);
    setFiles([nextFile]);
    setOptions(def.defaults);
    setResult(null);
    setError('');
    try {
      window.history.pushState(null, '', `/${def.slug}`);
    } catch {
      /* ignore */
    }
    window.setTimeout(() => {
      workspaceRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 40);
  }

  function reset() {
    setFiles([]);
    setResult(null);
    setError('');
    if (activeTool) setOptions(getTool(activeTool).defaults);
  }

  function changeOptions(patch: Options) {
    setOptions((current) => ({ ...current, ...patch }));
    setResult(null);
  }

  function moveFile(index: number, direction: -1 | 1) {
    setFiles((current) => {
      const next = [...current];
      const target = index + direction;
      if (target < 0 || target >= next.length) return current;
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
    setResult(null);
  }

  async function handleProcess() {
    if (!activeTool || files.length === 0) return;
    setBusy(true);
    setStage('uploading');
    setError('');
    setResult(null);
    try {
      setResult(await processFiles(getTool(activeTool), files, options, setStage));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Something went wrong. Please try again.');
    } finally {
      setBusy(false);
    }
  }

  const tool = activeTool ? getTool(activeTool) : null;
  const normalizedQuery = query.trim().toLowerCase();
  const visibleTools = TOOLS.filter((item) => {
    const matchesCategory = category === 'all' || item.category === category;
    if (!matchesCategory) return false;
    if (!normalizedQuery) return true;
    return (
      item.name.toLowerCase().includes(normalizedQuery) ||
      item.description.toLowerCase().includes(normalizedQuery) ||
      item.slug.toLowerCase().includes(normalizedQuery)
    );
  });

  return (
    <>
      <Header
        theme={theme}
        onToggleTheme={toggleTheme}
        onHome={goHome}
        accountLabel={user?.email}
        onAccountClick={() => setShowAccount(true)}
        onSignOut={() => void handleSignOut()}
      />

      <input
        ref={editorInputRef}
        type="file"
        accept=".pdf,application/pdf"
        hidden
        onChange={(event) => {
          const chosen = event.target.files?.[0];
          if (chosen) setEditorSession({ file: chosen, mode: pendingEditorMode });
          event.target.value = '';
        }}
      />
      {editorSession && (
        <PdfEditor
          file={editorSession.file}
          initialTool={editorSession.mode}
          onClose={() => setEditorSession(null)}
          onOpenRedactTool={() => {
            const currentFile = editorSession.file;
            setEditorSession(null);
            continueWithTool('redact-pdf', currentFile);
          }}
        />
      )}

      <main>
        {legalPage ? (
          <LegalPage page={legalPage} onBack={goHome} />
        ) : (
          <>
            {!tool && (
              <section className="hero">
                <div className="hero-grid" />
                <div className="container hero-inner">
                  <div className="hero-copywrap">
                    <span className="eyebrow">
                      <Sparkles size={14} /> All 30 Pro PDF Tools · 100% Free
                    </span>
                    <h1>
                      Every PDF tool,
                      <br />
                      <span>zero paywalls.</span>
                    </h1>
                    <p className="hero-copy">
                      Edit existing PDF text directly in place, convert Word, Excel &amp; PowerPoint,
                      run OCR, password-protect, redact and compress to exact KB — fast, private and
                      watermark-free.
                    </p>
                    <div className="hero-actions">
                      <button
                        type="button"
                        className="button button-primary"
                        onClick={() => selectTool('edit')}
                      >
                        Edit a PDF document
                      </button>
                      <a className="button button-ghost" href="#tools">
                        Browse all 30 tools
                      </a>
                    </div>
                    <div className="hero-trust">
                      <span><ShieldCheck size={16} /> Auto-deleted files</span>
                      <span><Lock size={16} /> No signup required</span>
                      <span><Check size={16} /> Zero watermarks</span>
                    </div>
                  </div>

                  <div className="hero-art">
                    <div className="art-orbit art-orbit-one" />
                    <div className="art-orbit art-orbit-two" />
                    <img
                      className="hero-mascot"
                      src="/hero-mascot.svg"
                      alt="Original anime-inspired PDFly mascot holding PDF documents"
                    />
                    <div className="art-badge art-badge-top">
                      <Sparkles size={15} /> Word · Excel · PPT · OCR
                    </div>
                    <div className="art-badge art-badge-bottom">
                      <ShieldCheck size={15} /> In-Place Text Editor
                    </div>
                  </div>
                </div>
              </section>
            )}

            {tool && (
              <section className="section workspace-top-section" id="workspace" ref={workspaceRef}>
                <div className="container">
                  <div className="workspace-card">
                    <div className="workspace-head">
                      <button type="button" className="back-button" onClick={goHome}>
                        <ArrowLeft size={16} /> All 30 tools
                      </button>
                      <div className={`workspace-icon accent-${tool.accent}`}>
                        <tool.icon size={24} strokeWidth={1.8} />
                      </div>
                      <h1>{tool.name}</h1>
                      <p>{tool.detail}</p>
                    </div>

                    <div className="workspace-body">
                      <div className="workspace-column">
                        <Dropzone
                          tool={tool}
                          files={files}
                          disabled={busy}
                          onFiles={(incoming) => {
                            setFiles(incoming);
                            setResult(null);
                            setError('');
                          }}
                        />
                        <FileList
                          files={files}
                          reorderable={tool.multiple}
                          onRemove={(index) => {
                            setFiles((current) => current.filter((_, i) => i !== index));
                            setResult(null);
                          }}
                          onMove={moveFile}
                        />
                      </div>
                      <div className="workspace-column">
                        <div className="privacy-promise-strip">
                          <ShieldCheck size={15} />
                          <span>
                            Inputs deleted immediately · Outputs auto-deleted in 60 min (or 1-click Delete Now)
                          </span>
                        </div>
                        <ToolOptions tool={tool.id} options={options} onChange={changeOptions} />
                        {error && (
                          <div className="alert alert-error" role="alert">
                            <AlertCircle size={18} /> <span>{error}</span>
                          </div>
                        )}
                        {busy && (
                          <div className="job-progress-card" role="status" aria-live="polite">
                            <div className="job-progress-head">
                              <Loader2 size={15} className="spin" />
                              <span>
                                {stage === 'uploading'
                                  ? '1/4 Uploading securely…'
                                  : stage === 'queued'
                                    ? '2/4 Queued in worker…'
                                    : stage === 'processing'
                                      ? '3/4 Processing document…'
                                      : '4/4 Preparing download…'}
                              </span>
                            </div>
                            <div className="job-progress-track">
                              <div
                                className="job-progress-fill"
                                style={{
                                  width:
                                    stage === 'uploading'
                                      ? '25%'
                                      : stage === 'queued'
                                        ? '50%'
                                        : stage === 'processing'
                                          ? '80%'
                                          : '96%',
                                }}
                              />
                            </div>
                          </div>
                        )}
                        <button
                          type="button"
                          className="button button-primary button-block"
                          disabled={busy || files.length === 0 || tool.id === 'pdf-to-pdfa'}
                          onClick={handleProcess}
                        >
                          {tool.id === 'pdf-to-pdfa' ? (
                            <>Temporarily unavailable (ISO validation gate)</>
                          ) : busy ? (
                            <>
                              <Loader2 size={18} className="spin" /> Processing…
                            </>
                          ) : (
                            <>
                              <WandSparkles size={18} /> {tool.name}
                            </>
                          )}
                        </button>
                        {result && (
                          <ResultPanel
                            result={result}
                            currentTool={tool.id}
                            onReset={reset}
                            onContinueWithTool={continueWithTool}
                          />
                        )}
                        <AdSlot
                          publisherId={adsenseId}
                          format="rectangle"
                          placement="Workspace Companion"
                          nonPersonalized={cookieConsent !== 'accepted'}
                        />
                      </div>
                    </div>
                  </div>

                  {/* Rich SEO Landing Content per Tool (Critical for Google Search & AdSense Approval) */}
                  <article className="tool-seo-guide">
                    <h2>How to use {tool.name} online for free</h2>
                    <ol className="seo-steps-list">
                      <li>
                        <strong>Select your file:</strong> Drag and drop your document into the{' '}
                        {tool.name} box above or click to browse from your device.
                      </li>
                      <li>
                        <strong>Configure options:</strong> {tool.detail}
                      </li>
                      <li>
                        <strong>Download watermark-free:</strong> Click <em>{tool.name}</em> and grab
                        your finished file in seconds — or chain it straight into another PDFly tool.
                      </li>
                    </ol>
                    <div className="seo-highlights">
                      <span><CheckCircle2 size={15} /> Works on Windows, Mac, Android &amp; iOS</span>
                      <span><CheckCircle2 size={15} /> Automatic file deletion for privacy</span>
                      <span><CheckCircle2 size={15} /> No watermarks or account required</span>
                    </div>
                  </article>
                </div>
              </section>
            )}

            <section className="section" id="tools">
              <div className="container">
                <div className="section-heading">
                  <span className="section-kicker">Complete 30-Tool Suite</span>
                  <h2>Every PDF tool in one place.</h2>
                  <p>Click any tool below to open its dedicated workspace.</p>
                </div>

                <div className="tool-filter-bar">
                  <div className="category-tabs" role="tablist" aria-label="PDF tool categories">
                    {TOOL_CATEGORIES.map((tab) => (
                      <button
                        key={tab.id}
                        type="button"
                        role="tab"
                        aria-selected={category === tab.id}
                        className={`category-tab${category === tab.id ? ' is-active' : ''}`}
                        onClick={() => setCategory(tab.id)}
                      >
                        {tab.label}
                      </button>
                    ))}
                  </div>

                  <div className="tool-search">
                    <Search size={16} />
                    <input
                      type="search"
                      value={query}
                      placeholder="Search 30 tools (word, ocr, unlock, 200kb)…"
                      onChange={(event) => setQuery(event.target.value)}
                      aria-label="Search PDF tools"
                    />
                    {query && (
                      <button
                        type="button"
                        className="tool-search-clear"
                        onClick={() => setQuery('')}
                        aria-label="Clear search"
                      >
                        <X size={14} />
                      </button>
                    )}
                  </div>
                </div>

                {visibleTools.length > 0 ? (
                  <div className="tool-grid">
                    {visibleTools.map((item) => (
                      <ToolCard key={item.id} tool={item} onClick={() => selectTool(item.id)} />
                    ))}
                  </div>
                ) : (
                  <div className="empty-tools">
                    <p>No tools match &ldquo;{query}&rdquo;.</p>
                    <button
                      type="button"
                      className="button button-secondary button-small"
                      onClick={() => {
                        setCategory('all');
                        setQuery('');
                      }}
                    >
                      Show all 30 tools
                    </button>
                  </div>
                )}

                <div className="midpage-ad-wrap">
                  <AdSlot
                    publisherId={adsenseId}
                    format="horizontal"
                    placement="Homepage Leaderboard"
                    nonPersonalized={cookieConsent !== 'accepted'}
                  />
                </div>
              </div>
            </section>

            <section className="section section-soft" id="how-it-works">
              <div className="container">
                <div className="section-heading">
                  <span className="section-kicker">How it works</span>
                  <h2>Three steps, zero friction.</h2>
                </div>
                <div className="steps-grid">
                  {STEPS.map((step, index) => (
                    <div className="step-card" key={step.title}>
                      <span className="step-icon"><step.icon size={22} /></span>
                      <span className="step-number">0{index + 1}</span>
                      <h3>{step.title}</h3>
                      <p>{step.text}</p>
                    </div>
                  ))}
                </div>
              </div>
            </section>

            <section className="section" id="faq">
              <div className="container faq-grid">
                <div className="section-heading section-heading-left">
                  <span className="section-kicker">FAQ</span>
                  <h2>Good questions.</h2>
                  <p>Everything you might want to know before working with a document.</p>
                </div>
                <div className="faq-list">
                  <details open>
                    <summary>Are all 30 PDF tools really free?</summary>
                    <p>Yes — including In-Place PDF Text Editing, PDF to Word/Excel/PowerPoint, OCR, Password Protection and Target-KB Compression, with zero watermarks.</p>
                  </details>
                  <details>
                    <summary>How do I edit existing text inside a PDF?</summary>
                    <p>Open <strong>Edit PDF</strong>, keep the <strong>Text</strong> tool selected, and hover over any line in your PDF. Click the blue-highlighted line to replace or delete the original text directly in place.</p>
                  </details>
                  <details>
                    <summary>Are my uploaded files private?</summary>
                    <p>Yes. Input uploads are automatically deleted right after processing finishes, and generated downloads expire automatically after a short retention window.</p>
                  </details>
                  <details>
                    <summary>Can I compress a PDF below 100 KB or 200 KB for government/exam portals?</summary>
                    <p>Yes! Open <strong>Compress PDF</strong> and click the <strong>100 KB</strong> or <strong>200 KB</strong> target pill (or enter any custom KB size).</p>
                  </details>
                </div>
              </div>
            </section>
          </>
        )}
      </main>

      <Footer onSelectTool={selectTool} onSelectLegal={openLegal} />

      <CookieBanner
        onOpenPrivacy={() => openLegal('privacy')}
        onConsentChange={(choice) => setCookieConsent(choice)}
      />

      {showAccount ? (
        <AccountPanel
          onClose={() => setShowAccount(false)}
          onAuthenticated={(authenticated) => setUser(authenticated)}
        />
      ) : null}
    </>
  );
}
