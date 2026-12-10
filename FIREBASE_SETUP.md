# Firebase setup for v3Libra

## New Firebase project

The website and owner tools target `v2libra-65072`. In Firebase Console, enable **Email/Password** authentication, create the **(default)** Firestore database in production mode, and add `localhost` for local testing and `zanyeyy.github.io` for GitHub Pages under **Authentication → Settings → Authorized domains**. Members register with a reachable email address and open the Firebase verification link before accessing the library. They then use normal email/password sign-in. Existing members with reachable but unverified email addresses can request a link on their next sign-in. Keep existing Firebase UIDs when moving username-only members to real email addresses. Moderator access remains role-based, including existing administrator accounts with internal aliases.

Run these commands from the repository root on a computer with Node.js, Java for testing, and the Google Cloud CLI for Application Default Credentials:

```powershell
npm ci
npm test
npx firebase login
npx firebase deploy --only firestore:rules --project v2libra-65072
gcloud auth application-default login
npm run catalog:import
```

Confirm the dry run targets `v2libra-65072` and reports 28 eligible books, zero existing target IDs, and zero issues. Run `npm run catalog:import -- --apply` and enter `IMPORT 28 BOOKS`. The importer verifies each stored record. Run `npm run genre:migration` to preview the genre changes, then `npm run genre:migration -- --apply`. Confirm the displayed plan for 28 books and five genres.

For GitHub Pages, select **Settings → Pages → Deploy from a branch**, choose **main** and **/(root)**, and save. The project uses relative paths and ships a `.nojekyll` file for static publishing. Open https://zanyeyy.github.io/v3Libra/ once the Pages deployment completes.

Run a demo member through the required terms, registration and email verification, password reset, and tutorial. Confirm all 28 books display with working covers and genre filters. Reserve and cancel a book and a seat, review the credit page, and check moderator access with an account provisioned in the new project.

Deploy the included Firestore rules together with the updated GitHub Pages frontend so both enforce verification for members. Firebase sends the verification emails directly. This setup uses no Cloud Functions or external email provider.

## Promote an existing student to moderator

Public registration is student-only. The moderator sign-in tab is for logging into an already provisioned account; it does not create moderator accounts. The registration handler also guards against a non-student registration state, and Firestore rules require a newly self-created profile to have `role: 'student'`. Profile updates and deletes are denied to all website clients, including moderators.

Prefer promoting an existing registered student from a trusted owner-controlled computer using the local Admin SDK CLI. Admin SDK operations bypass Firestore rules, so the script must only be run by the system owner (or a specifically authorized operator). Never add an HTTP provisioning endpoint or import this script into the website.

1. Install the project's development tools from this folder with `npm ci` (Node.js is needed only for this administrative/test workflow, not for the hosted website).
2. Sign in with Application Default Credentials for the Google account that owns/administers project `v2libra-65072`:

   ```powershell
   gcloud auth application-default login
   ```

   The ADC identity must have permission to create Firebase Authentication users and read/write the required Firestore documents in this project. Use least privilege and do not share that identity. Do not create or commit a service-account key. For a managed server environment, use its workload identity/ADC mechanism instead.
3. Start with a no-write preflight. The default mode prompts for the existing username, resolves the Firebase Authentication account from the legacy alias or username index, and verifies that the Auth account, `profiles/{UID}`, `members/{UID}`, and `usernames/{username}` all exist and agree. It also confirms the profile is still a student and the account is enabled.

   ```powershell
   npm run moderator:provision
   ```

   The tool prints the matched UID and planned change. Default mode creates or changes nothing.
4. Review the preflight, then explicitly apply:

   ```powershell
   npm run moderator:provision -- --apply
   ```

   Enter the same username, review the target UID, and type the exact `PROMOTE <username> TO MODERATOR` phrase displayed by the tool. Immediately before applying, the script rechecks the Auth email and all three Firestore records in a transaction. It updates only `profiles/{UID}.role` from `student` to `moderator`; it does not change the Auth account, password, username, profile's other fields, member data, or username index. Any mismatch or concurrent role change aborts.
5. The existing account keeps its password and signs in through **Admin sign in** with the same email or legacy username and password. Legacy usernames map to `username@libratech-b27e.firebaseapp.com`.

The previous new-account provisioning path remains available only when deliberately requested with `npm run moderator:provision -- --create` (dry run) and `npm run moderator:provision -- --create --apply` (writes after the same explicit confirmation). For an existing registered account, do not use `--create`.

The Admin SDK connects to project `v2libra-65072`. The existing role field is stored in `profiles/{UID}.role`; website rules deny every profile update, so neither students nor moderators can assign roles. This app currently supports exactly `student` and `moderator`: its sign-in code rejects other values, its navigation is keyed to those two roles, and Firestore `isModerator()` grants privileged actions only when the role is exactly `moderator`. A separate `systemOwner` application role is therefore not supported by this implementation. Keep system-owner authority in Google Cloud IAM/ADC, outside student and moderator profiles. Do not create a `systemOwner` profile unless the role model and every UI/rules permission check are deliberately redesigned and tested.

The new-account path creates `{uid, memberId, name, username, role: 'moderator', seatLockKey}` in the profile, `{id, name, credit: 75}` in the member document, and `{uid}` in the username index; it generates a random `seatLockKey`. The existing-account promotion path changes only `role` on a verified student profile. Existing accounts and unrelated Firestore data are never recreated or overwritten.

The CLI refuses to run when emulator environment variables are set, preventing accidental confusion between its owner workflow and emulator tests. The test suite exercises the same provisioning core against the Auth and Firestore emulators only.

Profiles created by an earlier build must also receive a unique `seatLockKey` before their owners can make seat reservations. Generate a random UUID for each profile; do not reuse a student's key. Profile updates are denied to website clients, so use the trusted Firebase Console/Admin surface for this one-time setup.

## Current stage boundary

The Stage 2 app reads and writes Firestore collections. It does not copy any `slb2_data`, `slb2_accounts`, or `slb2_session` value. The original browser data remains untouched. For a fresh Firestore database, use the sample catalog steps above.

The project still has one localStorage source implementation so Stage 3 can read the old browser's data. The new Firebase app does not use or update it. Never copy the old `accounts` object because it may contain passwords.

## Migration security boundary

The current Firestore rules are for normal website traffic. They deliberately prevent a moderator browser from importing arbitrary legacy-ID member, booking, or loan documents, and they deny all client access to `migrationReceipts`. Keep those restrictions. Do not add a client-side migration bypass or open rules temporarily.

The safe migration path is a one-time trusted Admin SDK tool, run only after you approve the finished integration. Export `slb2_data` from each browser that has legacy data; exclude `slb2_accounts` and `slb2_session` entirely. Run a preflight that validates IDs/references and reports conflicts before writing. Write only missing documents using create-only semantics, preserve their original IDs, and never merge into an existing document. Admin SDK bypasses Firestore rules by design, so protect it as an administrator credential: use Google Application Default Credentials (ADC) for the operator's account or an IAM service identity with only the required Firestore permissions, keep credential material outside this project and Git, and revoke temporary access afterward. Never download/commit a service-account JSON key as part of the website.

The importer must set each book's `activeLoanCount` to its number of reserved loans and `availableNow` to `copies - activeLoanCount`. Create `copyLocks/{bookId}_{copyNumber}` and matching `copyLockId` fields for active loans. For active seat records (`booked` and `attended`), map each verified user UID to the profile's `seatLockKey`, add it as `studentKey`, generate deterministic `{date}_{bucketStartMinute}` IDs in `lockIds`, and aggregate occupied slices by bucket. Each `seatLocks` document needs `id`, `date`, integer `bucket`, `seats0`/`seats1` maps (seat code to booking ID), `students0`/`students1` maps (`studentKey` to booking ID), and `lastMutation` (`bookingId`, `seat`, `studentKey`, `action: 'reserve'`). Aggregate shared bucket docs once; if a destination ID already exists, report a conflict without changing it. For each active booking, also create `seatLockManifests/{bookingId}` with exactly `{id: bookingId, bookingId}` only after preflight confirms every lock exists in the import plan and carries that booking's reserve marker. The rules require the manifest on booking creation and validate all lock markers from the manifest. On cancellation/no-show, update every lock's marker to the same shape with `action: 'release'` while clearing both occupancy maps; attendance retains reserve markers and occupancy. The migration preflight must reject overlapping reservations for one seat or one student and any existing document, lock, or manifest ID conflict. See `FIREBASE_STAGES.md` for the full format and checks.

The current legacy data uses usernames as record owners, while the app/rules use Firebase UIDs. A reviewed username-to-UID mapping or verified claim workflow and corresponding migration preparation are required before imported personal records can be shown to students. No migration tool has been run and no Firebase project has been changed.

The transaction/rules design now uses only deterministic document reads. Seat locks serialize both seat occupancy and each student's 15-minute slices using opaque profile keys; `books.activeLoanCount` serializes borrowing against moderator deletion. These behaviors still need Firebase Emulator/live tests, including concurrent attempts, before publishing rules.

## Multiple-genre catalog upgrade

Books now support `genres: ["Fantasy", "Adventure"]`. The app keeps reading legacy `genre` values until the separately reviewed migration is applied. The `genres/{slug}` collection stores `{id, name, bookCount}`; `bookCount` is maintained transactionally to prevent deletion while books are assigned. Authenticated users may read this catalog; only moderators may manage it or change book genres. Review [GENRE_MIGRATION.md](GENRE_MIGRATION.md) for dry-run and apply steps. After reviewing the rules and passing emulator tests, publish `firestore.rules` yourself when ready; no rule deployment is performed by these instructions.
