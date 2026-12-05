# D009A browser acceptance

Scenario-based harness for the in-place editor. It uses external `puppeteer-core` and Chrome only; no browser dependency is added to the project.

## Environment

```powershell
$env:PUPPETEER_CORE_PATH = 'C:\Users\SANTOS~1\AppData\Local\Temp\opencode\pdfly-browser-test\node_modules\puppeteer-core'
$env:CHROME_PATH = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
```

Optional overrides:

- `PDFLY_CLIENT_URL` (default `http://localhost:5173`)
- `PDFLY_SERVER_URL` (default `http://localhost:3001/api/health`)
- `PDFLY_D009A_ARTIFACTS` (default `%TEMP%\pdfly-browser-test\d009a`)

## Run one scenario

```powershell
npm run acceptance:d009a -- --scenario A
npm run acceptance:d009a -- --scenario B
npm run acceptance:d009a -- --scenario C
npm run acceptance:d009a -- --scenario D
npm run acceptance:d009a -- --scenario E
npm run acceptance:d009a -- --scenario F
```

The harness verifies the dev servers, starts and reuses `npm run dev` if needed, creates isolated fixtures in the scenario directory, writes `report.json` incrementally, and saves screenshots immediately after visual assertions.

Stop reused dev servers:

```powershell
npm run acceptance:d009a -- --stop-servers
```

## Scenarios

- A: document lifecycle; browser-native rendering, virtualization release, document switch, worker/canvas/cache cleanup.
- B: annotation workflow; text, highlight, image insert, move, resize, undo/redo, zoom alignment.
- C: page geometry; rotation, aspect-changing crop, nested crop, non-zero CropBox, overlay alignment, undo/reset.
- D: page organization; insert, duplicate, reorder, delete, stable logical IDs, undo/redo, redo invalidation.
- E: export lifecycle; export, cached re-download, changed state, failed retry, concurrent dedupe, session isolation, independent PDF inspection.
- F: integrated workflow; annotations plus page organization plus geometry plus export in one session.

## Artifacts

Each run writes to `%TEMP%\pdfly-browser-test\d009a\scenario-<letter>` unless overridden:

- `report.json`: status, started/updated timestamps, fixtures, server state, network counts, assertions, extracted PDF geometry.
- `*.pdf`, `image.png`: isolated generated fixtures.
- `*.png`: screenshots captured immediately after assertions.
- downloaded exported PDFs: retained for independent inspection.
- `.servers.json`: PID of a harness-started dev server process, used by `--stop-servers`.

## Expected result

A completed scenario has `report.json.status` equal to `passed`, every assertion `pass` equal to `true`, no `/api/edit/render` requests, and at least one screenshot. Exported PDFs are inspected from downloaded bytes rather than from editor state. If a scenario fails, inspect `report.json` and screenshots, fix the specific cause, then rerun only that scenario.
