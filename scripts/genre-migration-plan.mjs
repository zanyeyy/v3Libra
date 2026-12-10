import { genreSlug, normalizeGenreName } from '../genre-utils.js';

const validNames = value => Array.isArray(value)
  && value.length > 0
  && value.length <= 8
  && value.every(name => typeof name === 'string' && normalizeGenreName(name) && genreSlug(name));

export function buildGenreMigrationPlan(bookDocs, genreDocs) {
  const issues = [];
  const plannedBooks = [];
  const namesBySlug = new Map();
  const countsBySlug = new Map();

  for (const item of bookDocs) {
    const data = item.data;
    let genres;
    if (Object.hasOwn(data, 'genres')) {
      if (!validNames(data.genres)) {
        issues.push({ id: item.id, reason: 'Existing genres field is not a valid non-empty list; it was left unchanged.' });
        continue;
      }
      genres = data.genres;
    } else if (typeof data.genre === 'string' && normalizeGenreName(data.genre) && genreSlug(data.genre)) {
      genres = [data.genre];
    } else {
      issues.push({ id: item.id, reason: 'No usable legacy genre value or valid genres array.' });
      continue;
    }

    const uniqueSlugs = new Set();
    for (const rawName of genres) {
      const name = normalizeGenreName(rawName);
      const slug = genreSlug(name);
      if (!namesBySlug.has(slug)) namesBySlug.set(slug, name);
      uniqueSlugs.add(slug);
    }
    for (const slug of uniqueSlugs) countsBySlug.set(slug, (countsBySlug.get(slug) || 0) + 1);
    plannedBooks.push({
      id: item.id,
      original: data,
      genres,
      update: !Object.hasOwn(data, 'genres')
    });
  }

  const existingById = new Map();
  const existingBySlug = new Map();
  for (const genre of genreDocs) {
    if (existingById.has(genre.id)) issues.push({ id: genre.id, reason: 'Duplicate genre document ID.' });
    existingById.set(genre.id, genre.data);
    const slug = genreSlug(genre.data?.name);
    if (!slug || slug !== genre.id) {
      issues.push({ id: genre.id, reason: 'Existing genre document ID is not the normalized slug of its name.' });
    }
    if (slug && existingBySlug.has(slug) && existingBySlug.get(slug) !== genre.id) {
      issues.push({ id: genre.id, reason: `Another genre document already uses the same normalized slug: ${existingBySlug.get(slug)}.` });
    } else if (slug) {
      existingBySlug.set(slug, genre.id);
    }
  }

  const createGenres = [];
  const existingGenreIds = [];
  for (const [slug, name] of namesBySlug) {
    const existing = existingById.get(slug);
    const expectedCount = countsBySlug.get(slug) || 0;
    if (!existing) {
      if (existingBySlug.has(slug)) {
        existingGenreIds.push(existingBySlug.get(slug));
        continue;
      }
      createGenres.push({ id: slug, data: { id: slug, name, bookCount: expectedCount } });
      continue;
    }
    existingGenreIds.push(slug);
    if (genreSlug(existing.name) !== slug || !Number.isInteger(existing.bookCount) || existing.bookCount !== expectedCount) {
      issues.push({ id: slug, reason: `Existing genre document conflicts with source assignments or expected bookCount ${expectedCount}.` });
    }
  }

  return {
    totalBooks: bookDocs.length,
    booksToUpdate: plannedBooks.filter(book => book.update),
    preservedGenreArrays: plannedBooks.filter(book => !book.update),
    createGenres,
    existingGenreIds,
    issues
  };
}
