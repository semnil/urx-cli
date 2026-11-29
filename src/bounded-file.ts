// One local file read once, up to a byte bound (C9, F18-L-A): at most one byte
// past the bound is read, so a larger file is known to be one without reading
// it all, and nothing a file declares about its own size is trusted.

import { open } from "node:fs/promises";

/** The file's bytes, or why there are none. */
export type BoundedRead = Uint8Array | "unopened" | "unread" | "too_large";

export async function readBounded(path: string, bound: number): Promise<BoundedRead> {
  let handle;
  try {
    handle = await open(path, "r");
  } catch {
    return "unopened";
  }
  try {
    const buffer = new Uint8Array(bound + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > bound) return "too_large";
    return buffer.slice(0, length);
  } catch {
    return "unread";
  } finally {
    await handle.close().catch(() => undefined);
  }
}
