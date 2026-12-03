# Refactor Plan: Experiments Service Reliability, Evaluation Accuracy & Firestore Read Amplification (F9)

- **Date:** 2026-12-03
- **Status:** Complete
- **Scope:** `F9` — `functions/src/services/experiments.ts`, `functions/src/scripts/verifyExperiments.ts`, and supporting repository documentation (`IMPLEMENTATION_PLAN.md`, `docs/13-firestore-read-optimization-and-rollups.md`, `README.md`, `docs/plans/2026-12-03-refactor-experiments-reliability-perf.md`)
- **Constraints:**
  - Preserve live Firestore document schemas for `experiments/{id}`, `house_playbook/summary`, and `experiment_detector_state/{deviceId}` (additive optional metadata fields or separate Admin-SDK-only metadata docs are allowed only if strictly backward-compatible with existing live documents).
  - Preserve all HTTP `/api/experiments*` and `/api/playbook` request/response shapes and all Remote MCP tool names/schemas.
  - Do not introduce Firestore queries requiring undeployed composite indexes (`firestore.indexes.json` has no composite indexes on `experiments`; stick to single-field filters / `orderBy`, or single-doc reads/transactions).
  - Do not modify `firestore.rules`, `firestore.indexes.json`, `web/`, or `firmware/`.

## Goal
Eliminate concurrency races in the Experiments & House Physics Playbook service under at-least-once / parallel Firestore trigger delivery and concurrent API edits, fix evaluation baseline/post-settle accuracy on multi-hour or multi-room runs by replacing the single wide history scan with two focused windows, and remove steady-state per-reading collection scan amplification while bounding all experiment queries.

## Approved vs. Deferred Findings
- **In Scope:** `F9` (Experiments service transactional RMW safety, two-window evaluation query, and per-reading scan amplification / bounded queries)
- **Deferred / Dropped:** `F1`–`F8`, `F10`–`F17` (deferred / out of scope for this refactor plan)

---

## Phase 0: Baseline Verification
**Objective:** Confirm the current test, typecheck, build, and secret-scan status before changing any code.
- [x] Run baseline commands and record results:
  - `npm --prefix functions test`: PASS (typecheck, build, `verifyFirestore`, `verifyMcp`, `verifyAuth`, `verifyApi`, `verifyOutdoor`, `verifyRelease`, `verifyRollups`, `verifyExperiments`)
  - `./scripts/check-secrets.sh`: PASS (102 repo files + Gitleaks)

**Baseline Gate:**
- Command / check: `npm --prefix functions test && ./scripts/check-secrets.sh`
- Expected result: Clean pass across all backend verification suites and public-repo secret checks.

---

## Phase 1: F9.1 — Transactional RMW Safety in `experiments.ts`
**Safety Net:**
- [x] Upgraded the mock Firestore harness in `functions/src/scripts/verifyExperiments.ts` with optimistic-concurrency `db.runTransaction(...)` (document version checks, automatic retries, strict read-before-write enforcement) and added concurrency/idempotency tests covering concurrent triggers, out-of-order/replayed readings, concurrent API PATCHes, double-evaluation prevention, and concurrent playbook rebuilds.

**Changes:**
- [x] Added `runFirestoreTransaction()` helper in `functions/src/services/experiments.ts` (uses `db.runTransaction(...)`, with a sequential read-before-write fallback only when a custom test mock omits `runTransaction`).
- [x] Wrapped read-modify-write paths in Firestore transactions:
  - `createExperiment` & `updateExperiment`: transactional RMW so concurrent PATCHes merge cleanly without clobbering and keep `house_playbook/pending_evaluations` in sync atomically.
  - `evaluateExperimentOutcome` (`evaluateExperimentOutcomeInternal`): fast-path skip for already `evaluated` or `dismissed` experiments when `!options.force`; transactional commit re-reads the document, preserves concurrent metadata edits (`notes`, `custom_label`, etc.), prevents double evaluation or overwriting `dismissed`, retries once if `started_at`/`ended_at` changed concurrently, and removes the ID from `house_playbook/pending_evaluations` atomically.
  - `detectUnlabeledEventCandidate`: refactored into a 3-phase flow — Phase A atomic steady-state transaction on `experiment_detector_state/{deviceId}`; Phase B non-transactional overlap check and outdoor/device enrichment only on sharp step changes; Phase C atomic transaction re-verifying state and committing both `experiments/{candidateId}` and `experiment_detector_state/{deviceId}` together — preventing duplicate candidates on concurrent/replayed triggers and preventing `last_timestamp` regression.
  - `rebuildHousePlaybook`: transactional `tx.get(evaluatedQuery)` + `tx.get(playbookRef)` -> `tx.set(playbookRef)` with monotonic `updated_at` so concurrent rebuilds never clobber newer data or regress timestamps.

**Behavioral Delta:** Intentional concurrency/idempotency bug fixes:
- Concurrent trigger deliveries (`maxInstances: 2`, at-least-once) and API PATCHes no longer produce duplicate unlabeled candidates, regress `last_timestamp`, double-evaluate completed experiments, or clobber concurrent metadata edits.
- Non-forced `evaluateExperimentOutcome` on an already `evaluated` or `dismissed` experiment now returns the existing record without re-writing (`options.force: true` continues to re-evaluate).
- Single-writer HTTP `/api/experiments*`, `/api/playbook`, and MCP wire contracts remain unchanged.

**Validation Gate 1:**
- Command / check: `npm --prefix functions run verify:experiments`
- Expected result: PASS — all existing and new concurrency/idempotency tests pass cleanly.

---

## Phase 2: F9.2 — Two-Window Evaluation Query in `evaluateExperimentOutcome`
**Safety Net:**
- [x] Added regression tests in `functions/src/scripts/verifyExperiments.ts` covering a 6-hour, 3-room experiment with >700 middle-window samples (exceeding `MAX_HISTORY_LIMIT = 500`) and instant (`started_at === ended_at`) boundary experiments.

**Changes:**
- [x] Replaced the single wide `[preStart, postEnd]` `getReadingsHistory(..., { limit: MAX_HISTORY_LIMIT })` fetch in `evaluateExperimentOutcomeInternal` (`functions/src/services/experiments.ts`) with parallel focused window fetches: pre-baseline `[preStart, startedAt]` and post-settle `[endedAt, postEnd]` (both with `limit: MAX_HISTORY_LIMIT` and `forceTailCheck: true`).
- [x] Preserved exact `computeMetricSnapshot` and multi-room `cross_room_deltas` calculations, including clean boundary handling for instant (`started_at === ended_at`) experiments without double-counting or dropping boundary samples.

**Behavioral Delta:** Intentional accuracy bug fix — multi-hour and multi-room experiments no longer drop pre-baseline or post-settle samples when middle-window volume exceeds `MAX_HISTORY_LIMIT` and triggers downsampling. Short experiments with no downsampling produce identical statistics.

**Validation Gate 2:**
- Command / check: `npm --prefix functions run verify:experiments`
- Expected result: PASS — multi-hour multi-room and instant-experiment tests pass with exact baseline/post-settle sample counts.

---

## Phase 3: F9.3 — Eliminate Per-Reading Scan Amplification & Bound Queries
**Safety Net:**
- [x] Added per-collection query/read/write counters in `functions/src/scripts/verifyExperiments.ts` and tests asserting steady-state readings (0 pending experiments, no step change) execute **0 `experiments` queries** (2 doc reads, 1 write), not-due pending fast-path skips scans, legacy bootstrap self-heals cleanly when metadata is absent, CAS-guarded stale/resync cleanup does not resurrect concurrently removed entries or wipe concurrently rescheduled entries, and overlap scans stay bounded with 120 older experiments present.

**Changes:**
- [x] Added Admin-SDK-only single-doc pending index `house_playbook/pending_evaluations` (`PENDING_EVALUATIONS_INDEX_DOC_ID`, separate from frozen `house_playbook/summary` and protected by the existing catch-all deny rule in `firestore.rules`), updated transactionally in `createExperiment`, `updateExperiment`, and `evaluateExperimentOutcomeInternal`.
- [x] Implemented a zero-scan fast path in `finalizeDuePendingExperiments`: 1 document read and **0 `experiments` collection queries** when `pending_count === 0` or `earliest_due_at_ms > now`. When experiments are due, fetches only due IDs via `db.getAll(...)` capped at `MAX_FINALIZE_PER_INVOCATION = 25`, passes `prefetched` records to skip redundant `getExperiment` re-reads, and runs compare-and-swap (CAS) guarded stale/resync self-healing. Includes a one-time bounded (`MAX_PENDING_EVALUATION_SCAN_LIMIT = 100`) legacy bootstrap scan if `pending_evaluations` is absent or `bootstrapped !== true`.
- [x] Bounded `rebuildHousePlaybook` with `.limit(MAX_PLAYBOOK_EXPERIMENTS_LIMIT)` (`500`).
- [x] Replaced `listExperiments({ device_id, limit: 15 })` (>=100-doc scan) inside `detectUnlabeledEventCandidate` with `hasOverlappingExperimentForDevice`: two bounded single-field queries (`where("status", "==", "active").limit(20)` + `started_at` 48h lookback range `orderBy("started_at", "desc").limit(20)`), and updated unfiltered `listExperiments` to use `scanLimit = limit`.
- [x] Confirmed zero new Firestore composite indexes are required (`firestore.indexes.json` unchanged).

**Behavioral Delta:** Performance & bounded-query optimization — steady-state sensor readings no longer run an unbounded `experiments.where("status", "==", "pending_evaluation").get()` scan when no evaluations are due, and overlap/playbook/finalizer queries are explicitly bounded. Frozen schemas and API/MCP wire contracts remain unchanged.

**Validation Gate 3:**
- Command / check: `npm --prefix functions test && node scripts/verify_web_dashboard.mjs && python3 scripts/test_firmware_local.py && ./scripts/check-secrets.sh`
- Expected result: PASS across all 8 backend suites (`npm --prefix functions test`), all 14 web dashboard checks (`node scripts/verify_web_dashboard.mjs`), firmware offline suite (`python3 scripts/test_firmware_local.py`), and public-repo secret scan (`./scripts/check-secrets.sh`).

---

## Pitfalls & Gotchas Captured
- **CAS Guard on Stale/Resync Self-Healing (`finalizeDuePendingExperiments`):** Initial cleanup logic compared `latestParsed.pending[expId] !== actualDueMs` and `staleId in latestParsed.pending` unconditionally inside the cleanup transaction. Under concurrency, if an experiment was dismissed or evaluated between `db.getAll(...)` and the cleanup transaction, `undefined !== actualDueMs` would resurrect the removed ID; likewise, an unconditional `delete` on `staleIds` could wipe a concurrently rescheduled `dueAtMs`. Guarding both branches with compare-and-swap against the observed snapshot value (`id in latestParsed.pending && latestParsed.pending[id] === parsedIndex.pending[id]`) closes both races.
- **Firestore Transaction Read-Before-Write Rule:** All transactional paths (`updateExperiment`, `evaluateExperimentOutcomeInternal`, `detectUnlabeledEventCandidate`, `rebuildHousePlaybook`, and `finalizeDuePendingExperiments` cleanup) perform every `tx.get(...)` before any `tx.set(...)`, enforced by the upgraded mock Firestore harness in `verifyExperiments.ts`.
- **Single-Field Index Discipline:** Because `firestore.indexes.json` intentionally defines no composite indexes on `experiments`, the overlap check splits active-status lookup (`where("status", "==", "active").limit(20)`) and recent time-window lookup (`started_at` range + `orderBy("started_at", "desc").limit(20)`) into two bounded single-field queries and filters `device_id` in memory, avoiding runtime `FAILED_PRECONDITION` errors.
- **Separate Internal Metadata Doc (`house_playbook/pending_evaluations`):** Storing pending-evaluation tracking in a sibling Admin-SDK-only doc instead of mutating `house_playbook/summary` keeps the frozen playbook document schema untouched and avoids invalidating/rewriting playbook entries on every experiment start/stop.

---

## Final Phase: Documentation & Onboarding Update
**Changes:**
- [x] Updated `IMPLEMENTATION_PLAN.md` at repository root to track and check off the F9 Experiments reliability & read-optimization refactor (per `AGENTS.md` Rule 1).
- [x] Updated `docs/13-firestore-read-optimization-and-rollups.md` and `README.md` to reflect the eliminated per-reading `experiments` scan amplification, `house_playbook/pending_evaluations` index, and `verify:experiments` command.
- [x] Recorded pitfalls, behavioral deltas, and implementation gotchas above.
- [x] Marked all completed checkboxes in this plan and set **Status** to `Complete`.

**Final Validation Gate:**
- Command / check: `./scripts/check-secrets.sh && git status -sb && git diff --stat`
- Expected result: Clean secret scan, accurate documentation links and details, and no unintended file modifications outside F9 scope.
