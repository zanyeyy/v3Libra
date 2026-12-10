# Firestore Emulator rules tests

These tests exercise the current `firestore.rules` against local Firebase Auth and Firestore Emulators. They use the reserved demo project ID `demo-smart-library-emulator`; they do not use the live project ID, credentials, or project configuration. No data is imported or migrated.

The test dependencies are in `devDependencies` only. The website remains a static page using Firebase CDN imports; no frontend build step is added.

## Prerequisites

Install Node.js with npm and a Java JDK 21 or later. The current Firebase CLI emulator requires Java 21+. Check both tools in a new PowerShell window:

```powershell
node --version
npm --version
java -version
```

For current Windows installers, use the [official Node.js download page](https://nodejs.org/en/download) and [Eclipse Temurin JDK downloads](https://adoptium.net/temurin/releases/?version=21). No Firebase login is needed for this demo-project emulator run.

## Run the suite

Open PowerShell in the project root (the folder containing `package.json`) and run:

```powershell
npm install
npm test
```

`npm install` installs only the test/CLI packages and creates `package-lock.json`. `npm test` runs the Node unit tests, then invokes `firebase emulators:exec` for Auth and Firestore, loads the local `firestore.rules`, runs the rule test file, and stops the emulators afterward. The rule tests clear the known test collections through a security-rules-disabled emulator context, avoiding dependency on the emulator's REST clear endpoint. The first run may download emulator binaries. The project ID is hard-coded to `demo-smart-library-emulator` in the test script and `.firebaserc` to avoid accidentally targeting the live Firebase project.

You can also run the emulator manually in one PowerShell window:

```powershell
npx firebase emulators:start --project demo-smart-library-emulator --only auth,firestore
```

Then, from the project root in another PowerShell window, run the test file:

```powershell
node --test test/firestore.rules.test.js
```

## Coverage

`test/firestore.rules.test.js` covers Firebase Auth Emulator student registration plus profile creation, Firestore self-registration/profile permissions, attempts to promote a student, isolation of another student's member/booking/loan/history records, borrow/return copy-lock and inventory transitions, one-copy concurrent borrowing, overlapping seat bookings by one student, same-seat contention between students, concurrent seat races, cancel/attendance/no-show lock behavior, moderator deletion of an actively borrowed book, genre read/write permissions, one- and multi-genre book validation, student denial of genre assignment, and deletion protection for genres with nonzero `bookCount`. `test/genre-migration.test.js` covers multi-genre filtering/search combinations and the dry-run migration plan's field preservation and no-overwrite behavior.

The test file mirrors the frontend's multi-document transaction shapes. It does not execute or automate the visual HTML interface; normal browser checks are still required after Firebase setup.

## Current validation status

Run `npm test` from the project root before publishing changed rules. The test command explicitly selects the reserved `demo-smart-library-emulator` project, while `.firebaserc` is the default target for Firebase CLI commands outside this test script. These tests do not deploy rules or access the live project. Report the full failing test output before changing rules if any assertions fail.
