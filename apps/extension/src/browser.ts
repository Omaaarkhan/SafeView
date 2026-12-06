// Firefox supplies Promise-based WebExtension methods on `browser`.
export const extension = (globalThis as typeof globalThis & { browser?: typeof chrome }).browser ?? globalThis.chrome;
