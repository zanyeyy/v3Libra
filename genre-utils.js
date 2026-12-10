export function normalizeGenreName(value) {
  return String(value ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ');
}

export function genreSlug(value) {
  return normalizeGenreName(value)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function genresForBook(book) {
  const source = Array.isArray(book?.genres)
    ? book.genres
    : typeof book?.genre === 'string' ? [book.genre] : [];
  const seen = new Set();
  return source.map(normalizeGenreName).filter(name => {
    const slug = genreSlug(name);
    if (!name || !slug || seen.has(slug)) return false;
    seen.add(slug);
    return true;
  });
}

export function filterBooks(books, { query = '', genre = '', availableOnly = false, isAvailable = () => true } = {}) {
  const term = String(query).trim().toLocaleLowerCase();
  const wantedGenre = genreSlug(genre);
  return books.filter(book => {
    if (term) {
      const searchable = [book.title, book.author, ...genresForBook(book)].join(' ').toLocaleLowerCase();
      if (!searchable.includes(term)) return false;
    }
    if (wantedGenre && !genresForBook(book).some(name => genreSlug(name) === wantedGenre)) return false;
    if (availableOnly && !isAvailable(book)) return false;
    return true;
  });
}
