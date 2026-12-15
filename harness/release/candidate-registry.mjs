// Serve unpublished OpenWorker tarballs by package name. Third-party requests go to public npm.
import {createServer} from 'node:http';
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';

export async function withCandidateRegistry(archives, test) {
  const packages = new Map(), files = new Map();
  for (const file of await readdir(archives)) {
    if (!file.endsWith('.tgz')) continue;
    const path = join(archives,file);
    // GNU tar interprets a Windows drive letter as a remote host. Extract
    // relative to the archive directory; ./ also protects colon-bearing names.
    const pkg = JSON.parse(execFileSync('tar',['-xOzf','./'+file,'package/package.json'],{cwd:archives,encoding:'utf8'}));
    const hash = createHash('sha512');
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    packages.set(pkg.name,{pkg,file,integrity:'sha512-'+hash.digest('base64')});
    files.set('/tarballs/'+file,path);
  }
  let url;
  const server = createServer((req,res)=>{
    if (req.method!=='GET' && req.method!=='HEAD') { res.writeHead(405).end(); return; }
    const path = new URL(req.url,'http://localhost').pathname;
    if (files.has(path)) { createReadStream(files.get(path)).on('error',()=>res.destroy()).pipe(res); return; }
    const name = decodeURIComponent(path.slice(1));
    const entry = packages.get(name);
    if (entry) {
      const {pkg,file,integrity} = entry;
      const version = {...pkg,dist:{tarball:url+'/tarballs/'+file,integrity}};
      res.setHeader('Content-Type','application/json');
      res.end(JSON.stringify({name,'dist-tags':{latest:pkg.version,beta:pkg.version},versions:{[pkg.version]:version}}));
    } else if (name.startsWith('@openworkerai/') || name==='workerbots' || name==='create-openworker') {
      res.writeHead(404).end('{"error":"Missing candidate package"}');
    } else {
      res.writeHead(302,{location:'https://registry.npmjs.org'+path}).end();
    }
  });
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
  url='http://127.0.0.1:'+server.address().port;
  try { return await test(url); }
  finally { server.closeAllConnections(); await new Promise(resolve=>server.close(resolve)); }
}
