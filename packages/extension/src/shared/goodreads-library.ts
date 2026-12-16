import * as z from 'zod/mini';

// The viewer's Goodreads library as the extension sends it to the server, for the MCP
// server's picks (see goodreads-picks.ts); its own module, so the server reads it alone.

// The extension reads at most 50 pages of 100; an empty one is a page misread, never sent.
const LIBRARY_MAX = 5000;

const STATUSES = ['read', 'to-read', 'reading', 'dnf', 'other'] as const;

export const GR_LIBRARY = z.object({
  user: z.string().check(z.regex(/^\d+$/)),
  books: z.array(z.object({
    id: z.string(),
    /** Its title and author (libraryKey), for a shelf row that lists another edition of it. */
    key: z.string(),
    status: z.nullable(z.enum(STATUSES)),
    myRating: z.number(),
  })).check(z.minLength(1), z.maxLength(LIBRARY_MAX)),
});

export type GrLibrary = z.infer<typeof GR_LIBRARY>;
