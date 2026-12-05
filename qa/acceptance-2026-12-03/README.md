# QA harness — Codex 26.1123 acceptance

This folder is evidence-only; no product code is modified.

## Files

- `cdp.mjs` — minimal CDP driver for `127.0.0.1:9229`.
  - `node cdp.mjs targets`
  - `node cdp.mjs text`
  - `node cdp.mjs eval "<js>"`
  - `node cdp.mjs shot <png>`
  - `node cdp.mjs click-text "<text>"`
  - `node cdp.mjs click-selector "<css>"`
  - `node cdp.mjs type "<css>" "<text>"`
  - `node cdp.mjs key Enter`
  - `node cdp.mjs reload`
- `capture.mjs` — click or type while recording Runtime exceptions, console errors, Log entries and failed network responses.
  - `node capture.mjs <out.json> "<click text>" [waitMs]`
  - `node capture.mjs <out.json> 'type:<css>:<text>' [waitMs]`
- `mcp-probe.mjs` — stdio MCP initialize + tools/list probe.
  - `node mcp-probe.mjs <command> [args...]`
- `asar-extract.mjs` / `asar-grep.mjs` — read files or search strings inside the installed `webview.asar` (read-only).
- `inspect-logs.py` / `query-logs.py` / `query-errors.py` — read `~/.codex/logs_2.sqlite` snapshots.

## Notes

- Use one CDP connection at a time; the plugin also holds a 9229 connection.
- `Page.reload` is safe and re-triggers the plugin's `Page.addScriptToEvaluateOnNewDocument` injection.
- `evidence/` holds screenshots; `logs/` holds raw JSON/CLI/log extracts.
- All paths in `ACCEPTANCE-MATRIX.md` are relative to the repository root.
