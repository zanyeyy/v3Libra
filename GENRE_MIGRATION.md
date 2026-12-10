# Book genre migration

The 28 sample books have already been imported into Firebase project `libratech-b27e`. Do not rerun `catalog:import`. This migration upgrades existing `books` documents in place and initializes the related `genres` collection. It never re-imports or recreates a book.

## Resulting Firestore schema

Book documents retain every current field, including the legacy `genre`, and gain a `genres` array. A legacy `genre: "Fantasy"` becomes `genres: ["Fantasy"]`. A valid existing `genres` array is preserved exactly and is never replaced. Students and moderators continue to read books through the existing listener.

Genre documents use a deterministic normalized slug as their document ID, for example `genres/science-fiction`, and contain:

```json
{
  "id": "science-fiction",
  "name": "Science fiction",
  "bookCount": 1
}
```

`bookCount` is the number of books assigned to that normalized genre. The website maintains it in the same transaction as book creation, genre edits, renames, and deletion. A genre can be deleted only when this count is zero. Rename updates the affected books and catalog document atomically; renaming to a slug that already exists is blocked.

The website accepts one to eight non-empty genre names per book. It reads both the new array and the legacy single value, so browsing remains usable before the migration runs. Newly created genres appear through the Firestore listener without a page reload.

## Read-only preflight

The script uses the Firebase Admin SDK and ADC. Admin SDK access bypasses Firestore rules, so use an operator account with the necessary Google Cloud IAM access. Never put a service-account key in this project or repository.

```powershell
npm install
gcloud auth application-default login
Remove-Item Env:FIRESTORE_EMULATOR_HOST -ErrorAction SilentlyContinue
npm run genre:migration
```

No arguments is read-only; `--dry-run` is also accepted explicitly. The script reads only `books` and `genres`. It reports total book documents, legacy values to convert, existing arrays to preserve, genre documents to create, and malformed or conflicting data. A valid existing genre document is retained only if its normalized ID and `bookCount` match the assignments in the book collection. Any mismatch, malformed array, or batch exceeding Firestore's 500-write limit blocks apply.

Review that report before proceeding. The dry-run command does not write documents and does not touch users, profiles, loans, bookings, reservations, seat locks, or rules.

### Dry-run completed for this project

The read-only dry-run found 28 books, all 28 needing a `genres` array, zero existing arrays, zero existing genre documents, and zero inconsistent records. It proposed five genre documents with these assignment counts: Fiction (16), Fantasy (4), Adventure (4), Non-fiction (3), and Science fiction (1). No live migration was executed.

## Applying after review

Only after the dry-run is understood and approved, run:

```powershell
npm run genre:migration -- --apply
```

Apply mode prints a fresh plan and the exact number of book updates and new genre documents. It then asks for a phrase of the form `MIGRATE 28 BOOKS AND CREATE 6 GENRES` using the current counts. After confirmation, it reads the source again and aborts if anything changed or is inconsistent. It updates only the `genres` field on books that do not already have an array, and uses create-only writes for missing genre documents. Both are committed atomically. It then compares each migrated book's complete data with its pre-migration fields plus the new array, and verifies each created genre document.

Do not type the confirmation phrase unless the count, IDs, values, and proposed genre usage counts match the report you reviewed. The script pins the project ID, refuses to run when the Firestore Emulator environment variable is set, and does not deploy rules.

## Rules and tests

The accompanying `firestore.rules` permits signed-in reads of genres, moderator-only genre writes, and moderator-created books with a valid genre array. Only the existing moderator rule branch can change book genres; students' book updates remain restricted to loan counters. Genre deletion requires a zero usage count. Rules are not deployed by these steps. Run `npm test` to execute the local unit and Firestore Emulator tests before making a separate deployment decision.
