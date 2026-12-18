// Disposable demonstration of the production binary with a synthetic producer,
// a deterministic, tool-free replay endpoint and a simulated judge.
import { fixture } from './workflow.mjs';
const f = await fixture();
try {
  await f.seed(true);
  console.log('Local test only. The temporary database is discarded on exit.');
  console.log('Review queue → Confirm failure → Add to test set → Compare versions.');
  console.log('Compare v3 with v4 and enable execution.');
  console.log(f.url());
  await new Promise((resolve) => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
} finally {
  await f.close();
}
