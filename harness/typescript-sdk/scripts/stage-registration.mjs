// The same portable ES module also works with older Service clients.
import { copyFile } from 'node:fs/promises';
for (const ext of ['mjs', 'd.mts']) {
  const file = 'registration.' + ext;
  await copyFile(new URL('../src/' + file, import.meta.url), new URL('../dist/' + file, import.meta.url));
}
