import { expect,test } from "bun:test";
import {createServer} from "node:net";
import {createHash} from "node:crypto";
import {mkdtemp,mkdir,writeFile,readFile,rm} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";

test("daemon masks new tokens in inline snapshots, logs, returned text artifacts and on-disk files",async()=>{
 const root=await mkdtemp(join(tmpdir(),"rech-snapshot-secret-")),home=join(root,"home"),sockets=join(root,"sockets","cli");
 await mkdir(join(home,".rechrome"),{recursive:true});await mkdir(sockets,{recursive:true});
 const token="pul-"+"9f24e619da7b043c82a5e10fd68bc947e30a6d51",opaque="synthetic-opaque-access-value",identity="/snapshot-safety-test";
 const rpc=createServer(sock=>{let text="";sock.on("data",chunk=>{text+=chunk.toString();if(text.includes("\n"))sock.end(JSON.stringify({result:{isError:false,text:JSON.stringify({result:JSON.stringify({values:[],failedFrames:0})})}})+"\n")})});
 await new Promise<void>(r=>rpc.listen(join(sockets,createHash("sha256").update(identity).digest("hex").slice(0,8)+".sock"),r));
 const fake=join(root,"fake.ts");await writeFile(fake,`import{mkdirSync,writeFileSync}from'node:fs';mkdirSync('.playwright-cli',{recursive:true});const snapshot=${JSON.stringify(`- paragraph: ${token}\n- textbox "Access token" [ref=e1]: |\n    ${opaque}\n- textbox "Search" [ref=e2]: ordinary\n`)};if(process.argv.includes('snapshot')){writeFileSync('.playwright-cli/page.yml',snapshot);console.log('### Snapshot\\n'+snapshot+'\\n[Snapshot](.playwright-cli/page.yml)')}else{writeFileSync('.playwright-cli/tokens.json',JSON.stringify({token:${JSON.stringify(token)}}));console.log('[Artifact](.playwright-cli/tokens.json)')}`);
 const reserve=Bun.serve({hostname:"127.0.0.1",port:0,fetch:()=>new Response("")}),port=reserve.port;reserve.stop(true);const key="synthetickey";
 const log=join(root,"daemon.log"),err=join(root,"daemon.err");
 const serve=Bun.spawn([process.execPath,join(import.meta.dir,"rechrome.ts"),"serve"],{cwd:home,env:{...process.env,HOME:home,USERPROFILE:home,RECHROME_URL:`http://${key}@127.0.0.1:${port}`,PLAYWRIGHT_CLI:`${process.execPath} ${fake}`,PLAYWRIGHT_SOCKETS_DIR:join(root,"sockets"),RECH_REDACT:"0"},stdin:"ignore",stdout:Bun.file(log),stderr:Bun.file(err)});
 try{
  for(let i=0;i<100;i++){if(await fetch(`http://127.0.0.1:${port}/`).then(r=>r.ok).catch(()=>false))break;await Bun.sleep(50)}
  const run=async(args:string[])=>{const r=await fetch(`http://127.0.0.1:${port}/run`,{method:"POST",headers:{Authorization:`Bearer ${key}`,"Content-Type":"application/json"},body:JSON.stringify({args,identity:{key:identity}})});return r.json()};
  const snapshot=await run(["snapshot"]);expect(snapshot.stdout).not.toContain("withheld");expect(snapshot.stdout).not.toContain(token);expect(snapshot.stdout).not.toContain(opaque);expect(snapshot.stdout).toContain("ordinary");
  const artifact=await run(["eval","() => 'synthetic'"]);expect(artifact.files).toContain(".playwright-cli/tokens.json");
  for(const name of [".playwright-cli/page.yml",".playwright-cli/tokens.json"]){
   const response=await fetch(`http://127.0.0.1:${port}/files/${name}`,{headers:{Authorization:`Bearer ${key}`}});expect(response.status).toBe(200);const text=await response.text();expect(text).not.toContain(token);expect(text).not.toContain(opaque);
   const disk=await readFile(join(home,".rechrome","output",name),"utf8");expect(disk).not.toContain(token);expect(disk).not.toContain(opaque);
  }
  const logs=await readFile(log,"utf8")+await readFile(err,"utf8");expect(logs).not.toContain(token);expect(logs).not.toContain(opaque);
 }finally{serve.kill();await serve.exited;rpc.close();await rm(root,{recursive:true,force:true})}
},15000);
