import { createReadStream } from 'node:fs';
import * as tar from 'tar';

/**
 * Walk a tar archive strictly, awaiting `inspect` for each entry. The entry body must be read inside
 * `inspect`; the reader skips whatever is left of it before the next entry.
 */
export async function scanArchive(
  file: string,
  inspect: (entry: tar.ReadEntry) => void | Promise<void>,
): Promise<void> {
  for await (const entry of tar.entries(createReadStream(file), { strict: true })) {
    await inspect(entry);
  }
}
