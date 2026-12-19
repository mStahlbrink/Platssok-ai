# PlatsSök AI Desktop

A modern Windows desktop application (built with Electron and Playwright) for searching Swedish job listings via Arbetsförmedlingen's official JobTech API, matching roles and tailoring cover letters with Gemini AI, and streamlining job applications with a built-in local Playwright automation engine.

## Features

- **Arbetsförmedlingen Job Search:** Live split-pane browser powered by the official JobTech Search & Taxonomy APIs with multi-select county (`län`) and occupation-field filters, remote filtering, and a dynamic CV realism filter.
- **Gemini AI Matching & Cover Letters:** Ranks relevant job postings against your CV summary, tailors Swedish or English cover letters per job, and scans 200 live ads to suggest recurring screening questions for your AI memory.
- **Built-in Auto-Apply Studio:** Runs Playwright locally inside the desktop app with automatic browser detection (**Playwright Chromium → Microsoft Edge → Google Chrome**), single-flight locking, instant cancellation, screenshot capture, and immediate detection of CAPTCHA/BankID walls for manual completion.
- **Application History (`Sökta jobb`):** Tracks submitted, confirmed, and failed applications with KPI stats, inline Q&A learning, screenshots, step logs, and one-click retries.
- **Privacy First:** Zero credentials or personal information are stored in source code. Profile data, CV PDFs, and history are stored locally in `%APPDATA%\PlatsSök AI`, with API keys, passwords, and personal IDs encrypted at rest using Windows DPAPI (`safeStorage`).

## Development

```bash
npm install
npx playwright install chromium
npm start
```

Run unit tests:

```bash
npm test
```

## Automatic Updates

Every push to `main` triggers [`.github/workflows/release.yml`](.github/workflows/release.yml), which automatically:
1. Runs `npm test`.
2. Increments the build version (`<major>.<minor>.<run_number>`).
3. Builds the Windows NSIS installer, portable `.exe`, `.blockmap`, and `latest.yml`.
4. Publishes a new GitHub Release.

Installed desktop copies (installed via `PlatsSok-AI-Setup-*.exe`) check GitHub Releases automatically on launch and every 30 minutes, download updates in the background, and prompt with a one-click **Starta om & uppdatera** button.

## Build Windows Installers

```bash
npm run build:win
```

Outputs are generated in `release/`:
- `PlatsSok-AI-Setup-<version>.exe` (NSIS installer with Start Menu and Desktop shortcuts)
- `PlatsSok-AI-Portable-<version>.exe` (standalone portable executable)
