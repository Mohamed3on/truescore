import * as z from 'zod/mini';

// The viewer's Goodreads library as the extension sends it to the server, for the MCP
// server's picks (see goodreads-picks.ts); its own module, so the server reads it alone.

const STATUSES = ['read', 'to-read', 'reading', 'dnf', 'other'] as const;

export const GR_LIBRARY = z.object({
  user: z.string().check(z.regex(/^\d+$/)),
  books: z.array(z.object({
    id: z.string(),
    /** Its title and author (libraryKey), for a shelf row that lists another edition of it. */
    key: z.string(),
    status: z.nullable(z.enum(STATUSES)),
    myRating: z.number(),
  })),
});

export type GrLibrary = z.infer<typeof GR_LIBRARY>;
