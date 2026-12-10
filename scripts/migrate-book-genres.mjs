import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { applicationDefault, deleteApp, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { buildGenreMigrationPlan } from './genre-migration-plan.mjs';

const PROJECT_ID = 'v2libra-65072';

async function readPlan(db) {
  const [books, genres] = await Promise.all([
    db.collection('books').get(),
    db.collection('genres').get()
  ]);
  return buildGenreMigrationPlan(
    books.docs.map(snapshot => ({ id: snapshot.id, data: snapshot.data() })),
    genres.docs.map(snapshot => ({ id: snapshot.id, data: snapshot.data() }))
  );
}

function outputPlan(plan, heading) {
  console.log(`\n${heading}`);
  console.log(`Firebase project: ${PROJECT_ID}`);
  console.log(`Book documents inspected: ${plan.totalBooks}`);
  console.log(`Book documents to receive a genres array: ${plan.booksToUpdate.length}`);
  console.log(`Books with existing genres arrays preserved unchanged by the migration: ${plan.preservedGenreArrays.length}`);
  console.log(`New genre documents to create: ${plan.createGenres.length}`);
  console.log(`Existing matching genre documents that would be kept: ${plan.existingGenreIds.length}`);
  console.log(`Inconsistent or conflicting records: ${plan.issues.length}`);
  if (plan.booksToUpdate.length) {
    console.log('\nBook changes (only genres is added; old genre and all other fields remain):');
    console.table(plan.booksToUpdate.map(book => ({ id: book.id, oldGenre: book.original.genre, genres: JSON.stringify(book.genres) })));
  }
  if (plan.preservedGenreArrays.length) {
    console.log(`\nPreserved existing genres arrays: ${plan.preservedGenreArrays.map(book => book.id).join(', ')}`);
  }
  if (plan.createGenres.length) {
    console.log('\nGenre documents to create (deterministic IDs and assignment counts):');
    console.table(plan.createGenres.map(genre => ({ id: genre.id, name: genre.data.name, bookCount: genre.data.bookCount })));
  }
  if (plan.existingGenreIds.length) console.log(`Existing genre documents kept: ${plan.existingGenreIds.join(', ')}`);
  if (plan.issues.length) console.log('\nReview required:\n' + JSON.stringify(plan.issues, null, 2));
}

function blocked(plan) {
  return plan.issues.length > 0 || plan.booksToUpdate.length + plan.createGenres.length > 500;
}

async function confirm(plan) {
  if (!stdin.isTTY || !stdout.isTTY) throw new Error('Apply mode requires an interactive terminal confirmation.');
  const phrase = `MIGRATE ${plan.booksToUpdate.length} BOOKS AND CREATE ${plan.createGenres.length} GENRES`;
  const readline = createInterface({ input: stdin, output: stdout });
  try { return (await readline.question(`Type ${phrase} to continue: `)).trim() === phrase; }
  finally { readline.close(); }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length > 1 || args.some(arg => !['--dry-run', '--apply'].includes(arg))) {
    throw new Error('Use no arguments or --dry-run for a read-only report; pass only --apply to request the guarded migration.');
  }
  if (args.includes('--dry-run') && args.includes('--apply')) throw new Error('Choose either --dry-run or --apply, not both.');
  const apply = args.includes('--apply');
  if (process.env.FIRESTORE_EMULATOR_HOST) throw new Error('FIRESTORE_EMULATOR_HOST is set. Unset it before targeting the pinned live project.');

  const app = initializeApp({ credential: applicationDefault(), projectId: PROJECT_ID }, `book-genre-migration-${process.pid}`);
  try {
    const db = getFirestore(app);
    const first = await readPlan(db);
    outputPlan(first, apply ? 'BOOK GENRE MIGRATION PREFLIGHT' : 'BOOK GENRE MIGRATION DRY RUN — READ ONLY');
    if (!apply) {
      console.log('\nNo Firestore documents were written. Review the report before considering --apply.');
      return;
    }
    if (blocked(first)) {
      console.error('\nABORTED: conflicts, inconsistencies, or the Firestore batch limit must be resolved before migration.');
      process.exitCode = 1;
      return;
    }

    console.log(`\nExact write plan: update ${first.booksToUpdate.length} book documents; create ${first.createGenres.length} genre documents.`);
    if (!await confirm(first)) { console.log('Migration cancelled. No documents were written.'); return; }

    const finalPlan = await readPlan(db);
    outputPlan(finalPlan, 'FINAL READ-ONLY RECHECK');
    if (blocked(finalPlan) || !isDeepStrictEqual(first, finalPlan)) {
      console.error('\nABORTED: Firestore changed after the first preflight or the final check found an issue. No writes were attempted.');
      process.exitCode = 1;
      return;
    }

    const batch = db.batch();
    for (const book of finalPlan.booksToUpdate) batch.update(db.collection('books').doc(book.id), { genres: book.genres });
    for (const genre of finalPlan.createGenres) batch.create(db.collection('genres').doc(genre.id), genre.data);
    console.log(`\nApplying ${finalPlan.booksToUpdate.length + finalPlan.createGenres.length} writes atomically; no existing genre arrays or genre documents will be overwritten.`);
    try {
      await batch.commit();
    } catch (error) {
      console.error(`\nMIGRATION FAILED (atomic batch): ${error.message}`);
      console.log('Successful updates: 0');
      console.log(`Skipped existing genres: ${finalPlan.existingGenreIds.length}${finalPlan.existingGenreIds.length ? ` (${finalPlan.existingGenreIds.join(', ')})` : ''}`);
      console.log(`Failed book updates: ${finalPlan.booksToUpdate.length}`);
      console.log(`Failed genre creates: ${finalPlan.createGenres.length}`);
      process.exitCode = 1;
      return;
    }

    const bookRefs = finalPlan.booksToUpdate.map(book => db.collection('books').doc(book.id));
    const genreRefs = finalPlan.createGenres.map(genre => db.collection('genres').doc(genre.id));
    let verifiedBooks = [], verifiedGenres = [];
    try {
      [verifiedBooks, verifiedGenres] = await Promise.all([
        bookRefs.length ? db.getAll(...bookRefs) : Promise.resolve([]),
        genreRefs.length ? db.getAll(...genreRefs) : Promise.resolve([])
      ]);
    } catch (error) {
      console.error(`\nMIGRATION COMMITTED, BUT VERIFICATION READ FAILED: ${error.message}`);
      console.log(`Committed book updates: ${bookRefs.length}; verified book updates: 0; created genre documents: ${genreRefs.length}; verified genre documents: 0.`);
      process.exitCode = 1;
      return;
    }

    const failedBooks = [];
    finalPlan.booksToUpdate.forEach((book,index)=>{
      const expected={...book.original,genres:book.genres};
      if(!verifiedBooks[index].exists||!isDeepStrictEqual(verifiedBooks[index].data(),expected))failedBooks.push(book.id);
    });
    const failedGenres=[];
    finalPlan.createGenres.forEach((genre,index)=>{
      if(!verifiedGenres[index].exists||!isDeepStrictEqual(verifiedGenres[index].data(),genre.data))failedGenres.push(genre.id);
    });
    console.log('\nMIGRATION RESULTS');
    console.log(`Book documents updated and verified: ${finalPlan.booksToUpdate.length-failedBooks.length}/${finalPlan.booksToUpdate.length}`);
    console.log(`Existing book genres arrays preserved: ${finalPlan.preservedGenreArrays.length}`);
    console.log(`New genre documents created and verified: ${finalPlan.createGenres.length-failedGenres.length}/${finalPlan.createGenres.length}`);
    console.log(`Existing matching genre documents skipped: ${finalPlan.existingGenreIds.length}`);
    console.log(`Verification failures: ${failedBooks.length+failedGenres.length}`);
    if(failedBooks.length)console.log(`Book IDs requiring review: ${failedBooks.join(', ')}`);
    if(failedGenres.length)console.log(`Genre IDs requiring review: ${failedGenres.join(', ')}`);
    if(failedBooks.length||failedGenres.length)process.exitCode=1;
  } finally {
    await deleteApp(app);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(`Genre migration stopped: ${error.message}`); process.exitCode = 1; });
}
