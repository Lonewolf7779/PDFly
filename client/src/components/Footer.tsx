import type { ToolId } from '../types';
import type { LegalSlug } from './LegalPage';

type Props = {
  onSelectTool: (id: ToolId) => void;
  onSelectLegal: (page: LegalSlug) => void;
};

export function Footer({ onSelectTool, onSelectLegal }: Props) {
  return (
    <footer className="site-footer">
      <div className="container footer-columns">
        <div className="footer-brand-col">
          <strong>PDFly</strong>
          <p>
            Free 30-tool online PDF studio — edit existing PDF text in place, convert Word/Excel/PPT,
            compress to exact KB, OCR, sign and protect documents with zero watermarks.
          </p>
        </div>

        <div className="footer-col">
          <h4>Popular Tools</h4>
          <a href="/edit-pdf" onClick={(e) => { e.preventDefault(); onSelectTool('edit'); }}>Edit PDF</a>
          <a href="/compress-pdf" onClick={(e) => { e.preventDefault(); onSelectTool('compress'); }}>Compress PDF</a>
          <a href="/merge-pdf" onClick={(e) => { e.preventDefault(); onSelectTool('merge'); }}>Merge PDF</a>
          <a href="/pdf-to-word" onClick={(e) => { e.preventDefault(); onSelectTool('pdf-to-word'); }}>PDF to Word</a>
          <a href="/word-to-pdf" onClick={(e) => { e.preventDefault(); onSelectTool('office-to-pdf'); }}>Word to PDF</a>
        </div>

        <div className="footer-col">
          <h4>Convert &amp; Security</h4>
          <a href="/pdf-to-excel" onClick={(e) => { e.preventDefault(); onSelectTool('pdf-to-excel'); }}>PDF to Excel</a>
          <a href="/pdf-to-jpg" onClick={(e) => { e.preventDefault(); onSelectTool('pdf-to-images'); }}>PDF to JPG</a>
          <a href="/ocr-pdf" onClick={(e) => { e.preventDefault(); onSelectTool('ocr-pdf'); }}>OCR PDF</a>
          <a href="/protect-pdf" onClick={(e) => { e.preventDefault(); onSelectTool('protect-pdf'); }}>Protect PDF</a>
          <a href="/unlock-pdf" onClick={(e) => { e.preventDefault(); onSelectTool('unlock-pdf'); }}>Unlock PDF</a>
        </div>

        <div className="footer-col">
          <h4>Company &amp; Legal</h4>
          <a href="/about" onClick={(e) => { e.preventDefault(); onSelectLegal('about'); }}>About PDFly</a>
          <a href="/privacy" onClick={(e) => { e.preventDefault(); onSelectLegal('privacy'); }}>Privacy Policy</a>
          <a href="/terms" onClick={(e) => { e.preventDefault(); onSelectLegal('terms'); }}>Terms of Service</a>
          <a href="/contact" onClick={(e) => { e.preventDefault(); onSelectLegal('contact'); }}>Contact</a>
          <a href="/sitemap.xml" target="_blank" rel="noreferrer">XML Sitemap</a>
        </div>
      </div>

      <div className="container footer-note">
        © {new Date().getFullYear()} PDFly. Uploaded inputs are deleted immediately after processing; outputs expire automatically.
      </div>
    </footer>
  );
}
