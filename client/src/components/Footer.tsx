export function Footer() {
  return (
    <footer className="site-footer">
      <div className="container footer-inner">
        <div>
          <strong>PDFly</strong>
          <p>Five useful PDF tools. No signup, no watermarks, no fuss.</p>
        </div>
        <div className="footer-links">
          <a href="#tools">Tools</a>
          <a href="#how-it-works">How it works</a>
          <a href="#faq">FAQ</a>
        </div>
      </div>
      <div className="container footer-note">
        © {new Date().getFullYear()} PDFly. Files are processed temporarily and never stored.
      </div>
    </footer>
  );
}
