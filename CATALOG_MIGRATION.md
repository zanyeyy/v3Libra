# One-time sample catalog import

This document records the completed one-time import of the 28 sample book records in `index.html` into the `books` collection of Firebase project `libratech-b27e7`. The user confirmed all 28 documents were created and verified. Do not rerun `catalog:import`; the book genre upgrade is separate and documented in `GENRE_MIGRATION.md`.

## Schema and counter semantics checked

The application reads book documents from `books` and adds the Firestore document ID as `id` when it builds `DB.books`. The sample data also contains `id`, so the importer keeps it in the document and verifies that it matches the document ID. Sample records include the catalog fields (`n`, `title`, `author`, `genre`, `year`, `shelf`, `copies`, `out`, `loans`, `desc`, `stats`).

The rules require new books to have `copies > 0`, `activeLoanCount == 0`, and `availableNow == copies`. The app increments both `loans` and `activeLoanCount` when borrowing; cancellation decrements both counters, while a completed return decrements `activeLoanCount` but leaves `loans` unchanged. Therefore `activeLoanCount` is the number of currently reserved loans, and `availableNow` must equal `copies - activeLoanCount`. The source `loans` field is preserved as-is. The importer checks current `loans` and `copyLocks` references for every seed ID; any such reference is sent to manual review and stops an apply run.

## Safety behavior

Both scripts share extraction, validation, and Firestore-reference inspection in `scripts/catalog-migration-common.mjs`.

- `scripts/dry-run-catalog-migration.mjs` remains read-only.
- `scripts/import-sample-catalog.mjs` also defaults to dry-run. It writes only when passed `--apply` and the operator types the exact confirmation phrase.
- The apply path requires exactly 28 valid, unique source books, zero existing target documents, and zero source/reference review findings. It reports pre-existing IDs as skipped and aborts the entire import if any appear.
- After confirmation, it re-reads source data, `books`, matching `loans`, and `copyLocks`. Any change from the first preflight aborts before writes.
- It creates only `books/{source-id}` using one atomic Admin SDK `WriteBatch.create()` batch. Create-only writes fail if a target document already exists; no existing document is overwritten. Since the batch is atomic, any write conflict prevents the whole batch from committing.
- It reads all 28 documents after commit and compares their stored data to the source payload. The terminal report gives verified successes, skips, and failures.
- Both scripts pin the Admin SDK to `libratech-b27e7` and refuse to run when `FIRESTORE_EMULATOR_HOST` is set. The frontend Firebase config, rules, and live project settings are not changed.

## Review and execution

Use a trusted local workstation. Install the existing development dependencies and authenticate through Application Default Credentials (ADC); do not create or copy a service-account key into the project or repository:

```powershell
npm install
gcloud auth application-default login
Remove-Item Env:FIRESTORE_EMULATOR_HOST -ErrorAction SilentlyContinue
```

The ADC identity must have enough Google Cloud IAM permission to read the relevant Firestore collections and create documents in `books`. Admin SDK calls bypass Firestore Security Rules; IAM and the script's strict preflight are the protections for this one-time operation. Review the script and run the read-only dry-run first:

```powershell
npm run catalog:dry-run
npm run catalog:import
```

Confirm the output matches the reviewed dry-run: 28 sample records, 28 eligible, zero existing documents, zero source inconsistencies, zero manual-review items, and proposed values `activeLoanCount: 0` and `availableNow: 2` for each book. The second command is also read-only by default.

Only after reviewing those reports, to execute the import:

```powershell
npm run catalog:import -- --apply
```

The apply command prints the exact create count, prompts for `IMPORT 28 BOOKS`, repeats all preflight reads, and aborts if anything differs or needs review. Do not type the phrase if any counts, IDs, or proposed values are unexpected. After it completes, check the reported verification count and confirm in Firebase Console that exactly the 28 source IDs exist in `books` with their cover `n` fields. Keep the original source/localStorage data unchanged until this verification is complete.

## If a preflight stops

Do not relax the checks or rerun with modified rules. Existing book documents are reported as skipped but are a blocking conflict for the all-or-nothing import. Any existing loan/copy-lock references, duplicate IDs, missing image/data fields, count changes, or source edits also abort. Review the listed IDs and records manually, reconcile them with the current live catalog, then prepare a newly reviewed migration plan. This script does not attempt to merge or repair data.

Legacy sample loans and members are intentionally excluded. The older local sample loans use username owners, while current loans use Firebase UIDs and coordinated copy locks/counters. Moving those records requires an independent ownership mapping and migration design.
