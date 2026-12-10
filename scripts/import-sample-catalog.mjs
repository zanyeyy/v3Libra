import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { applicationDefault, deleteApp, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import {
  EXPECTED_SAMPLE_BOOKS,
  inspectCatalog,
  PROJECT_ID,
  PROJECT_ROOT
} from './catalog-migration-common.mjs';

function describePlan(plan, title) {
  const existingIds = [...plan.existingBooks.keys()];
  console.log(`\n${title}`);
  console.log(`Project: ${PROJECT_ID}`);
  console.log(`Source: ${path.relative(PROJECT_ROOT, plan.sourcePath)}`);
  console.log(`Total sample books found: ${plan.seedBooks.length}`);
  console.log(`Eligible for create-only import: ${plan.eligibleBooks.length}`);
  console.log(`Existing book documents that would be skipped: ${existingIds.length}`);
  console.log(`Source records with missing/inconsistent data: ${plan.sourceIssues.length}`);
  console.log(`Records/references requiring manual review: ${plan.manualReviews.length}`);
  console.log('\nPer-book proposed fields (based on reserved Firestore loans):');
  console.table(plan.rows);
  if (existingIds.length) console.log(`Existing IDs to skip: ${existingIds.join(', ')}`);
  if (plan.sourceIssues.length) console.log('\nSource data issues:\n' + JSON.stringify(plan.sourceIssues, null, 2));
  if (plan.manualReviews.length) console.log('\nManual review:\n' + JSON.stringify(plan.manualReviews, null, 2));
}

function hasBlockers(plan) {
  return plan.seedBooks.length !== EXPECTED_SAMPLE_BOOKS
    || plan.eligibleBooks.length !== EXPECTED_SAMPLE_BOOKS
    || plan.existingBooks.size > 0
    || plan.sourceIssues.length > 0
    || plan.manualReviews.length > 0;
}

function sameImportPlan(before, after) {
  return isDeepStrictEqual(before.eligibleBooks, after.eligibleBooks)
    && isDeepStrictEqual([...before.existingBooks.keys()].sort(), [...after.existingBooks.keys()].sort())
    && isDeepStrictEqual(before.sourceIssues, after.sourceIssues)
    && isDeepStrictEqual(before.manualReviews, after.manualReviews);
}

async function confirmImport(expectedCount) {
  if (!stdin.isTTY || !stdout.isTTY) {
    throw new Error('Apply mode requires an interactive terminal for the final confirmation.');
  }
  const readline = createInterface({ input: stdin, output: stdout });
  try {
    const answer = await readline.question(`Type IMPORT ${expectedCount} BOOKS to continue: `);
    return answer.trim() === `IMPORT ${expectedCount} BOOKS`;
  } finally {
    readline.close();
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.some(arg => arg !== '--apply') || args.length > 1) {
    throw new Error('Use no arguments for dry-run, or pass only --apply to enable the guarded import.');
  }
  const apply = args[0] === '--apply';
  if (process.env.FIRESTORE_EMULATOR_HOST) {
    throw new Error('FIRESTORE_EMULATOR_HOST is set. Unset it to ensure this script targets the pinned Firebase project.');
  }

  const app = initializeApp({ credential: applicationDefault(), projectId: PROJECT_ID }, `catalog-import-${process.pid}`);
  try {
    const db = getFirestore(app);
    const initialPlan = await inspectCatalog(db);
    describePlan(initialPlan, apply ? 'CATALOG IMPORT PREFLIGHT' : 'CATALOG IMPORT DRY RUN — NO WRITES');

    if (!apply) {
      console.log('\nDry-run only. No Firestore documents were written. To request the guarded import, run: npm run catalog:import -- --apply');
      return;
    }

    if (hasBlockers(initialPlan)) {
      console.error('\nABORTED: preflight differs from the approved clean state. No Firestore writes were attempted.');
      process.exitCode = 1;
      return;
    }

    console.log(`\nExact number of documents proposed for creation: ${initialPlan.eligibleBooks.length}`);
    if (!await confirmImport(initialPlan.eligibleBooks.length)) {
      console.log('Import cancelled. No Firestore documents were written.');
      return;
    }

    // Re-read books, loans, and copy locks immediately before constructing writes.
    const finalPlan = await inspectCatalog(db);
    describePlan(finalPlan, 'FINAL PREFLIGHT (RECHECKED AFTER CONFIRMATION)');
    if (hasBlockers(finalPlan) || !sameImportPlan(initialPlan, finalPlan)) {
      console.error('\nABORTED: Firestore or source data changed during confirmation, or the final preflight found an issue. No writes were attempted.');
      process.exitCode = 1;
      return;
    }

    const books = finalPlan.eligibleBooks;
    if (books.length !== EXPECTED_SAMPLE_BOOKS) {
      throw new Error(`Expected exactly ${EXPECTED_SAMPLE_BOOKS} documents; found ${books.length}.`);
    }
    console.log(`\nExact number of documents to be created now: ${books.length}`);
    console.log('Writing with one atomic Firestore batch of create-only operations to the books collection.');

    const batch = db.batch();
    for (const book of books) {
      batch.create(db.collection('books').doc(book.id), book);
    }

    try {
      await batch.commit();
    } catch (error) {
      const refs = books.map(book => db.collection('books').doc(book.id));
      const snapshots = await db.getAll(...refs);
      const skipped = snapshots.filter(snapshot => snapshot.exists).map(snapshot => snapshot.id);
      const failed = books.map(book => book.id).filter(id => !skipped.includes(id));
      console.error(`\nIMPORT FAILED (atomic batch; no writes from this batch committed): ${error.message}`);
      console.log(`Successful documents: 0`);
      console.log(`Skipped because a document now exists: ${skipped.length}${skipped.length ? ` (${skipped.join(', ')})` : ''}`);
      console.log(`Failed/not imported: ${failed.length}${failed.length ? ` (${failed.join(', ')})` : ''}`);
      process.exitCode = 1;
      return;
    }

    const refs = books.map(book => db.collection('books').doc(book.id));
    let verifiedSnapshots;
    try {
      verifiedSnapshots = await db.getAll(...refs);
    } catch (error) {
      console.error(`\nIMPORT COMMITTED, BUT POST-WRITE VERIFICATION COULD NOT COMPLETE: ${error.message}`);
      console.log(`Documents committed by the atomic batch: ${books.length}`);
      console.log('Verified successfully: 0 (verification read failed)');
      console.log('Skipped: 0');
      console.log(`Verification failures: ${books.length} (all imported IDs require manual read-only verification)`);
      process.exitCode = 1;
      return;
    }

    const verificationFailures = [];
    for (let i = 0; i < books.length; i += 1) {
      const snapshot = verifiedSnapshots[i];
      if (!snapshot.exists || !isDeepStrictEqual(snapshot.data(), books[i])) {
        verificationFailures.push(books[i].id);
      }
    }

    const verified = books.length - verificationFailures.length;
    console.log('\nIMPORT RESULTS');
    console.log(`Created and verified successfully: ${verified}`);
    console.log('Skipped: 0');
    console.log(`Verification failures: ${verificationFailures.length}${verificationFailures.length ? ` (${verificationFailures.join(', ')})` : ''}`);
    if (verificationFailures.length) process.exitCode = 1;
  } finally {
    await deleteApp(app);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(`Catalog import stopped: ${error.message}`);
    process.exitCode = 1;
  });
}
