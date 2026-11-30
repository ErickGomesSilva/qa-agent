# Changelog

All notable changes to QA Agent. Format based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow `package.json`.

The repository has no release tags yet: each version below is mapped from the `package.json` version at the time of the commit, and the date is the commit date.

## [Unreleased]

### Changed
- TUI in four screens: **Setup** (F1–F7), **Mission** (F8), **Results** (F9) and **Feed** (F10). A screen rail sits at the top and fits 48 columns; F1–F10 still jump to the same tabs.
- Setup has five stations: **LLM** (F1 key + F2 model) and **Target** (F4 URL + F5 logins) show both sections in one body. Tab crosses sections, and Enter on the key or URL saves and moves focus to the model or logins. The provider and base URL are chosen only on F1 (F2 no longer repeats them).
- Long tabs (F5, F7, Results lists) scroll with the field or item in focus and show "↑/↓ N more line(s)". Before this, the last F5/F7 fields and long quarantine/journey lists fell off the screen.
- Language moved from F7 to **F12**, which works on any screen. F7 now has 11 fields.
- F9 is now **Results**: a summary of this session's last run on top (status, Playwright, stuck cases, PRODUCT findings, estimated cost), then the five views.
- **Esc** while idle asks for confirmation before quitting (Enter/S/Y quits, any other key cancels). Ctrl+C still quits right away.

### Added
- F8 controls: **Budget** (`QA_BUDGET_USD`) and approval gates for **roteiro** and **specs** (`QA_APROVAR`), saved to `.env`. Editable only while no run is going; read-only during a run. Budget-pause messages now point to F8.
- TUI integration tests for keys and rendering (screens, stations, scrolling, Esc, F12, mission controls).

## [1.10.0] — 2026-11-23

### Added
- Cost ledger: tokens and estimated cost per phase and per sub-agent, shown in the header, on F8 and F10, and written to `scripts/falhas/CUSTO.md` / `CUSTO.json`.
- `QA_BUDGET_USD`: pauses at the next checkpoint when the estimated cost reaches the budget.
- Model per role (`LLM_MODEL_GERACAO`, `LLM_MODEL_TRIAGEM`, `LLM_MODEL_BARATO`, …).
- Mission state `scripts/falhas/ESTADO.json` with explicit checkpoints and work units; F8 shows phases, cost and sub-agents live.
- Sub-agents: spec generation runs one `gerador-us` sub-agent per US (in parallel, `QA_SUBAGENTES_PARALELOS`), with clean context; units already done with the same input are reused on resume.
- Snippet fixer: after a TESTE triage, only that case is re-run; if it still fails, a `corretor-trecho` sub-agent fixes just that `test()`.
- `delegar` tool for the generation, business-rule and deepen agents (one level, `QA_MAX_DELEGACOES`).
- Approval gates `QA_APROVAR=roteiro,specs`.
- Rule-based pre-triage (network, DNS, certificate, missing Chromium, empty E2E credential) without calling the LLM.
- Tools `read_json` (pointer/filter), `edit_file` (targeted edit) and paged `read_file`.

### Changed
- Claude: prompt caching on system, tools and history; no `temperature` (current models reject sampling parameters); `max_tokens` 16000; usage read from every response.
- OpenAI-compatible: `temperature` only when `LLM_TEMPERATURE` is set; usage (including cached tokens) recorded.
- Tool results capped at 24k characters with instructions to read a smaller slice (was 60–80k).
- Cursor: a run that already started is no longer repeated on a network error (it was billed twice).
- A saved `LLM_BASE_URL` that belongs to another provider is ignored in favor of the current provider's URL.
- Interrupted generation resumes the missing US on the next run instead of being skipped because some specs exist.
- With configuration complete, F8 collapses the F1–F7 checklist into one line and shows the mission panel.

## [1.9.1] — 2026-10-09

### Changed
- Mission stage (Full, Map+route, Scripts, Tests) and Redo live on F7. F8 only starts that stage and shows telemetry plus what the stage will actually run.
- Options the chosen stage does not execute are marked on F7 and listed on F8 when they are on. Tests skips the tour and Redo. Map and Scripts skip k6, mass, tour, grep, quarantine and continue-after-PRODUCT.

## [1.9.0] — 2026-10-09

### Added
- F8 mission stages selected with keys **1–4**: Full, Map+route, Scripts, Tests. **R** on Map+route recrawls; on Scripts rewrites specs without a crawl.
- CLI flags `--map-roteiro`, `--scripts-only`, `--tests-only` for the same stages in plain mode.

### Changed
- The tool is no longer tied to a specific product. The generated login helper (`helpers/auth.ts`) finds the login fields generically, and `E2E_LOGIN_PATH`, `E2E_HOME_PATH` and `E2E_CONTEXT` replace the hard-coded `/app` route, page headings and default context. **Existing projects:** the helper is rewritten on the next run; if your app needs a specific context after login, set `E2E_CONTEXT`.
- The context-picker screen is detected by a generic heading ("select/choose company, account, workspace…") in the profile map, the tour and the specs.
- Roles cited in requirements are also detected from phrases like "perfil X", "papel X" or "role X"; domain-specific role names were removed from the built-in list.
- Examples and test fixtures use neutral names.
- README (EN and pt-BR) restructured with the same sections: quickstart, requirement format, stages, generated files, glossary, CLI reference, troubleshooting.
- MCP / Plane details moved to `docs/mcp.md` and `docs/mcp.pt-BR.md`.

## [1.8.0] — 2026-09-16

### Added
- Configure the MCP requirements source (Plane) directly from F3: list projects, validate Epics, filter by the `Requisitos` label, keep the most recent `updated_at` for duplicated US.

## [1.7.0] — 2026-09-16

### Added
- Project managers connected via MCP (Plane) as a requirements source and as the destination of Bugs confirmed by triage.
- Version number shown in the TUI and in `--plain`; `--help` and `--version`.

## [1.6.6] — 2026-09-15

### Changed
- Clearer visual feedback for active / ended LLM agent session on F10.

## [1.6.5] — 2026-09-13

### Added
- "How to resume" guidance (`RETOMAR.md`) after every run outcome.

## [1.6.4] — 2026-09-13

### Added
- F10 tab with live LLM agent telemetry.

### Fixed
- CLI help now mentions F1–F10.
- `install.ps1` parse error on Windows PowerShell caused by Unicode dashes.

## [1.6.3] — 2026-09-13

### Fixed
- F2 model list scrolling; lighter TUI paint cost.

## [1.6.2] — 2026-09-11

### Fixed
- Triage can read Playwright logs; the run stops cleanly on infrastructure errors.

## [1.6.1] — 2026-09-11

### Added
- Pause mid-run (P / Esc) with a `CONTINUAR.md` resume guide.

## [1.6.0] — 2026-09-11

### Added
- Reuse of map and roteiro by input fingerprint.
- Automatic summary of fatal errors (`FALHA-FATAL.md`).

## [1.5.0] — 2026-09-09 to 2026-09-10

### Added
- Traceability matrix, quarantine retest, and continue-after-PRODUTO runs.
- Cross-platform one-line installer (Windows, Linux, macOS).
- Pre-commit `security-check` for secrets and sensitive paths.
- Per-profile UI map before generating specs, with detailed run blockers (`PROBLEMAS.md`).
- One folder per product under `data/projects/<slug>/` and `qaagent --clean`.
- F3 accepts a local folder or a Git URL; private-repo token saved in the tool `.env`.

### Changed
- Hardened `.gitignore`; docs synced with F9 consult and security.

## [1.4.0] — 2026-09-09

### Added
- Claude, OpenRouter, Groq, and custom OpenAI-compatible APIs on F1/F2.

## [1.3.0] — 2026-09-08

### Added
- First public release as an MIT-licensed local CLI, with install docs.

### Changed
- TESTE cases stuck after five retries are skipped instead of aborting the suite.
