// Disposable demonstration of the production binary with a synthetic producer,
// a deterministic, tool-free replay endpoint and a simulated judge.
import { fixture } from './workflow.mjs';
const f = await fixture();
try {
  await f.seed();
  console.log('Local test only. The temporary database is discarded on exit.');
  console.log('Review queue → Confirm failure → Add to dataset → Run experiment.');
  console.log('Choose Run the agent again, compare v3 with v4 and enable execution.');
  console.log(f.url());
  await new Promise((resolve) => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
} finally {
  await f.close();
}
