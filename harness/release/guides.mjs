// Copies the harness guides into the TypeScript SDK package, so an installed SDK
// carries the guides of its own version: docs/guides/*.md and docs/assets.
import {readdir,readFile,writeFile,mkdir,cp} from 'node:fs/promises';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const repo=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
const github='https://github.com/andrewyng/openworker/blob/main/';

// A guide links to files elsewhere in the repository as ../../../<path>. In the package
// the SDK's README sits two folders up; anything else is linked on GitHub.
export function rewriteLinks(text) {
  return text.replace(/\]\((?:\.\.\/){3}([^)\s#]+)(#[^)\s]*)?\)/g,(_,path,hash='')=>
    path==='harness/typescript-sdk/README.md'?`](../../README.md${hash})`:`](${github}${path}${hash})`);
}

export async function copyGuides(dest,{from=join(repo,'docs/harness/guides'),assets=join(repo,'docs/harness/assets')}={}) {
  const to=join(dest,'docs/guides');
  await mkdir(to,{recursive:true});
  const guides=[];
  for(const entry of await readdir(from,{withFileTypes:true})) {
    if(entry.isDirectory()) { await cp(join(from,entry.name),join(to,entry.name),{recursive:true}); continue; }
    if(!entry.name.endsWith('.md')) continue;
    await writeFile(join(to,entry.name),rewriteLinks(await readFile(join(from,entry.name),'utf8')));
    guides.push(entry.name);
  }
  await cp(assets,join(dest,'docs/assets'),{recursive:true});
  if(!guides.includes('index.md')) throw Error('The guides have no index.md');
  return guides.sort();
}
