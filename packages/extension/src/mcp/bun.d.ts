// The two Bun modules the MCP worker uses (it runs on the server, under Bun). Only these:
// Bun's own types would retype fetch and the other globals the extension's code uses as a browser's.
declare module 'bun:sqlite' {
  interface Statement<R, P extends unknown[]> {
    get: (...params: P) => R | null;
    all: (...params: P) => R[];
    run: (...params: P) => void;
  }

  export class Database {
    constructor(path: string, options?: { create?: boolean });
    run(sql: string): void;
    query<R, P extends unknown[]>(sql: string): Statement<R, P>;
  }
}

declare module 'bun:jsc' {
  // What chrome.storage holds: anything structured clone copies.
  type Cloneable = Parameters<typeof structuredClone>[0];

  export function serialize(value: Cloneable, options?: { binaryType?: 'nodebuffer' }): Uint8Array;
  export function deserialize(value: Uint8Array): Cloneable;
}
