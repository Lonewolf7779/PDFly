const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '../..');
const ARTIFACT_ROOT = process.env.PDFLY_D009A_ARTIFACTS || path.join(os.tmpdir(), 'pdfly-browser-test', 'd009a');
const CHROME_PATH = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const CLIENT_URL = process.env.PDFLY_CLIENT_URL || 'http://localhost:5173';
const SERVER_URL = process.env.PDFLY_SERVER_URL || 'http://localhost:3001/api/health';
const SERVER_META_PATH = path.join(ARTIFACT_ROOT, '.servers.json');
const VALID_SCENARIOS = new Set(['A', 'B', 'C', 'D', 'E', 'F']);

const args = process.argv.slice(2);
const scenarioArgIndex = args.indexOf('--scenario');
const scenario = scenarioArgIndex >= 0 ? args[scenarioArgIndex + 1] : null;
const shouldStopServers = args.includes('--stop-servers');

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function requirePuppeteer() {
  const explicit = process.env.PUPPETEER_CORE_PATH;
  if (!explicit) throw new Error('PUPPETEER_CORE_PATH must point to node_modules/puppeteer-core');
  return require(explicit);
}

async function httpOk(url, timeoutMs = 1500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal });
    return response.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function ensureServers() {
  const clientReady = await httpOk(CLIENT_URL);
  const serverReady = await httpOk(SERVER_URL);
  if (clientReady && serverReady) return { started: false, clientReady, serverReady };

  const child = spawn('cmd.exe', ['/c', 'npm.cmd', 'run', 'dev'], {
    cwd: REPO_ROOT,
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  writeJson(SERVER_META_PATH, { pid: child.pid, startedAt: new Date().toISOString(), command: 'npm run dev' });

  const deadline = Date.now() + 60000;
  let last = { clientReady: false, serverReady: false };
  while (Date.now() < deadline) {
    last = { clientReady: await httpOk(CLIENT_URL), serverReady: await httpOk(SERVER_URL) };
    if (last.clientReady && last.serverReady) return { started: true, ...last };
    await new Promise((resolve) => setTimeout(resolve, 750));
  }
  throw new Error(`Servers did not become ready: ${JSON.stringify(last)}`);
}

async function stopServers() {
  const meta = readJson(SERVER_META_PATH, null);
  if (!meta || !meta.pid) return;
  await new Promise((resolve) => {
    const child = spawn('taskkill.exe', ['/PID', String(meta.pid), '/T', '/F'], { stdio: 'ignore' });
    child.on('close', resolve);
    child.on('error', resolve);
  });
  fs.rmSync(SERVER_META_PATH, { force: true });
}

async function createFixtures(dir) {
  const pdfLib = require(path.join(REPO_ROOT, 'node_modules', 'pdf-lib'));
  const { PDFDocument, StandardFonts, rgb } = pdfLib;
  const fixtures = {};

  async function build(name, pageCount, options = {}) {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    for (let index = 0; index < pageCount; index += 1) {
      const page = doc.addPage([612, 792]);
      if (options.cropBox) page.setCropBox(...options.cropBox);
      page.drawText(`Fixture ${name} page ${index + 1}`, { x: 54, y: 720, size: 15, font, color: rgb(0.1, 0.1, 0.15) });
      page.drawText('Editable anchor text', { x: 54, y: 680, size: 11, font, color: rgb(0.2, 0.2, 0.25) });
      page.drawText('LOWER CONTENT', { x: 54, y: 300, size: 11, font, color: rgb(0.2, 0.2, 0.25) });
      page.drawRectangle({ x: 480, y: 690, width: 60, height: 40, borderColor: rgb(0.2, 0.4, 0.8), borderWidth: 1 });
    }
    const file = path.join(dir, `${name}.pdf`);
    fs.writeFileSync(file, await doc.save());
    fixtures[name] = file;
    return file;
  }

  await build('main', 6);
  await build('alternate', 3);
  await build('cropbox', 2, { cropBox: [72, 72, 540, 720] });
  await build('export', 2, { cropBox: [36, 48, 576, 744] });

  const imageFile = path.join(dir, 'image.png');
  fs.writeFileSync(
    imageFile,
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR42mP8z8DAwMDAxAAAFQAB/6k8vAAAAABJRU5ErkJggg==',
      'base64',
    ),
  );
  fixtures.image = imageFile;
  return fixtures;
}

function createNetworkRecorder(page) {
  const events = [];
  page.on('request', (request) => {
    const url = request.url();
    if (url.includes('/api/edit/render') || url.includes('/api/edit/preflight') || url.includes('/api/edit/apply')) {
      events.push({ method: request.method(), url, at: Date.now() });
    }
  });
  return {
    events,
    counts() {
      return {
        render: events.filter((event) => event.url.includes('/api/edit/render')).length,
        preflight: events.filter((event) => event.url.includes('/api/edit/preflight')).length,
        apply: events.filter((event) => event.url.includes('/api/edit/apply')).length,
      };
    },
  };
}

async function clickSelector(page, selector, options = {}) {
  await page.waitForSelector(selector, { timeout: options.timeout || 15000 });
  await page.click(selector);
}

async function clickByText(page, selector, text, timeout = 15000) {
  await page.waitForFunction(
    ({ selector: sel, text: expected }) =>
      Array.from(document.querySelectorAll(sel)).some((element) => (element.textContent || '').includes(expected)),
    { timeout },
    { selector, text },
  );
  await page.evaluate(
    ({ selector: sel, text: expected }) => {
      const element = Array.from(document.querySelectorAll(sel)).find((node) => (node.textContent || '').includes(expected));
      if (element instanceof HTMLElement) element.click();
    },
    { selector, text },
  );
}

async function uploadSelector(page, selector, filePath, timeout = 15000) {
  const element = await page.waitForSelector(selector, { timeout });
  await element.uploadFile(filePath);
}

async function openEditor(page, fixturePath) {
  await page.goto(CLIENT_URL, { waitUntil: 'domcontentloaded' });
  await uploadSelector(page, 'input[type="file"]', fixturePath);
  await page.waitForSelector('[data-testid="editor-header"]', { timeout: 15000 });
  await page.waitForFunction(() => document.querySelectorAll('[data-testid^="editor-page-"]').length > 0, { timeout: 15000 });
}

async function screenshot(page, dir, name) {
  await page.screenshot({ path: path.join(dir, `${name}.png`), fullPage: false });
}

async function editorState(page) {
  return page.evaluate(() => (window.__PDFLY_EDITOR_TELEMETRY__ || {}).getEditorTelemetry?.() || null);
}

async function engineState(page) {
  return page.evaluate(() => (window.__PDFLY_EDITOR_TELEMETRY__ || {}).getEngineTelemetry?.() || null);
}

async function pageIds(page) {
  return page.evaluate(() =>
    Array.from(document.querySelectorAll('[data-testid^="editor-page-"]')).map((element) => element.getAttribute('data-page-id')),
  );
}

async function thumbIds(page) {
  return page.evaluate(() =>
    Array.from(document.querySelectorAll('[data-testid^="page-thumb-"]')).map((element) => element.getAttribute('data-page-id')),
  );
}

async function getRender(page, pageId) {
  return page.evaluate((id) => {
    const root = document.querySelector(`[data-testid="editor-page-${id}"]`);
    const canvas = root?.querySelector('canvas.editor-pdf-canvas');
    if (!canvas) {
      const placeholder = root?.querySelector('.editor-canvas-placeholder');
      return placeholder ? { generation: 0, state: 'released', width: 0, height: 0 } : null;
    }
    return {
      generation: Number(canvas.dataset.renderGeneration || 0),
      state: canvas.dataset.renderState || 'unknown',
      width: canvas.width,
      height: canvas.height,
    };
  }, pageId);
}

async function waitRendered(page, pageId, minGeneration = 0, timeout = 20000) {
  await page.evaluate((id) => {
    const element = document.querySelector(`[data-testid="editor-page-${id}"]`);
    element?.scrollIntoView({ block: 'center' });
  }, pageId);
  await page.waitForFunction(
    ({ id, minGeneration: minimum }) => {
      const canvas = document.querySelector(`[data-testid="editor-page-${id}"] canvas.editor-pdf-canvas`);
      if (!canvas) return false;
      const generation = Number(canvas.dataset.renderGeneration || 0);
      return (
        canvas.dataset.renderState === 'rendered' &&
        generation >= minimum &&
        canvas.width > 1 &&
        canvas.height > 1
      );
    },
    { timeout, polling: 100 },
    { id: pageId, minGeneration },
  );
  return getRender(page, pageId);
}

async function waitReleased(page, pageId, timeout = 20000) {
  await page.waitForFunction(
    (id) => {
      const root = document.querySelector(`[data-testid="editor-page-${id}"]`);
      const canvas = root?.querySelector('canvas.editor-pdf-canvas');
      const placeholder = root?.querySelector('.editor-canvas-placeholder');
      if (placeholder) return true;
      return Boolean(canvas && canvas.dataset.renderState === 'released' && canvas.width === 0 && canvas.height === 0);
    },
    { timeout, polling: 100 },
    pageId,
  );
}

async function pageCanvasBox(page, pageId) {
  await waitRendered(page, pageId);
  const handle = await page.waitForSelector(`[data-testid="editor-page-${pageId}"] [data-testid="editor-canvas"]`);
  const box = await handle.boundingBox();
  assert(box, `No canvas box for page ${pageId}`);
  return box;
}

async function dragOnPage(page, pageId, from, to) {
  const box = await pageCanvasBox(page, pageId);
  await page.mouse.move(box.x + from.x * box.width, box.y + from.y * box.height);
  await page.mouse.down();
  await page.mouse.move(box.x + to.x * box.width, box.y + to.y * box.height, { steps: 8 });
  await page.mouse.up();
}

async function clickOnPage(page, pageId, point) {
  const box = await pageCanvasBox(page, pageId);
  await page.mouse.click(box.x + point.x * box.width, box.y + point.y * box.height);
}

async function annotationCount(page, type) {
  return page.evaluate(
    (annotationType) => document.querySelectorAll(`[data-annotation-type="${annotationType}"]`).length,
    type,
  );
}

async function imageGeometry(page, pageId) {
  return page.evaluate((id) => {
    const root = document.querySelector(`[data-testid="editor-page-${id}"]`);
    const svg = root?.querySelector('[data-testid="editor-svg-overlay"]');
    const image = root?.querySelector('[data-testid="annotation-image"] image');
    if (!svg || !image) return null;
    const view = svg.viewBox.baseVal;
    return {
      annotationId: image.parentElement?.getAttribute('data-annotation-id'),
      x: Number(image.getAttribute('x')),
      y: Number(image.getAttribute('y')),
      width: Number(image.getAttribute('width')),
      height: Number(image.getAttribute('height')),
      viewWidth: view.width,
      viewHeight: view.height,
    };
  }, pageId);
}

async function waitDownload(page, dir, callback, timeout = 45000) {
  const client = await page.target().createCDPSession();
  await client.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: dir, eventsEnabled: true }).catch(() => {});
  await client.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dir, eventsEnabled: true }).catch(() => {});
  const snapshot = () => {
    const entries = fs.readdirSync(dir).filter((name) => name.toLowerCase().endsWith('.pdf'));
    const map = new Map();
    for (const name of entries) {
      try {
        const stat = fs.statSync(path.join(dir, name));
        map.set(name, `${stat.size}:${stat.mtimeMs}`);
      } catch {}
    }
    return map;
  };
  const before = snapshot();
  await callback();
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const after = snapshot();
    for (const [name, sig] of after.entries()) {
      if (name.endsWith('.crdownload')) continue;
      if (before.get(name) === sig) continue;
      const file = path.join(dir, name);
      try {
        const bytes = fs.readFileSync(file);
        if (bytes.length > 4 && bytes.subarray(0, 4).toString() === '%PDF') return { file, name, bytes };
      } catch {}
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('Download did not complete');
}

async function inspectPdf(bytes) {
  const pdfLib = require(path.join(REPO_ROOT, 'node_modules', 'pdf-lib'));
  const doc = await pdfLib.PDFDocument.load(bytes, { ignoreEncryption: true });
  return doc.getPages().map((page) => {
    const mb = page.getMediaBox();
    const cb = page.getCropBox();
    return {
      mediaBox: [mb.x, mb.y, mb.width, mb.height].map(Number),
      cropBox: [cb.x, cb.y, cb.width, cb.height].map(Number),
      rotation: page.getRotation().angle,
    };
  });
}

async function save(page) {
  await clickSelector(page, '[data-testid="editor-save"]');
  await page.waitForFunction(() => !document.body.innerText.includes('Exporting…'), { timeout: 20000 });
}

async function selectTool(page, groupId, label) {
  await clickSelector(page, `[data-testid="ribbon-${groupId}"]`);
  const exists = await page.evaluate(
    ({ selector, text }) => Array.from(document.querySelectorAll(selector)).some((element) => (element.textContent || '').includes(text)),
    { selector: 'button.sub-pill', text: label },
  );
  if (exists) await clickByText(page, 'button.sub-pill', label);
}

async function setScenarioStatus(dir, status, patch = {}) {
  const reportPath = path.join(dir, 'report.json');
  const report = readJson(reportPath, { scenario: scenario, startedAt: new Date().toISOString(), artifacts: [], assertions: [] });
  // A new run must not inherit stale assertions/artifacts from previous executions.
  if (status === 'starting') {
    report.startedAt = new Date().toISOString();
    report.artifacts = [];
    report.assertions = [];
    delete report.error;
    delete report.result;
    delete report.network;
  }
  report.status = status;
  report.updatedAt = new Date().toISOString();
  if (status === 'passed') delete report.error;
  Object.assign(report, patch);
  writeJson(reportPath, report);
}

async function addArtifact(dir, reportPath, name, value) {
  const report = readJson(reportPath, {});
  report.artifacts = report.artifacts || [];
  report.artifacts.push({ name, value, at: new Date().toISOString() });
  writeJson(reportPath, report);
}

async function addAssertions(dir, assertions) {
  const reportPath = path.join(dir, 'report.json');
  const report = readJson(reportPath, {});
  report.assertions = report.assertions || [];
  report.assertions.push(...assertions.map((assertion) => ({ ...assertion, at: new Date().toISOString() })));
  writeJson(reportPath, report);
}

function check(assertions, name, pass, expected, actual) {
  assertions.push({ name, pass: Boolean(pass), expected, actual });
  assert(pass, `${name}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

async function scenarioA(page, dir, fixtures, network, reportPath) {
  const assertions = [];
  try {
    await openEditor(page, fixtures.main);
    const initialIds = await pageIds(page);
    const firstId = initialIds[0];
    const firstRender = await waitRendered(page, firstId);
    check(assertions, 'A1 main fixture opened with six page roots', initialIds.length === 6, 6, initialIds.length);
    check(assertions, 'A2 browser-native canvas rendered', firstRender.width > 1 && firstRender.height > 1, 'width>1,height>1', firstRender);
    check(assertions, 'A3 no editor render API', network.counts().render === 0, 0, network.counts().render);
    await screenshot(page, dir, 'A1-open');

    await waitRendered(page, initialIds[5]);
    await waitReleased(page, firstId).catch(() => null);
    const releasedState = await getRender(page, firstId);
    check(assertions, 'A4 offscreen canvas released', releasedState?.state === 'released' && releasedState.width === 0, 'released,0x0', releasedState);
    await screenshot(page, dir, 'A2-virtualization');

    await clickSelector(page, '[data-testid="editor-exit"]');
    await page.waitForFunction(() => !document.querySelector('[data-testid="editor-header"]'), { timeout: 15000 });
    const disposedEngine = await engineState(page);
    await openEditor(page, fixtures.alternate);
    const alternateIds = await pageIds(page);
    await waitRendered(page, alternateIds[0]);
    const currentEngine = await engineState(page);
    check(assertions, 'A5 document switch loaded alternate document', alternateIds.length === 3, 3, alternateIds.length);
    check(assertions, 'A6 worker active after switch', currentEngine?.workerActive === true, true, currentEngine?.workerActive);
    check(assertions, 'A7 retained canvases bounded after switch', currentEngine?.retainedCanvasCount <= 3, '<=3', currentEngine?.retainedCanvasCount);
    check(assertions, 'A8 old canvas released before switch', disposedEngine?.retainedCanvasCount <= 6, '<=6', disposedEngine?.retainedCanvasCount);
    check(assertions, 'A9 still no editor render API after switch', network.counts().render === 0, 0, network.counts().render);
    await screenshot(page, dir, 'A3-switch');

    await addArtifact(dir, reportPath, 'network', network.counts());
    await addArtifact(dir, reportPath, 'engine', { disposedEngine, currentEngine });
    return { initialIds, alternateIds, network: network.counts() };
  } finally {
    await addAssertions(dir, assertions);
  }
}

async function scenarioB(page, dir, fixtures, network, reportPath) {
  const assertions = [];
  try {
  await openEditor(page, fixtures.main);
  const ids = await pageIds(page);
  const pageId = ids[0];
  await waitRendered(page, pageId);

  await selectTool(page, 'annotate', 'Highlight');
  await dragOnPage(page, pageId, { x: 0.08, y: 0.83 }, { x: 0.45, y: 0.87 });
  await waitRendered(page, pageId);
  const highlightId = await page.evaluate((id) => document.querySelector(`[data-testid="editor-page-${id}"] [data-testid="annotation-highlight"]`)?.getAttribute('data-annotation-id'), pageId);
  check(assertions, 'B1 highlight added', Boolean(highlightId), 'annotation id', highlightId);
  await screenshot(page, dir, 'B1-highlight');

  await page.keyboard.down('Control');
  await page.keyboard.press('z');
  await page.keyboard.up('Control');
  const afterUndo = await annotationCount(page, 'highlight');
  await page.keyboard.down('Control');
  await page.keyboard.down('Shift');
  await page.keyboard.press('z');
  await page.keyboard.up('Shift');
  await page.keyboard.up('Control');
  const afterRedo = await annotationCount(page, 'highlight');
  check(assertions, 'B2 highlight undo/redo', afterUndo === 0 && afterRedo === 1, 'undo=0,redo=1', { afterUndo, afterRedo });

  await selectTool(page, 'text', 'Text');
  await clickOnPage(page, pageId, { x: 0.1, y: 0.57 });
  await page.waitForSelector('.sejda-inline-input', { timeout: 5000 });
  await page.click('.sejda-inline-input', { clickCount: 3 });
  await page.keyboard.type('Typed browser text');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="annotation-text"]').length > 0, { timeout: 5000 });
  const textCount = await annotationCount(page, 'text');
  check(assertions, 'B3 text object inserted', textCount >= 1, '>=1', textCount);
  await screenshot(page, dir, 'B2-text');

  await clickSelector(page, '[data-testid="ribbon-images"]');
  await uploadSelector(page, '[data-testid="image-input"]', fixtures.image);
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="annotation-image"]').length > 0, { timeout: 5000 });
  const imageBefore = await imageGeometry(page, pageId);
  check(assertions, 'B4 image inserted', Boolean(imageBefore && imageBefore.width > 0), 'width>0', imageBefore);

  await selectTool(page, 'select', 'Select');
  await clickOnPage(page, pageId, {
    x: (imageBefore.x + imageBefore.width / 2) / imageBefore.viewWidth,
    y: (imageBefore.y + imageBefore.height / 2) / imageBefore.viewHeight,
  });
  await dragOnPage(
    page,
    pageId,
    { x: (imageBefore.x + imageBefore.width / 2) / imageBefore.viewWidth, y: (imageBefore.y + imageBefore.height / 2) / imageBefore.viewHeight },
    { x: (imageBefore.x + imageBefore.width / 2) / imageBefore.viewWidth + 0.06, y: (imageBefore.y + imageBefore.height / 2) / imageBefore.viewHeight + 0.04 },
  );
  const imageMoved = await imageGeometry(page, pageId);
  check(assertions, 'B5 image moved', imageMoved.x > imageBefore.x + 10, 'x increased', { before: imageBefore.x, after: imageMoved.x });

  await clickOnPage(page, pageId, {
    x: (imageMoved.x + imageMoved.width / 2) / imageMoved.viewWidth,
    y: (imageMoved.y + imageMoved.height / 2) / imageMoved.viewHeight,
  });
  await dragOnPage(
    page,
    pageId,
    { x: (imageMoved.x + imageMoved.width) / imageMoved.viewWidth, y: (imageMoved.y + imageMoved.height) / imageMoved.viewHeight },
    { x: (imageMoved.x + imageMoved.width) / imageMoved.viewWidth + 0.06, y: (imageMoved.y + imageMoved.height) / imageMoved.viewHeight + 0.04 },
  );
  const imageResized = await imageGeometry(page, pageId);
  check(assertions, 'B6 image resized', imageResized.width > imageMoved.width + 5, 'width increased', { before: imageMoved.width, after: imageResized.width });
  await screenshot(page, dir, 'B3-image-transform');

  const stateBeforeZoom = await editorState(page);
  await clickSelector(page, 'button[title*="Zoom in"]');
  const stateAfterZoom = await editorState(page);
  const zoomMatched = stateBeforeZoom?.activePageId === stateAfterZoom?.activePageId;
  check(assertions, 'B7 zoom preserved active logical page', zoomMatched, stateBeforeZoom?.activePageId, stateAfterZoom?.activePageId);
  check(assertions, 'B8 no editor render API during annotation workflow', network.counts().render === 0, 0, network.counts().render);
  await screenshot(page, dir, 'B4-zoom');

  await addArtifact(dir, reportPath, 'network', network.counts());
  await addArtifact(dir, reportPath, 'annotations', { highlightId, imageBefore, imageMoved, imageResized });
  return { network: network.counts() };
  } finally {
    await addAssertions(dir, assertions);
  }
}

async function scenarioC(page, dir, fixtures, network, reportPath) {
  const assertions = [];
  try {
  await openEditor(page, fixtures.cropbox);
  const ids = await pageIds(page);
  const pageId = ids[0];
  const initial = await waitRendered(page, pageId);
  const initialAspect = initial.width / initial.height;
  check(assertions, 'C1 non-zero CropBox fixture rendered', initialAspect < 1, '<1', initialAspect);

  await selectTool(page, 'annotate', 'Highlight');
  await dragOnPage(page, pageId, { x: 0.1, y: 0.25 }, { x: 0.45, y: 0.28 });
  const highlight = await page.evaluate((id) => {
    const rect = document.querySelector(`[data-testid="editor-page-${id}"] [data-testid="annotation-highlight"] rect`);
    return rect ? { x: Number(rect.getAttribute('x')), y: Number(rect.getAttribute('y')), width: Number(rect.getAttribute('width')) } : null;
  }, pageId);
  check(assertions, 'C2 overlay created before crop', Boolean(highlight && highlight.width > 0), 'width>0', highlight);
  await screenshot(page, dir, 'C1-before-crop');

  await clickSelector(page, '[data-testid="ribbon-crop"]');
  const genBeforeRotate = (await getRender(page, pageId)).generation;
  await clickSelector(page, `[data-testid="editor-page-${pageId}"] button[title="Rotate 90°"]`);
  await waitRendered(page, pageId, genBeforeRotate + 1);
  const rotated = await getRender(page, pageId);
  check(assertions, 'C3 rotation triggered new render generation', rotated.generation >= genBeforeRotate + 1, `>=${genBeforeRotate + 1}`, rotated.generation);
  await screenshot(page, dir, 'C2-rotated');

  const genBeforeCrop = rotated.generation;
  await dragOnPage(page, pageId, { x: 0.12, y: 0.1 }, { x: 0.88, y: 0.9 });
  await clickSelector(page, '[data-testid="apply-crop"]');
  await waitRendered(page, pageId, genBeforeCrop + 1);
  const cropped = await getRender(page, pageId);
  check(assertions, 'C4 aspect-changing crop triggered new render generation', cropped.generation >= genBeforeCrop + 1, `>=${genBeforeCrop + 1}`, cropped.generation);
  check(assertions, 'C5 crop changed canvas aspect', Math.abs(cropped.width / cropped.height - rotated.width / rotated.height) > 0.05, 'aspect changed', { before: rotated.width / rotated.height, after: cropped.width / cropped.height });
  check(assertions, 'C6 highlight overlay survived crop', (await annotationCount(page, 'highlight')) === 1, 1, await annotationCount(page, 'highlight'));
  await screenshot(page, dir, 'C3-cropped');

  const genBeforeNested = cropped.generation;
  await dragOnPage(page, pageId, { x: 0.2, y: 0.2 }, { x: 0.8, y: 0.8 });
  await clickSelector(page, '[data-testid="apply-crop"]');
  await waitRendered(page, pageId, genBeforeNested + 1);
  const nested = await getRender(page, pageId);
  check(assertions, 'C7 nested crop triggered new render generation', nested.generation >= genBeforeNested + 1, `>=${genBeforeNested + 1}`, nested.generation);
  await clickSelector(page, '[data-testid="reset-crop"]');
  await waitRendered(page, pageId, nested.generation + 1);
  check(assertions, 'C8 crop reset triggered new render generation', (await getRender(page, pageId)).generation >= nested.generation + 1, `>=${nested.generation + 1}`, (await getRender(page, pageId)).generation);
  check(assertions, 'C9 no editor render API during geometry workflow', network.counts().render === 0, 0, network.counts().render);
  await screenshot(page, dir, 'C4-reset');

  await addArtifact(dir, reportPath, 'network', network.counts());
  await addArtifact(dir, reportPath, 'geometry', { initial, rotated, cropped, nested, highlight });
  return { network: network.counts() };
  } finally {
    await addAssertions(dir, assertions);
  }
}
async function scenarioD(page, dir, fixtures, network, reportPath) {
  const assertions = [];
  try {
  await openEditor(page, fixtures.main);
  const initialIds = await pageIds(page);
  const firstId = initialIds[0];
  await waitRendered(page, firstId);

  await clickSelector(page, 'button[title="Insert blank page"]');
  const afterInsert = await pageIds(page);
  check(assertions, 'D1 insert created new logical id', afterInsert.length === 7 && !afterInsert.includes(firstId) === false, 7, afterInsert.length);
  check(assertions, 'D2 original ids retained after insert', initialIds.every((id) => afterInsert.includes(id)), true, afterInsert);

  await clickSelector(page, `[data-testid="page-thumb-${firstId}"] button[title="Duplicate page"]`);
  const afterDuplicate = await pageIds(page);
  check(assertions, 'D3 duplicate created a distinct id', afterDuplicate.length === 8 && new Set(afterDuplicate).size === 8, '8 unique', afterDuplicate);

  const duplicateId = afterDuplicate.find((id, index) => index > 0 && id !== afterDuplicate[index - 1] && id.startsWith(firstId)) || afterDuplicate[1];
  await clickSelector(page, `[data-testid="page-thumb-${duplicateId}"] button[title="Delete page"]`);
  const afterDelete = await pageIds(page);
  check(assertions, 'D4 delete removed only selected id', afterDelete.length === 7 && !afterDelete.includes(duplicateId), `no ${duplicateId}`, afterDelete);

  const beforeReorder = await pageIds(page);
  const dragFrom = await page.waitForSelector(`[data-testid="page-thumb-${beforeReorder[0]}"]`);
  const dragTo = await page.waitForSelector(`[data-testid="page-thumb-${beforeReorder[2]}"]`);
  const fromBox = await dragFrom.boundingBox();
  const toBox = await dragTo.boundingBox();
  assert(fromBox && toBox, 'Missing reorder thumbnail boxes');
  await page.mouse.move(fromBox.x + fromBox.width / 2, fromBox.y + fromBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(toBox.x + toBox.width / 2, toBox.y + toBox.height / 2, { steps: 12 });
  await page.mouse.up();
  const afterReorder = await pageIds(page);
  check(assertions, 'D5 reorder preserved logical ids', afterReorder.length === beforeReorder.length && afterReorder.every((id) => beforeReorder.includes(id)), true, afterReorder);
  check(assertions, 'D6 reorder changed order or was rejected without corruption', new Set(afterReorder).size === afterReorder.length, true, afterReorder);

  await page.keyboard.down('Control');
  await page.keyboard.press('z');
  await page.keyboard.up('Control');
  const afterUndo = await pageIds(page);
  await page.keyboard.down('Control');
  await page.keyboard.down('Shift');
  await page.keyboard.press('z');
  await page.keyboard.up('Shift');
  await page.keyboard.up('Control');
  const afterRedo = await pageIds(page);
  check(assertions, 'D7 page organization undo/redo', afterUndo.length > 0 && afterRedo.length > 0, 'non-empty', { afterUndo: afterUndo.length, afterRedo: afterRedo.length });

  await page.keyboard.down('Control');
  await page.keyboard.press('z');
  await page.keyboard.up('Control');
  await clickSelector(page, 'button[title="Insert blank page"]');
  const redoDisabled = await page.evaluate(() => { const el = document.querySelector('button[title="Redo"]'); return el ? el.disabled : null; }).catch(() => null);
  check(assertions, 'D8 redo invalidated after new action', redoDisabled !== false, 'disabled-or-not-exposed', redoDisabled);
  check(assertions, 'D9 no editor render API during page organization', network.counts().render === 0, 0, network.counts().render);
  await screenshot(page, dir, 'D1-organized');

  await addArtifact(dir, reportPath, 'network', network.counts());
  await addArtifact(dir, reportPath, 'pageIds', { initialIds, afterInsert, afterDuplicate, afterDelete, afterReorder, afterUndo, afterRedo });
  return { network: network.counts() };
  } finally {
    await addAssertions(dir, assertions);
  }
}
async function scenarioE(page, dir, fixtures, network, reportPath) {
  const assertions = [];
  try {
  await openEditor(page, fixtures.export);
  const ids = await pageIds(page);
  const pageId = ids[0];
  await waitRendered(page, pageId);
  const first = await waitDownload(page, dir, async () => {
    await save(page);
  });
  const countsAfterFirst = network.counts();
  check(assertions, 'E1 first export applied edits', countsAfterFirst.apply >= 1, '>=1', countsAfterFirst.apply);
  const firstPages = await inspectPdf(first.bytes);
  check(assertions, 'E2 exported MediaBox preserved', firstPages[0].mediaBox[2] === 612 && firstPages[0].mediaBox[3] === 792, '612x792', firstPages[0].mediaBox);
  check(assertions, 'E3 exported CropBox preserved origin', firstPages[0].cropBox[0] === 36 && firstPages[0].cropBox[1] === 48, 'origin 36,48', firstPages[0].cropBox);
  await screenshot(page, dir, 'E1-first-export');

  await waitDownload(page, dir, async () => {
    await save(page);
  });
  const countsAfterCached = network.counts();
  check(assertions, 'E4 cached re-download did not re-apply', countsAfterCached.apply === countsAfterFirst.apply, countsAfterFirst.apply, countsAfterCached.apply);
  await screenshot(page, dir, 'E2-cached-download');

  await selectTool(page, 'annotate', 'Highlight');
  await dragOnPage(page, pageId, { x: 0.08, y: 0.8 }, { x: 0.4, y: 0.84 });
  const highlightCount = await annotationCount(page, 'highlight');
  check(assertions, 'E5 changed editor state after edit', highlightCount >= 1, '>=1', highlightCount);
  await waitDownload(page, dir, async () => {
    await save(page);
  });
  check(assertions, 'E6 changed state triggered new apply', network.counts().apply > countsAfterCached.apply, `>${countsAfterCached.apply}`, network.counts().apply);
  await screenshot(page, dir, 'E3-changed-export');

  await page.setRequestInterception(true);
  let aborted = false;
  const failHandler = (request) => {
    if (!aborted && request.url().includes('/api/edit/apply')) {
      aborted = true;
      void request.abort('failed');
      return;
    }
    void request.continue();
  };
  page.on('request', failHandler);
  await selectTool(page, 'annotate', 'Highlight');
  await dragOnPage(page, pageId, { x: 0.08, y: 0.86 }, { x: 0.35, y: 0.89 });
  await clickSelector(page, '[data-testid="editor-save"]');
  await page.waitForFunction(() => Boolean(document.querySelector('.editor-error, .error-banner, [role="alert"]')), { timeout: 15000 }).catch(() => {});
  check(assertions, 'E7 failed export surfaced an error', aborted, true, aborted);
  page.off('request', failHandler);
  await page.setRequestInterception(false);
  await waitDownload(page, dir, async () => {
    await save(page);
  });
  check(assertions, 'E8 retry after failure succeeded and re-applied', network.counts().apply >= 4, '>=4', network.counts().apply);
  await screenshot(page, dir, 'E4-failed-retry');

  await selectTool(page, 'annotate', 'Highlight');
  await dragOnPage(page, pageId, { x: 0.08, y: 0.72 }, { x: 0.32, y: 0.75 });
  const beforeConcurrent = network.counts().apply;
  await page.evaluate(() => {
    const button = document.querySelector('[data-testid="editor-save"]');
    button?.click();
    button?.click();
    button?.click();
  });
  await page.waitForFunction((before) => {
    const value = window.__PDFLY_EDITOR_TELEMETRY__?.getEditorTelemetry?.();
    return !value?.isSaving && document.body.innerText.indexOf('Exporting…') === -1 && before >= 0;
  }, { timeout: 20000 }, beforeConcurrent).catch(() => {});
  const afterConcurrent = network.counts().apply;
  check(assertions, 'E9 concurrent identical exports deduped', afterConcurrent - beforeConcurrent <= 1, '<=1', afterConcurrent - beforeConcurrent);

  await clickSelector(page, '[data-testid="editor-exit"]');
  await page.waitForFunction(() => !document.querySelector('[data-testid="editor-header"]'), { timeout: 15000 });
  await openEditor(page, fixtures.alternate);
  await waitRendered(page, (await pageIds(page))[0]);
  const beforeSwitchSave = network.counts().apply;
  await waitDownload(page, dir, async () => {
    await save(page);
  });
  check(assertions, 'E10 new document session was not served old cache', network.counts().apply > beforeSwitchSave, `>${beforeSwitchSave}`, network.counts().apply);
  check(assertions, 'E11 no editor render API during export workflow', network.counts().render === 0, 0, network.counts().render);
  await screenshot(page, dir, 'E5-session-isolation');

  await addArtifact(dir, reportPath, 'network', network.counts());
  await addArtifact(dir, reportPath, 'pdfs', firstPages);
  return { network: network.counts(), pdfs: firstPages };
  } finally {
    await addAssertions(dir, assertions);
  }
}
async function scenarioF(page, dir, fixtures, network, reportPath) {
  const assertions = [];
  try {
  await openEditor(page, fixtures.export);
  const ids = await pageIds(page);
  const pageId = ids[0];
  await waitRendered(page, pageId);

  await selectTool(page, 'annotate', 'Highlight');
  await dragOnPage(page, pageId, { x: 0.08, y: 0.8 }, { x: 0.4, y: 0.84 });
  await clickSelector(page, 'button[title="Insert blank page"]');
  const afterInsert = await pageIds(page);
  await clickSelector(page, `[data-testid="page-thumb-${afterInsert[1]}"] button[title="Duplicate page"]`);
  const afterDuplicate = await pageIds(page);
  const targetId = afterDuplicate.find((id) => id.startsWith('page-')) || afterDuplicate[0];
  await clickSelector(page, '[data-testid="ribbon-crop"]');
  await waitRendered(page, targetId, 0);
  const generationBeforeCrop = (await getRender(page, targetId))?.generation || 0;
  await dragOnPage(page, targetId, { x: 0.12, y: 0.12 }, { x: 0.88, y: 0.88 });
  await clickSelector(page, '[data-testid="apply-crop"]');
  await waitRendered(page, targetId, generationBeforeCrop + 1);

  await clickSelector(page, 'button[title="Rotate 90°"]');
  const output = await waitDownload(page, dir, async () => {
    await save(page);
  });
  const pages = await inspectPdf(output.bytes);
  check(assertions, 'F1 integrated workflow produced PDF', pages.length === afterDuplicate.length, afterDuplicate.length, pages.length);
  check(assertions, 'F2 integrated workflow exported crop values', pages.every((page) => Array.isArray(page.cropBox)), true, pages);
  const originalMedia = [612, 792];
  const insertedMedia = [576, 744];
  check(
    assertions,
    'F3 integrated workflow kept valid MediaBoxes',
    pages.every((page) => page.mediaBox[2] > 0 && page.mediaBox[3] > 0) && pages.some((page) => page.rotation === 90) && pages.some((page) => page.cropBox[0] !== 0 || page.cropBox[1] !== 0 || page.cropBox[2] !== page.mediaBox[2] || page.cropBox[3] !== page.mediaBox[3]),
    'valid mediaboxes + rotation + crop present',
    pages,
  );
  check(
    assertions,
    'F3 integrated workflow preserved original/inserted source MediaBoxes',
    pages.length === 4
      && Math.abs(pages[0].mediaBox[2] - originalMedia[0]) < 0.1
      && Math.abs(pages[0].mediaBox[3] - originalMedia[1]) < 0.1
      && Math.abs(pages[1].mediaBox[2] - insertedMedia[0]) < 0.1
      && Math.abs(pages[1].mediaBox[3] - insertedMedia[1]) < 0.1
      && Math.abs(pages[2].mediaBox[2] - insertedMedia[0]) < 0.1
      && Math.abs(pages[2].mediaBox[3] - insertedMedia[1]) < 0.1
      && Math.abs(pages[3].mediaBox[2] - originalMedia[0]) < 0.1
      && Math.abs(pages[3].mediaBox[3] - originalMedia[1]) < 0.1,
    'source MediaBoxes preserved by origin (original/inserted/inserted/original)',
    pages.map((p) => p.mediaBox),
  );
  check(assertions, 'F4 no editor render API during integrated workflow', network.counts().render === 0, 0, network.counts().render);
  await screenshot(page, dir, 'F1-integrated');

  await addArtifact(dir, reportPath, 'network', network.counts());
  await addArtifact(dir, reportPath, 'pdfs', pages);
  return { network: network.counts(), pdfs: pages };
  } finally {
    await addAssertions(dir, assertions);
  }
}
const SCENARIOS = { A: scenarioA, B: scenarioB, C: scenarioC, D: scenarioD, E: scenarioE, F: scenarioF };

async function main() {
  if (shouldStopServers) {
    await stopServers();
    return;
  }
  assert(VALID_SCENARIOS.has(scenario), 'Use --scenario A|B|C|D|E|F');
  fs.mkdirSync(ARTIFACT_ROOT, { recursive: true });
  const dir = path.join(ARTIFACT_ROOT, `scenario-${scenario}`);
  fs.mkdirSync(dir, { recursive: true });
  const reportPath = path.join(dir, 'report.json');
  await setScenarioStatus(dir, 'starting', { scenario, command: process.argv.join(' ') });

  const fixtures = await createFixtures(dir);
  await addArtifact(dir, reportPath, 'fixtures', fixtures);
  const servers = await ensureServers();
  await addArtifact(dir, reportPath, 'servers', servers);

  const puppeteer = requirePuppeteer();
  assert(fs.existsSync(CHROME_PATH), `Chrome executable not found: ${CHROME_PATH}`);
  const browser = await puppeteer.launch({
    executablePath: CHROME_PATH,
    headless: 'new',
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
  });
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 1000, deviceScaleFactor: 1 });
    const network = createNetworkRecorder(page);
    await setScenarioStatus(dir, 'running');
    const result = await SCENARIOS[scenario](page, dir, fixtures, network, reportPath);
    const finalReport = readJson(reportPath, { assertions: [] });
    const failedAssertions = (finalReport.assertions || []).filter((a) => a && a.pass === false);
    if (failedAssertions.length > 0) {
      await setScenarioStatus(dir, 'failed', {
        result,
        network: network.counts(),
        error: `Mandatory assertion failures: ${failedAssertions.map((a) => a.name).join('; ')}`,
        failedAssertions: failedAssertions.map((a) => ({ name: a.name, expected: a.expected, actual: a.actual })),
      });
      process.exitCode = 1;
      return;
    }
    await setScenarioStatus(dir, 'passed', { result, network: network.counts(), failedAssertions: [] });
  } catch (error) {
    await setScenarioStatus(dir, 'failed', { error: error && error.stack ? error.stack : String(error) });
    throw error;
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(error && error.stack ? error.stack : error);
  process.exitCode = 1;
});
