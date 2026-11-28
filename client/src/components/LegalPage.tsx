import { ArrowLeft, Mail, ShieldCheck } from 'lucide-react';

export type LegalSlug = 'privacy' | 'terms' | 'about' | 'contact';

export function LegalPage({
  page,
  onBack,
}: {
  page: LegalSlug;
  onBack: () => void;
}) {
  return (
    <section className="section">
      <div className="container legal-container">
        <button type="button" className="back-button legal-back" onClick={onBack}>
          <ArrowLeft size={16} /> Back to all 30 PDF tools
        </button>

        {page === 'privacy' && (
          <article className="legal-card">
            <h1>Privacy Policy</h1>
            <p className="legal-updated">Effective Date: January 1, 2026</p>
            <p>
              At <strong>PDFly</strong>, document privacy is built into our architecture. We process
              documents solely to complete the PDF operation you request and never sell, read or
              claim ownership of your files.
            </p>
            <h2>1. Automatic File Deletion</h2>
            <p>
              Uploaded source files are deleted immediately once processing finishes. Generated
              output files are temporarily stored only so you can download them and are permanently
              purged automatically after our short retention window (typically 30–60 minutes).
            </p>
            <h2>2. Information We Collect</h2>
            <p>
              All 30 tools can be used without creating an account. To prevent abuse and enforce fair
              monthly quotas, we process anonymized IP hashes, basic HTTP request logs and optional
              account email addresses if you choose to register.
            </p>
            <h2>3. Cookies &amp; Google AdSense Advertising</h2>
            <p>
              We use local browser storage to remember your light/dark theme preference. To keep all
              30 PDF tools free for everyone, PDFly may display advertisements served by third-party
              vendors, including <strong>Google AdSense</strong>.
            </p>
            <p>
              Google and its partners use cookies (such as the DoubleClick/DART cookie) to serve ads
              based on your prior visits to this website or other websites on the internet. You may
              opt out of personalized advertising at any time by visiting{' '}
              <a href="https://www.google.com/settings/ads" target="_blank" rel="noreferrer">
                Google Ads Settings
              </a>{' '}
              or{' '}
              <a href="https://www.aboutads.info/choices/" target="_blank" rel="noreferrer">
                aboutads.info
              </a>
              .
            </p>
            <h2>4. Security</h2>
            <p>
              Connections are encrypted over HTTPS/TLS in production, file types are verified by
              magic bytes, and per-job download links are protected by cryptographic owner tokens.
            </p>
          </article>
        )}

        {page === 'terms' && (
          <article className="legal-card">
            <h1>Terms of Service</h1>
            <p className="legal-updated">Effective Date: January 1, 2026</p>
            <h2>1. Acceptance of Terms</h2>
            <p>
              By accessing and using PDFly, you agree to use our 30 online PDF utilities only for
              lawful documents that you have the right to view, edit, unlock or convert.
            </p>
            <h2>2. Intellectual Property &amp; Your Files</h2>
            <p>
              You retain 100% ownership and copyright over every document you upload or generate.
              PDFly adds zero promotional watermarks to your output documents.
            </p>
            <h2>3. Acceptable Use</h2>
            <p>
              You may not upload malware, attempt to bypass rate limits, or use Unlock/Redact tools
              for unauthorized access to third-party documents. Automated abuse may be rate-limited.
            </p>
            <h2>4. Disclaimer of Warranties</h2>
            <p>
              PDFly is provided &ldquo;as is&rdquo; without warranties of any kind. Always verify critical legal,
              financial or archival documents (including redacted or OCR-processed files) after
              downloading.
            </p>
          </article>
        )}

        {page === 'about' && (
          <article className="legal-card">
            <div className="legal-badge">
              <ShieldCheck size={16} /> Built for speed &amp; privacy
            </div>
            <h1>About PDFly</h1>
            <p>
              <strong>PDFly</strong> was created with a simple mission: give students, freelancers,
              small businesses and everyday users a complete, fast, watermark-free 30-tool PDF
              studio without aggressive paywalls or confusing software downloads.
            </p>
            <h2>What Makes PDFly Different</h2>
            <ul>
              <li><strong>True In-Place PDF Editor:</strong> Click directly on existing PDF text to edit words in place, Find &amp; Replace across pages, add clickable links, sign and annotate.</li>
              <li><strong>30 Complete PDF Utilities:</strong> From Target-KB Compression (100 KB / 200 KB for online portals) to Word, Excel, PowerPoint, OCR, Password Protection and Permanent Redaction.</li>
              <li><strong>Private by Design:</strong> Inputs are wiped right after processing, and outputs auto-expire cleanly.</li>
            </ul>
          </article>
        )}

        {page === 'contact' && (
          <article className="legal-card">
            <h1>Contact &amp; Support</h1>
            <p>
              Have feedback, a feature request, an advertising inquiry or need help with a PDF tool?
              We’d love to hear from you.
            </p>
            <div className="contact-box">
              <Mail size={20} />
              <div>
                <strong>Email Support &amp; Inquiries</strong>
                <p>Reach out anytime via our official GitHub issue tracker or support inbox: <a href="https://github.com/Lonewolf7779/PDFly/issues" target="_blank" rel="noreferrer">github.com/Lonewolf7779/PDFly</a></p>
              </div>
            </div>
          </article>
        )}
      </div>
    </section>
  );
}
