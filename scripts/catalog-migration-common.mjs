import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

export const PROJECT_ID = 'v2libra-65072';
export const EXPECTED_SAMPLE_BOOKS = 28;
const MAX_IN_QUERY_IDS = 30;
export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function hash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 10000) / 10000;
}

function genDist(key, count) {
  const weights = Array.from({ length: count }, (_, i) => 10 + hash(key + i) * 30);
  const total = weights.reduce((sum, value) => sum + value, 0);
  const result = weights.map(value => Math.round((value / total) * 100));
  result[0] += 100 - result.reduce((sum, value) => sum + value, 0);
  return result;
}

// Mirrors index.html's genStats() to preserve the sample stats field.
function genStats(id) {
  return {
    year: genDist(`${id}y`, 5),
    college: genDist(`${id}c`, 5),
    ontime: 80 + Math.round(hash(`${id}o`) * 18),
    avgDays: 4 + Math.round(hash(`${id}d`) * 4),
    inLib: 20 + Math.round(hash(`${id}l`) * 40),
    peak: ['Morning', 'Afternoon', 'Evening'][Math.floor(hash(`${id}p`) * 3)]
  };
}

export function readSeedBooks(source) {
  const seedStart = source.indexOf('function seed(){');
  const booksStart = source.indexOf('const books = [', seedStart);
  const membersStart = source.indexOf('const members = [', booksStart);
  const arrayStart = source.indexOf('[', booksStart);
  const arrayEnd = source.lastIndexOf('];', membersStart);
  if (seedStart < 0 || booksStart < 0 || membersStart < 0 || arrayStart < 0 || arrayEnd < arrayStart) {
    throw new Error('Could not locate the books array inside seed() in index.html.');
  }

  const expression = source.slice(arrayStart, arrayEnd + 1);
  const books = vm.runInNewContext(`(${expression})`, { genStats }, {
    timeout: 1000,
    contextCodeGeneration: { strings: false, wasm: false }
  });
  if (!Array.isArray(books)) throw new Error('The seed books value is not an array.');
  return books;
}

function validateBook(book) {
  const issues = [];
  if (!book || typeof book !== 'object' || Array.isArray(book)) return ['record is not an object'];
  for (const field of ['id', 'title', 'author', 'genre', 'year', 'shelf', 'desc']) {
    if (typeof book[field] !== 'string' || !book[field].trim()) issues.push(`missing/invalid ${field}`);
  }
  for (const field of ['n', 'copies', 'out', 'loans']) {
    if (!Number.isInteger(book[field]) || book[field] < 0) issues.push(`missing/invalid ${field}`);
  }
  if (Number.isInteger(book.copies) && book.copies < 1) issues.push('copies must be at least 1');
  if (book.stats === null || typeof book.stats !== 'object' || Array.isArray(book.stats)) issues.push('missing/invalid stats');
  if (Number.isInteger(book.n) && !existsSync(path.join(PROJECT_ROOT, `book${book.n}.png`))) {
    issues.push(`cover image book${book.n}.png is missing`);
  }
  return issues;
}

function chunk(items, size) {
  const groups = [];
  for (let i = 0; i < items.length; i += size) groups.push(items.slice(i, i + size));
  return groups;
}

async function readRelatedRecords(db, bookIds) {
  const loanSnapshots = [];
  const lockSnapshots = [];
  for (const ids of chunk(bookIds, MAX_IN_QUERY_IDS)) {
    const [loans, locks] = await Promise.all([
      db.collection('loans').where('bookId', 'in', ids).get(),
      db.collection('copyLocks').where('bookId', 'in', ids).get()
    ]);
    loanSnapshots.push(...loans.docs);
    lockSnapshots.push(...locks.docs);
  }
  return {
    loans: loanSnapshots.map(snapshot => ({ id: snapshot.id, data: snapshot.data() })),
    locks: lockSnapshots.map(snapshot => ({ id: snapshot.id, data: snapshot.data() }))
  };
}

function inspectLoanReferences(bookId, copies, loans, locks) {
  const issues = [];
  const loansForBook = loans.filter(item => item.data.bookId === bookId);
  const activeLoans = loansForBook.filter(item => item.data.status === 'reserved');
  const locksForBook = locks.filter(item => item.data.bookId === bookId);
  const loansByDocumentId = new Map(loansForBook.map(item => [item.id, item]));
  const copyNumbers = new Map();

  for (const loan of activeLoans) {
    const matching = locksForBook.filter(lock => lock.id === loan.data.copyLockId
      && lock.data.loanId === loan.id
      && lock.data.bookId === bookId);
    if (typeof loan.data.copyLockId !== 'string' || matching.length !== 1) {
      issues.push(`active loan ${loan.id} has a missing or mismatched copy lock`);
    }
    const copyNumber = matching[0]?.data.copyNumber;
    if (!Number.isInteger(copyNumber) || copyNumber < 1 || copyNumber > copies) {
      issues.push(`active loan ${loan.id} has an invalid copy number`);
    } else {
      copyNumbers.set(copyNumber, (copyNumbers.get(copyNumber) || 0) + 1);
    }
  }
  for (const [copyNumber, count] of copyNumbers) {
    if (count > 1) issues.push(`copy ${copyNumber} is assigned to more than one active loan`);
  }
  for (const lock of locksForBook) {
    const loan = loansByDocumentId.get(lock.data.loanId);
    if (!loan || loan.data.status !== 'reserved' || loan.data.copyLockId !== lock.id) {
      issues.push(`copy lock ${lock.id} has no matching active loan`);
    }
  }
  if (loansForBook.length) {
    const otherStatuses = loansForBook.length - activeLoans.length;
    const references = loansForBook.map(loan => `${loan.id} (status=${loan.data.status ?? 'missing'})`).join(', ');
    issues.push(`${activeLoans.length} active and ${otherStatuses} other loan reference(s) need review: ${references}`);
  }
  if (locksForBook.length && !issues.some(issue => issue.includes('copy lock'))) {
    issues.push(`${locksForBook.length} existing copy lock(s) need review: ${locksForBook.map(lock => lock.id).join(', ')}`);
  }
  return { activeLoans, issues: [...new Set(issues)] };
}

export async function inspectCatalog(db) {
  const sourcePath = path.join(PROJECT_ROOT, 'index.html');
  const seedBooks = readSeedBooks(await readFile(sourcePath, 'utf8'));
  const sourceIds = seedBooks.map(book => book?.id).filter(id => typeof id === 'string');
  const idCounts = new Map();
  for (const id of sourceIds) idCounts.set(id, (idCounts.get(id) || 0) + 1);
  const validUniqueBooks = seedBooks.filter(book => typeof book?.id === 'string' && idCounts.get(book.id) === 1);

  const bookRefs = validUniqueBooks.map(book => db.collection('books').doc(book.id));
  const snapshots = bookRefs.length ? await db.getAll(...bookRefs) : [];
  const existingBooks = new Map(snapshots.filter(snapshot => snapshot.exists)
    .map(snapshot => [snapshot.id, snapshot.data()]));
  const related = await readRelatedRecords(db, validUniqueBooks.map(book => book.id));

  const rows = [];
  const sourceIssues = [];
  const manualReviews = [];
  const eligibleBooks = [];
  for (const book of seedBooks) {
    const id = book?.id;
    const issues = validateBook(book);
    if (typeof id !== 'string' || idCounts.get(id) > 1) issues.push('missing or duplicate source document ID');
    const referenceInfo = typeof id === 'string'
      ? inspectLoanReferences(id, book?.copies, related.loans, related.locks)
      : { activeLoans: [], issues: [] };
    const activeLoanCount = referenceInfo.activeLoans.length;
    const availableNow = Number.isInteger(book?.copies) ? book.copies - activeLoanCount : null;
    if (availableNow !== null && availableNow < 0) referenceInfo.issues.push('active loan count exceeds copies');

    const existing = typeof id === 'string' ? existingBooks.get(id) : undefined;
    if (existing && (!Number.isInteger(existing.activeLoanCount)
      || existing.activeLoanCount !== activeLoanCount
      || !Number.isInteger(existing.availableNow)
      || existing.availableNow !== existing.copies - existing.activeLoanCount)) {
      referenceInfo.issues.push('existing book counters do not match active loans');
    }
    if (issues.length) sourceIssues.push({ id: id ?? '(missing id)', issues });
    if (referenceInfo.issues.length) manualReviews.push({ id: id ?? '(missing id)', issues: referenceInfo.issues });

    const eligible = !existing && issues.length === 0 && referenceInfo.issues.length === 0;
    const status = id && idCounts.get(id) > 1
      ? 'REVIEW — DUPLICATE SOURCE ID'
      : eligible ? 'ELIGIBLE' : existing ? 'SKIP — EXISTS' : 'REVIEW — NOT ELIGIBLE';
    rows.push({ id: id ?? '(missing id)', n: book?.n ?? '', status, activeLoanCount, availableNow });
    if (eligible) eligibleBooks.push({ ...book, activeLoanCount, availableNow });
  }

  return {
    sourcePath,
    seedBooks,
    rows,
    sourceIssues,
    manualReviews,
    existingBooks,
    loans: related.loans,
    locks: related.locks,
    eligibleBooks
  };
}
