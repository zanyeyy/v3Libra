import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applicationDefault, deleteApp, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { inspectCatalog, PROJECT_ID, PROJECT_ROOT, readSeedBooks } from './catalog-migration-common.mjs';

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 1 || args[0] !== '--dry-run') {
    throw new Error('This script is read-only and supports only: npm run catalog:dry-run');
  }
  if (process.env.FIRESTORE_EMULATOR_HOST) {
    throw new Error('FIRESTORE_EMULATOR_HOST is set. Unset it so this report reads the specified live project.');
  }

  const app = initializeApp({ credential: applicationDefault(), projectId: PROJECT_ID }, `catalog-dry-run-${process.pid}`);
  try {
    const plan = await inspectCatalog(getFirestore(app));
    const existingIds = [...plan.existingBooks.keys()];
    console.log('CATALOG MIGRATION DRY RUN — READ ONLY; NO FIRESTORE WRITES PERFORMED');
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
    console.log('\nNo write operation is implemented in this script.');
  } finally {
    await deleteApp(app);
  }
}

export { readSeedBooks };

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(`Catalog dry-run failed: ${error.message}`);
    process.exitCode = 1;
  });
}
