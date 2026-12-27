import {readFileSync,writeFileSync,cpSync,mkdirSync,existsSync} from "node:fs";
import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import assert from "node:assert/strict";
const build="2026.12.27.10";
const rollback=false;
const out=process.argv[2]||"pages-output";
assert.match(out,/^pages-[a-z0-9-]+$/);
assert.ok(!existsSync(out));
const read=name=>readFileSync(name,"utf8");
const put=(name,data)=>writeFileSync(name,data);
const paths=JSON.parse(read("app/service-worker.js").match(/const APP_SHELL = (\[[\s\S]*?\]);/)[1]);
const prefix="builds/"+build+"/";
const folder=out+"/"+prefix;
mkdirSync(folder,{recursive:true});
for(const entry of [...paths,"./.nojekyll"]){
  if(entry==="./") continue;
  const name=entry.slice(2);
  assert.match(name,/^[a-z0-9./-]+$/);
  assert.ok(!name.includes("..")&&!name.includes("config"));
  for(const dir of [out,folder]){
    if(name.includes("/")) mkdirSync(dir+"/"+name.split("/")[0],{recursive:true});
    cpSync("app/"+name,dir+"/"+name);
  }
}
const html=execFileSync(process.argv[3]||"scripts/target/release/journal-release",[build],{input:read("app/index.html"),encoding:"utf8"});
assert.equal(html.match(/\bid="/g).length,125);
put(folder+"index.html",html.replace(/(src|href)="([^"]+)"/g,(match,attr,name)=>
  name.startsWith("#")||name==="manifest.webmanifest"?match:attr+'="'+prefix+name+'"'));
if(!rollback) put(folder+"settings-journal.css",read("app/settings-journal.css")+"\n"+read("scripts/release.css"));
put(folder+"fitness-records-ui.js",read("scripts/fitness-records-ui.js"));
put(folder+"dashboard.js",read("scripts/dashboard.js").replaceAll("2026.12.26.2",build)
  .replace('fetch("data/demo.json','fetch("'+prefix+'data/demo.json'));
const hashes=Object.fromEntries(paths.map(entry=>[entry,"sha256-"+createHash("sha256").update(readFileSync(folder+(entry==="./"?"index.html":entry))).digest("base64")]));
const worker=read("scripts/release-worker.js")
  .replace("BUILD_VERSION",build).replace("CACHE_VERSION",build.replaceAll(".","-"))
  .replace("SHELL_PATHS",JSON.stringify(paths,null,2)).replace("SHELL_HASHES",JSON.stringify(hashes,null,2));
put(out+"/service-worker.js",worker);
assert.ok(!worker.includes("config.json"));
assert.ok(!existsSync(out+"/config.json"));
const entry=read("app/index.html").replace("</body>",'  <script src="entry.js" defer></script>\n</body>');
put(out+"/index.html",entry);
put(out+"/entry.js",read("scripts/entry.js"));
assert.equal(entry.replace('  <script src="entry.js" defer></script>\n',''),read("app/index.html"));
console.log("PASS",build,paths.length-1,"assets");
