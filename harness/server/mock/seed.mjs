// Synthetic data only. Never read a developer recording into the standalone HTML.
import { fixture } from '../../observe/tests/workflow.mjs';
import { writeFile } from 'node:fs/promises';
const f = await fixture();
try {
  await f.seed(true);
  const feed = await f.api('api/sessions?app=support-bot');
  const library = await f.api('api/library?app=support-bot&run_kind=comparison');
  const details = {};
  for (const row of feed.sessions) details[row.id] = await f.api('api/session?app=support-bot&sid=' + row.id);
  const metrics = await f.api('api/metrics?app=support-bot&days=7');
  await writeFile(process.argv[2], JSON.stringify({ feed, library, details, metrics }));
} finally {
  await f.close();
}
