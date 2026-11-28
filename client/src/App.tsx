import { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  Check,
  Loader2,
  Lock,
  ShieldCheck,
  Sparkles,
  Upload,
  WandSparkles,
  Zap,
} from 'lucide-react';
import { processFiles } from './api';
import { fetchCurrentUser, logout, type AuthUser } from './authApi';
import { AccountPanel } from './components/AccountPanel';
import { Dropzone, FileList } from './components/Dropzone';
import { Footer } from './components/Footer';
import { PdfEditor } from './components/PdfEditor';
import { Header } from './components/Header';
import { ResultPanel } from './components/ResultPanel';
import { ToolCard } from './components/ToolCard';
import { ToolOptions } from './components/ToolOptions';
import { getTool, TOOLS } from './tools';
import type { ProcessResult, ToolId, ToolOptions as Options } from './types';

const STEPS = [
  { icon: Upload, title: 'Pick a tool', text: 'Choose what you want to do with your PDF.' },
  { icon: WandSparkles, title: 'Add your files', text: 'Drag them in, adjust the options and process.' },
  { icon: Zap, title: 'Download', text: 'Grab your finished file instantly, watermark free.' },
];

export default function App() {
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    try {
      return localStorage.getItem('pdfly-theme') === 'dark' ? 'dark' : 'light';
    } catch {
      return 'light';
    }
  });
  const [activeTool, setActiveTool] = useState<ToolId | null>(null);
  const [files, setFiles] = useState<File[]>([]);
  const [options, setOptions] = useState<Options>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<ProcessResult | null>(null);
  const [editorFile, setEditorFile] = useState<File | null>(null);
  const [user, setUser] = useState<AuthUser | null>(null);
  const [showAccount, setShowAccount] = useState(false);
  const workspaceRef = useRef<HTMLElement>(null);
  const editorInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    void fetchCurrentUser().then(setUser);
  }, []);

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

  function selectTool(id: ToolId) {
    if (id === 'edit') {
      editorInputRef.current?.click();
      return;
    }
    setActiveTool(id);
    setFiles([]);
    setOptions(getTool(id).defaults);
    setResult(null);
    setError('');
    window.setTimeout(() => {
      workspaceRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 60);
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
    setError('');
    setResult(null);
    try {
      setResult(await processFiles(getTool(activeTool), files, options));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Something went wrong. Please try again.');
    } finally {
      setBusy(false);
    }
  }

  const tool = activeTool ? getTool(activeTool) : null;

  return (
    <>
      <Header
        theme={theme}
        onToggleTheme={toggleTheme}
        onHome={() => window.scrollTo({ top: 0, behavior: 'smooth' })}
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
          if (chosen) setEditorFile(chosen);
          event.target.value = '';
        }}
      />
      {editorFile && <PdfEditor file={editorFile} onClose={() => setEditorFile(null)} />}

      <main>
        <section className="hero">
          <div className="hero-grid" />
          <div className="container hero-inner">
            <div className="hero-copywrap">
              <span className="eyebrow">
                <Sparkles size={14} /> Beautiful PDF tools, instantly
              </span>
              <h1>
                PDFs, handled
                <br />
                <span>beautifully.</span>
              </h1>
              <p className="hero-copy">
                Merge, split, compress, rotate and convert in seconds. Thoughtful design, private by
                default, and never a watermark in sight.
              </p>
              <div className="hero-actions">
                <a className="button button-primary" href="#tools">
                  Explore the tools
                </a>
                <a className="button button-ghost" href="#how-it-works">
                  See how it works
                </a>
              </div>
              <div className="hero-trust">
                <span><ShieldCheck size={16} /> Private files</span>
                <span><Lock size={16} /> No signup needed</span>
                <span><Check size={16} /> No watermarks</span>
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
                <Sparkles size={15} /> Fast by design
              </div>
              <div className="art-badge art-badge-bottom">
                <ShieldCheck size={15} /> Clean output
              </div>
            </div>
          </div>
        </section>

        <section className="section" id="tools">
          <div className="container">
            <div className="section-heading">
              <span className="section-kicker">The toolkit</span>
              <h2>Six tools. All essentials.</h2>
              <p>Choose a tool below and it opens right here on the page.</p>
            </div>
            <div className="tool-grid">
              {TOOLS.map((item) => (
                <ToolCard key={item.id} tool={item} onClick={() => selectTool(item.id)} />
              ))}
            </div>
          </div>
        </section>

        {tool && (
          <section className="section workspace-section" id="workspace" ref={workspaceRef}>
            <div className="container">
              <div className="workspace-card">
                <div className="workspace-head">
                  <button type="button" className="back-button" onClick={() => setActiveTool(null)}>
                    <ArrowLeft size={16} /> All tools
                  </button>
                  <div className={`workspace-icon accent-${tool.accent}`}>
                    <tool.icon size={24} strokeWidth={1.8} />
                  </div>
                  <h2>{tool.name}</h2>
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
                    <ToolOptions tool={tool.id} options={options} onChange={changeOptions} />
                    {error && (
                      <div className="alert alert-error" role="alert">
                        <AlertCircle size={18} /> <span>{error}</span>
                      </div>
                    )}
                    <button
                      type="button"
                      className="button button-primary button-block"
                      disabled={busy || files.length === 0}
                      onClick={handleProcess}
                    >
                      {busy ? (
                        <>
                          <Loader2 size={18} className="spin" /> Processing…
                        </>
                      ) : (
                        <>
                          <WandSparkles size={18} /> {tool.name}
                        </>
                      )}
                    </button>
                    {result && <ResultPanel result={result} onReset={reset} />}
                  </div>
                </div>
              </div>
            </div>
          </section>
        )}

        <section className="section section-soft" id="how-it-works">
          <div className="container">
            <div className="section-heading">
              <span className="section-kicker">How it works</span>
              <h2>Three steps, about ten seconds.</h2>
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
              <p>Everything you might want to know before converting a file.</p>
            </div>
            <div className="faq-list">
              <details open>
                <summary>Do I need an account?</summary>
                <p>No. All six tools work without signing up. Just add a file and start.</p>
              </details>
              <details>
                <summary>Are my files stored anywhere?</summary>
                <p>Files are processed in private workers and deleted automatically after a short retention window. Inputs are removed as soon as processing finishes.</p>
              </details>
              <details>
                <summary>Is there a file size limit?</summary>
                <p>Yes, 30 MB per file, up to 20 files and 200 MB total per job on the default deployment.</p>
              </details>
              <details>
                <summary>Will my PDF have a watermark?</summary>
                <p>Never. Every output file is clean and ready to use.</p>
              </details>
            </div>
          </div>
        </section>
      </main>

      <Footer />

      {showAccount ? (
        <AccountPanel
          onClose={() => setShowAccount(false)}
          onAuthenticated={(authenticated) => setUser(authenticated)}
        />
      ) : null}
    </>
  );
}
