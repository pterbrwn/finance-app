# Product improvement plan — December 2026

**Status:** Implemented and extended in the December 2026 releases. This document records the original phase plan and acceptance gates; deployment evidence is only valid for the exact commit and CI run recorded in `README.md`, not from a working tree or an earlier candidate.

The follow-up independent review pass added and verified:
- exact Household budget summary values from the nested household totals, stable category-ID aggregation for household planning/allowance, and reconciled Overview/Budget browser coverage;
- genuine zero balances, missing-account/legacy-detail gaps, partial-coverage points, proportional chart dates, and no-fabrication history handling through shared `shared/history.mjs`;
- bounded, validated balance-history API contracts with truncation metadata across JSON and SQLite;
- explicit-only, owner-scoped, bounded review suggestions with evidence, review reason URL persistence, review reason/owner summary parity, merchant groups, and direct attention links to the review inbox;
- stable category IDs in filters, rules, splits, and CSV imports (with legacy name-based links still accepted), including Investments allocation eligibility;
- account-first grouping and provider attention visibility, current/paid/needs-review bill states, account-only Overview financial position, and mobile/desktop layout polish;
- deterministic local spending trends, recurring-charge review prompts, 7/14/30-day cash-flow projections, financial progress, optional target allocations, and dismissible local insights;
- scheduled local restore rehearsal, portable export coverage for dedicated balance history, and permanent history/insight/API/CSV/browser regressions.

Remaining explicit boundaries: the React/shadcn UI remains non-authoritative at `/`; no dark-mode rewrite; no external AI/telemetry; investment balances remain recorded balance history, not returns; and generic savings allocations remain plan-only.

This plan turns the December product review into a sequenced implementation plan. It starts by reviewing the proposed improvements against the current code, then gives phases with scope, data/API work, acceptance criteria, and release gates.

## Review of the proposed improvements

The review identified real gaps, but several suggestions need to be re-scoped to fit the architecture and the decisions already recorded in `DESIGN.md`, `docs/SHADCN_UI_ROLLOUT.md`, and the existing budget/goal contracts.

| Proposal | Verdict | Review finding and adjustment |
| --- | --- | --- |
| Redesign the Overview dashboard around net worth, safe-to-spend, savings rate, and charts | **Re-scope** | `DESIGN.md` deliberately keeps overview comparisons, income planning, balances, and trends in labelled disclosures. Replace the wholesale layout rewrite with additive summaries: existing `balanceSheet`/`goalSummary` facts, a compact net-worth trend once history exists, a bills-due summary, and a "needs attention" strip. Preserve the established metric order and disclosures. |
| Show "Safe to spend" | **Reject as named** | Product docs explicitly say account cash, budget allowance, and goal reserves must never be presented as universally spendable. Use defensible, traceable facts instead: the existing "Cash available for goals" (`goalSummary.unallocatedTotal`), "Category allowance left", and upcoming bills shown separately. Never infer a universal spendable number from one balance. |
| Fix the transaction review backlog | **Keep — highest priority** | The backlog is mostly transfer-related flags, and the existing system already has review reasons, `Accept category`, page-level review, undo, bulk categorization, and rules with preview. Do not loosen the pairing rules or auto-accept flags. First add diagnostics, truthful legacy reasons, reason filters/counts, grouped review, and clear explanations. One-to-one pairing, ambiguity staying reviewable, and rules never exempting review remain invariants. |
| Make IRA, emergency fund, and personal investments graphs | **Keep — depends on history work** | Current snapshot storage is a small manual list capped at 12 on dashboard reads, with no per-account detail and no automatic capture. Build automatic, per-account balance history first (Phase 2), then add group/account history graphs (Phase 3). The existing mix donut/bars stay as the current-snapshot view. Emergency fund remains sourced from the named savings account balance, per the owner's earlier choice; unrecorded balances show unavailable, not zero. |
| Holdings performance and returns | **Re-scope** | Holdings have inconsistent `costBasis` coverage and no history. Only show cost-basis-vs-value where basis exists and label coverage; do not invent returns, realized gains, or historical values. Holdings remain details within account balances, never additive. |
| Make budgeting more actionable | **Keep as presentation over existing math** | `calculateBudgetPlan` and `shared/budgets.mjs` already compute planned income, carryover, remaining, actuals, expected totals, and expected net. Do not duplicate formulas in the UI. Surface budget health, month-end projection, and remaining days from one shared calculation. Add remaining-per-day only with explicit assumptions and incomplete-plan guards. |
| Discretionary vs essential spending | **Defer** | Categories have no essential/discretionary classification. Adding one requires a user-editable category attribute, migration/backfill, and clear household ownership rules. Not worth bundling into the first budgeting pass. |
| Improve household and personal finances | **Re-scope** | Duplicate displayed names are legitimate profile-scoped custom categories, not duplicate data. Do not merge them. Fix selector labels/groups and use stable category IDs in filters. The household comparison already exists behind a disclosure; surface a compact summary rather than rebuilding it. |
| Improve the mobile experience | **Keep, targeted** | The page has no document-level horizontal overflow at 320/390px; the concrete issues are dense tables with internal horizontal scrolling, very tall Accounts/Investments pages, and repeated explanatory copy. Add mobile budget cards, group/collapse account and holdings sections, and tighten density. Keep the settled sticky top bar and 44px targets; do not add a bottom navigation rewrite. |
| Add a financial insights engine | **Defer behind foundations** | Keep it deterministic, local, and explainable. Build it after snapshot history and review filters exist so insights can cite real evidence. Do not add external AI, telemetry, or autonomous actions. Subscription-price detection requires recurring-merchant detection that does not exist yet and is not a first-pass requirement. |
| Modernize visual design / dark mode | **Reject broad rewrite** | `DESIGN.md` explicitly avoids dark-mode variants and broad visual rewrites. Do targeted readability, hierarchy, chart, and interaction polish within the existing palette and patterns. The parallel React/shadcn UI remains non-authoritative at `/` until the gate order in `docs/SHADCN_UI_ROLLOUT.md` is completed. |

## Non-negotiable constraints

- `/` continues to serve the vanilla UI. Do not set `LEDGER_UI_CUTOVER=1` for a release without completing the React rollout gates.
- All financial values remain integer cents; charts must reconcile exactly to their numeric tables using the same date, profile, inclusion, and currency rules.
- Unknown, stale, partial, and unavailable data are labelled as such. Missing history is never backfilled or guessed; charts start when snapshots begin.
- Account cash, category allowance, and goal reserves stay distinct terms. Never imply a single number is universally safe to spend.
- Review safety stays intact: same-currency, one-to-one counter legs within the existing window; ambiguous candidates remain reviewable; rules never exempt review; manual category choices stay protected.
- No telemetry, external fonts/assets, or external AI. Insights are computed locally from existing records.
- Schema changes use additive migrations, take a verified pre-migration backup, and follow the existing release rehearsal and compatibility checks. Older releases may refuse a newer schema; document this before activation.
- Each user-visible phase adds browser/accessibility coverage and passes the full local profiles plus GitHub CI before deployment.

## Phase 0 — Diagnostics and baseline fixtures

**Goal:** Measure the current review and history behavior before changing it, and add regression scaffolding for later phases.

**Work items**

- Run a read-only diagnostic over a copy of the current database to break down open review flags by reason, account type, date spread, amount equality, counterpart candidates, and profile. Do not commit household data or identifiers.
- Record which legacy flagged rows lack `reviewReason` and why they remain flagged.
- Add synthetic fixtures for review reason buckets, ambiguous transfer pairing, profile-scoped duplicate category names, manual snapshot idempotency, and dashboard reads capped at 12 snapshots.
- Add a browser layout assertion that records internal table overflow separately from document overflow so mobile work has a baseline.

**Acceptance:** No behavior change; the five test profiles still pass. The diagnostic report is aggregate-only and no personal records enter the repository.

## Phase 1 — Review workflow clarity and safety

**Goal:** Make the review backlog understandable, filterable, and efficient to clear without weakening classification safeguards.

**Work items**

- Normalize legacy review presentation: every flagged row must show a truthful reason. Do not label a missing reason "Low-confidence category"; define and test a replacement reason for legacy flags, and do not silently clear flags unless a deterministic rule change is reviewed and documented.
- Add a reason filter to the paged transactions API for review queries, plus a bounded `GET /api/review-summary` (or equivalent) returning counts by reason and total open count using the same filter as `reviewCount`. Preserve review-only default behavior: no implicit month bounds; explicit user date filters still win.
- Extend the review inbox with reason counts and filters. Keep per-row `Accept category`, page-level `Mark reviewed`, and `Undo last review`. Add reason-aware copy for what each action means.
- Add grouped/bulk review for visible selections within the existing 100-ID cap; keep explicit confirmation, conflict handling, and undo. Do not add an unrestricted "clear all backlog" action.
- Explain unmatched transfers with the specific reason (no opposite same-currency amount on another account within the 5-day window; ambiguity; peer-to-peer). If diagnostics show near-matches are common, add an explicitly user-confirmed linking flow as a follow-up; do not change automatic matching rules or auto-accept rows.
- Keep SQLite and worker query/filter parity, especially for profile scoping and legacy review conditions.

**Acceptance:** Every flagged row has a truthful reason; reason counts reconcile to `reviewCount` and to review-only query totals; filters compose with profile and explicit dates; bulk actions honor the 100-row limit, undo, and revision conflict rules; no rules or matching behavior change; targeted finance/SQLite/browser checks and a new browser case pass.

## Phase 2 — Automatic balance history (foundation, schema 10)

**Goal:** Capture a durable, per-account daily balance history so later trends are real rather than reconstructed.

**Work items**

- Define additive migration `010` for balance history. Store one snapshot per `(reporting date, view profile)` with totals, coverage, incomplete flag, attribution policy, and per-account rows (stable account ID, captured name, type/subtype, classification group, balance, currency, staleness/observation metadata, source). Keep existing snapshot fields compatible.
- Import existing saved snapshots without inventing per-account detail; legacy snapshots have totals only and must not appear as zero account balances. Keep `/api/state` exposing the recent snapshot subset needed by current UI/year selection.
- Capture automatically at the existing sync finalization point only after a completed successful sync, for the applicable profiles, using the reporting timezone date. Failed or incomplete syncs must not create a misleading snapshot. Keep manual `POST /api/balance-snapshot` explicit and idempotent per date/profile.
- Add a profile-scoped, date-bounded read API for history (for example `GET /api/balance-history`) rather than sending unbounded history in `/api/state`.
- Preserve per-account-group history honestly: group classification is recorded at capture time so later renames/reclassifications do not rewrite the past. Missing balances are excluded and flagged, never plotted as zero.
- Update the copy about history: it starts with the first recorded snapshot; no earlier values are inferred.

**Verification**

- Migration tests from schema 9 with existing snapshots, preservation, backup, atomicity, and import/restore checks; update schema-version assertions and release manifest expectations.
- Idempotency across sync/manual paths, independent profiles, timezone/date-boundary behavior, failed sync, partial sync, and excluded/unknown accounts.
- Chart data tables must reconcile exactly to stored snapshot totals; no zero-filled history.

**Acceptance:** Daily history is captured automatically for successful syncs and manual saves, bounded read APIs return it per profile, legacy snapshots remain preserved and honestly labeled, all existing checks pass with updated schema assertions, and a fresh verified backup + release rehearsal is part of activation.

## Phase 3 — Investments and net-worth history graphs

**Goal:** Turn the Investments tab and net-worth view into honest historical views of retirement, personal investments, emergency savings, and overall position.

**Work items**

- Keep the current "Savings and investments mix" donut/bars as the current-snapshot view.
- Add shared SVG line-chart support (with grid labels, hover/title details, and an accessible `<details class="chart-data">` table) and range controls (`3M`, `6M`, `1Y`, `ALL`) fed by the history API.
- Add group history for Retirement (IRA/401k), Personal investments, Emergency fund, and Other savings using the captured group classification; add individual account history where the account has at least two captured points.
- Distinguish market movement from contributions once amounts are available separately; until then label charts as recorded balance history only, with no return/performance claims.
- Emergency fund remains sourced from the named savings account balance. Show "Balance unavailable" where no recorded balance exists and keep the account listed in the data table.
- Add a holdings cost-basis coverage summary only where `costBasis` is present; never infer basis, gains, or historical holding values. Keep holdings out of account totals.
- Surface a net-worth history card using the same snapshots, preserving "partial coverage"/incomplete labels and linking to the accounts/balance-sheet details.

**Acceptance:** Range controls, gaps, partial snapshots, and missing accounts behave honestly; every chart has a reconciling table and accessible name; existing account/holding double-counting protections pass; desktop/mobile/zoom and axe checks pass; new browser coverage uses synthetic history fixtures.

## Phase 4 — Overview financial position and attention summary

**Goal:** Help the Overview answer "what do we have, what is set aside, what is due, and what needs attention?" without overriding the settled design.

**Work items**

- Add a compact account-position summary using existing `balanceSheet` data and the new history sparkline/card, with the existing completeness/coverage language.
- Promote the existing "Cash available for goals" fact (`goalSummary.unallocatedTotal`) with its explanation and a link to Goals. Keep it distinct from category allowance and from upcoming bills; do not name it universally spendable cash.
- Add a bills-due summary for the next 14/30 days from the existing commitment forecast, showing expected vs confirmed status and amount. Present it as upcoming obligations, not posted spending, and do not silently merge it into spending totals.
- Add a small "Needs attention" list sourced from existing facts (review count, stale/unknown balances, incomplete investment ownership, backup/sync readiness, goal shortfalls). Reuse existing status semantics and avoid duplicating the Settings status wall.
- Keep the established metric row and labelled disclosures; add tests for partial coverage, unknown income/balances, and the no-data states.

**Acceptance:** All Overview numbers reconcile to their source records; existing disclosure structure and design-system wording remain intact; no "safe to spend" claim; browser/axe coverage passes.

## Phase 5 — Budget clarity and mobile budget layout

**Goal:** Make the existing budget math easier to act on and make the household rollup usable on phones.

**Work items**

- Add one shared presentation helper (in `shared/budgets.mjs` or a pure companion) for budget status derived from existing plan rows: under/at/over plan with text plus color, projected month-end total from existing expected values, and remaining-days/per-day only when the plan is complete and the month is open. Keep all arithmetic in integer cents and reuse it in UI/tests.
- Show projected month-end spending/net on Budgets using the existing outlook/default-remaining logic; do not re-derive totals in the browser. Label projections and incomplete plans clearly.
- Replace the six-column household rollup table with responsive stacked category cards below 600px while keeping the table above that width. Preserve category/profile semantics and keyboard access.
- Keep "Category allowance left" distinct from verified cash and goal reserves. Do not add a second "safe to spend" metric.
- Add calculation tests for status/projection edge cases (refunds, zero activity, missing plan, closed month, carryover, overflow) and browser tests for mobile/desktop layouts, focus, and reconciliation.

**Acceptance:** Budget calculations remain single-source and unchanged for existing outputs; new labels/projections match tests; no horizontal page overflow at 320/390/768/1440px; browser and axe gates pass.

## Phase 6 — Category identity and household selectors

**Goal:** Remove ambiguity between same-named categories owned by different profiles without merging records.

**Work items**

- Update category option builders to group by profile when appropriate (for example, `<optgroup label="Peter">`, "Maddie", "Joint", shared/system categories) and include profile context whenever a displayed name is duplicated.
- Use stable category IDs for category filter and bulk selectors where the API already supports IDs; keep name-based map/drilldown links compatible. Ensure exact filtering when two profiles share a name.
- Audit all category selectors (transaction rows, bulk action, add/edit transaction, rules, splits, import mapping, budget dialogs) and make their labeling consistent. Do not change which categories are assignable without a separate explicit decision.
- Keep the existing household comparison summaries; surface a compact household comparison entry point from Overview/Budgets rather than duplicating calculations.
- Add synthetic duplicate-name fixtures covering capture, filtering, rules, splits, and profile views.

**Acceptance:** Same-named categories remain distinct by ID; selectors are unambiguous for combined views; saving and filtering select exactly the chosen profile category; profile isolation tests and browser flows pass.

## Phase 7 — Mobile density and accessibility polish

**Goal:** Reduce scrolling and scanning friction on the longest pages without changing the information architecture.

**Work items**

- Accounts: group accounts under their provider/institution cards, show compact ownership/freshness summaries, and move archival/excluded details into disclosures so the default view is scannable.
- Investments: move provider freshness into a disclosure or compact status line, group holdings by account with expandable details, and keep the mix card and history charts prioritized.
- Tighten repeated explanatory copy where the same guidance appears in page header and cards; keep required wording about balances counted once, holdings, and data freshness.
- Preserve the sticky top bar, 44px touch targets, keyboard access, focus rings, reduced-motion behavior, and 320px/390px no-overflow guarantees. Keep charts and their numeric tables usable on phones.
- Review visual hierarchy, label sizes, contrast, and chart legends within the existing palette and tokens; add tooltips only where they do not replace accessible text/tables.

**Acceptance:** Accounts and Investments default pages are materially shorter and grouped; no horizontal page overflow; zero serious/critical axe violations; browser acceptance at 1440/768/390/320 and 720px zoom proxy passes.

## Phase 8 — Deterministic local insights and review suggestions

**Goal:** Add explainable, local prompts that reduce routine decision effort after the foundations above exist.

**Work items**

- Add a small shared local-facts generator producing at most a handful of prioritized attention items from existing data (review backlog by reason, missing/stale balances, bills due soon, budget pacing/tight buckets, goal shortfalls, incomplete coverage). Each item must include the evidence, a link/action path, and no hidden writes.
- Add deterministic merchant-history category suggestions inside review (for example, a dominant prior manual/category choice for the same normalized merchant, scoped to the applicable profile) shown only as suggestions; applying remains an explicit category edit or review acceptance. Evaluation/tests must prevent suggestions from auto-solving or bypassing review.
- If recurring-subscription price-change detection is desired later, define it as a separate feature with its own detection contract and tests; do not infer subscriptions from loose merchant matching.
- Keep insights local, deterministic, dismissible without changing financial records, and quiet in empty/unknown states.

**Acceptance:** Every insight reconciles to existing data and has unit/browser coverage; no external requests; unknown states do not fabricate claims; review suggestion application stays explicit and reversible.

## Suggested execution order

1. Phase 0 → Phase 1 (review clarity is high impact, lower schema risk).
2. Phase 2 (automatic history; schedule migration/backup/release rehearsal deliberately).
3. Phase 3 → Phase 4 (investments graphs, then Overview financial position using real history).
4. Phase 5 → Phase 6 → Phase 7 (budget/mobile and selector clarity, then polish).
5. Phase 8 (insights after the data and review foundations are in place).

Phases 1 and 2 may be developed on separate branches if desired, but activate only one immutable release at a time and re-run full gates on the exact committed candidate.

## Release and verification gates for each phase

- Run syntax checks, `check-source`, relevant targeted checks, and the full five local profiles (`fast`, `integration`, `recovery`, `browser`, `release`) on the exact candidate; recovery may require the CI-installed `age` tool.
- Add a registered browser case for new user-visible flows and keep accessibility/layout assertions.
- For schema phases: verify migration/backup/restore/checksum/compatible rollback behavior, note the pre-migration backup path and schema version, and confirm `/api/health` after activation.
- Prepare a new immutable release id from the committed tree with UI cutover environment variables unset; activate through `scripts/activate-release.sh`; verify the vanilla `/` asset, service status, health, and synthetic/live-safe checks without triggering provider syncs unintentionally.
- Push the source, confirm GitHub Actions passes, and never claim human-only gates (physical screen reader, physical 200% zoom, real Tailscale identity, off-device encrypted restore, live provider credentials) as automated.

## Explicit non-goals for this plan

- Serving the React/shadcn UI at `/`, or bundling parity work into each phase; cutover remains governed by `docs/SHADCN_UI_ROLLOUT.md`.
- Dark mode, a new navigation model, a broad visual redesign, or replacing the vanilla UI.
- Weakening transfer matching, auto-accepting review flags, or auto-applying categories without explicit user action.
- Backfilling or fabricating historical balances, investment returns, cost basis, or subscription detection.
- Adding external AI, telemetry, or non-local data processing.
