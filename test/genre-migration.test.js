import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { filterBooks, genreSlug, genresForBook } from '../genre-utils.js';
import { buildGenreMigrationPlan } from '../scripts/genre-migration-plan.mjs';

describe('multi-genre catalog behavior', () => {
  const books = [
    { id: 'one', title: 'Dragon Flight', author: 'A. Author', genre: 'Fantasy' },
    { id: 'two', title: 'Sea Voyage', author: 'B. Author', genres: ['Fantasy', 'Adventure'] },
    { id: 'three', title: 'Quiet Study', author: 'C. Author', genres: ['Romance'], availableNow: 0 }
  ];

  it('normalizes genre IDs and supports legacy single-genre records', () => {
    assert.equal(genreSlug('  Science   Fiction '), 'science-fiction');
    assert.deepEqual(genresForBook(books[0]), ['Fantasy']);
    assert.deepEqual(genresForBook(books[1]), ['Fantasy', 'Adventure']);
  });

  it('filters a book under each assigned genre and combines genre, search, and availability', () => {
    assert.deepEqual(filterBooks(books, { genre: 'Adventure' }).map(book => book.id), ['two']);
    assert.deepEqual(filterBooks(books, { genre: 'Fantasy' }).map(book => book.id), ['one', 'two']);
    assert.deepEqual(filterBooks(books, { genre: 'Fantasy', query: 'dragon' }).map(book => book.id), ['one']);
    assert.deepEqual(filterBooks(books, { genre: 'Romance', availableOnly: true, isAvailable: book => book.availableNow > 0 }), []);
  });
});

describe('safe book genre migration plan', () => {
  it('adds one-item arrays, preserves multi-genre arrays and every existing field', () => {
    const legacy = { id: 'legacy', title: 'Old title', genre: 'Fantasy', copies: 2, stats: { year: [100] }, extra: 'keep' };
    const current = { id: 'current', title: 'Current title', genres: ['Fantasy', 'Adventure'], genre: 'Fantasy', copies: 3, marker: 42 };
    const plan = buildGenreMigrationPlan([{ id: legacy.id, data: legacy }, { id: current.id, data: current }], []);
    assert.equal(plan.issues.length, 0);
    assert.equal(plan.booksToUpdate.length, 1);
    assert.deepEqual(plan.booksToUpdate[0].genres, ['Fantasy']);
    assert.deepEqual({ ...plan.booksToUpdate[0].original, genres: plan.booksToUpdate[0].genres }, { ...legacy, genres: ['Fantasy'] });
    assert.equal(plan.preservedGenreArrays.length, 1);
    assert.deepEqual(plan.preservedGenreArrays[0].genres, ['Fantasy', 'Adventure']);
    assert.deepEqual(plan.createGenres.map(genre => [genre.id, genre.data.bookCount]), [['fantasy', 2], ['adventure', 1]]);
  });

  it('does not overwrite existing arrays or conflicting genre usage records', () => {
    const plan = buildGenreMigrationPlan([
      { id: 'already', data: { id: 'already', genres: ['Mystery', 'History'], genre: 'Old label' } },
      { id: 'bad', data: { id: 'bad', genres: [], genre: 'Fiction' } }
    ], [{ id: 'mystery', data: { id: 'mystery', name: 'Mystery', bookCount: 2 } }]);
    assert.equal(plan.booksToUpdate.length, 0);
    assert.equal(plan.preservedGenreArrays.length, 1);
    assert.deepEqual(plan.preservedGenreArrays[0].genres, ['Mystery', 'History']);
    assert.ok(plan.issues.some(issue => issue.id === 'bad'));
    assert.ok(plan.issues.some(issue => issue.id === 'mystery' && issue.reason.includes('bookCount')));
  });

  it('blocks a noncanonical existing genre document instead of proposing a duplicate slug', () => {
    const plan = buildGenreMigrationPlan(
      [{ id: 'book', data: { id: 'book', genre: 'Science fiction' } }],
      [{ id: 'Science Fiction', data: { id: 'Science Fiction', name: 'Science fiction', bookCount: 1 } }]
    );
    assert.equal(plan.createGenres.length, 0);
    assert.ok(plan.issues.some(issue => issue.reason.includes('normalized slug')));
  });
});
