import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { maskSnapshotSecrets, parseReadSecretArgs, readSecretWireArgs, runSecretSink } from "./fill-secret.ts";

const SECRET = "pul-" + "9f24e619da7b043c82a5e10fd68bc947e30a6d51";
test("snapshot masking catches a new provider token without a prior secret read", () => {
 const snapshot = `### Snapshot\n- paragraph: ${SECRET}\n- textbox "Access token" [ref=e1]: opaque-newly-generated-value\n- textbox "Search" [ref=e2]: ordinary query\n`;
 const masked = maskSnapshotSecrets(snapshot);
 expect(masked).not.toContain(SECRET);
 expect(masked).not.toContain("opaque-newly-generated-value");
 expect(masked).toContain('textbox "Search" [ref=e2]: ordinary query');
 expect(maskSnapshotSecrets(`- textbox "API key" [ref=e4]: opaque-value\n`)).not.toContain("opaque-value");
});
test("exec consumer arguments remain local and are not sent in read wire args", () => {
 const request=parseReadSecretArgs(["read-secret","e1","--allow-domain=example.com","--exec","gh","secret","set","SYNTHETIC","--help"]);
 expect(request.exec).toEqual(["gh","secret","set","SYNTHETIC","--help"]);
 expect(readSecretWireArgs(request)).toEqual(["read-secret","e1","--allow-domain=example.com"]);
 expect(()=>parseReadSecretArgs(["read-secret","e1","--allow-domain=example.com","--exec"])).toThrow();
});
test("denied, failed, and empty producers never start a sink", async () => {
 const dir=await mkdtemp(join(tmpdir(),"rech-exec-denied-")), marker=join(dir,"started");
 const sink=[process.execPath,"-e",`require('fs').writeFileSync(${JSON.stringify(marker)},'started')`];
 try {
  for(const read of [async()=>{throw Error("permission denied")},async()=>"",async()=>"  \n"]){await expect(runSecretSink(read,sink)).rejects.toThrow();expect(existsSync(marker)).toBe(false)}
 }finally{await rm(dir,{recursive:true,force:true})}
});
test("validated secret reaches only stdin; sink output is scrubbed and status preserved", async () => {
 const r=await runSecretSink(async()=>SECRET,[process.execPath,"-e",`const v=await Bun.stdin.text();if(process.argv.includes(v)||Object.values(process.env).includes(v))process.exit(99);process.stdout.write(v);process.stderr.write(JSON.stringify(v));process.exitCode=23`]);
 expect(r.status).toBe(23);expect(r.stdout+r.stderr).not.toContain(SECRET);expect(r.stdout).toContain("***");
});
test("reports a bounded sink timeout without claiming rollback", async()=>{
 await expect(runSecretSink(async()=>SECRET,[process.execPath,"-e","await Bun.sleep(10000)"],30)).rejects.toThrow(/sink failed/);
});

test("actual CLI never starts sink on denial or empty response, and preserves child options on success",async()=>{
 const dir=await mkdtemp(join(tmpdir(),"rech-exec-cli-")),marker=join(dir,"started");await mkdir(join(dir,".rechrome"));
 let mode="denied",seen:any[]=[];
 const server=Bun.serve({hostname:"127.0.0.1",port:0,fetch:async req=>{seen.push(await req.json());return Response.json(mode==="denied"?{status:1,stdout:"",stderr:"read-secret is off: "+SECRET}:{status:0,stdout:"",stderr:"",secretOut:mode==="empty"?"":SECRET})}});
 const args=[process.execPath,join(import.meta.dir,"rechrome.ts"),"read-secret","e1","--allow-domain=example.com","--exec",process.execPath,"-e",`const v=await Bun.stdin.text();require('fs').writeFileSync(${JSON.stringify(marker)},JSON.stringify({args:process.argv.slice(1),length:v.length}));process.stdout.write(v);process.exitCode=17`,"--","--help","-s=child-owned"];
 const run=async(argv=args)=>{const child=Bun.spawn(argv,{cwd:dir,env:{...process.env,HOME:dir,USERPROFILE:dir,RECHROME_URL:`http://synthetic@127.0.0.1:${server.port}`,PLAYWRIGHT_MCP_PROFILE_DIRECTORY:""},stdin:"ignore",stdout:"pipe",stderr:"pipe",timeout:5000});const [out,err,status]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);return{out,err,status}};
 try{
  let result=await run();expect(result.status).not.toBe(0);expect(result.err).not.toContain(SECRET);expect(existsSync(marker)).toBe(false);
  mode="empty";result=await run();expect(result.status).not.toBe(0);expect(existsSync(marker)).toBe(false);
  mode="success";result=await run();expect(result.status).toBe(17);expect(result.out+result.err).not.toContain(SECRET);
  expect(JSON.parse(await readFile(marker,"utf8"))).toEqual({args:["--help","-s=child-owned"],length:SECRET.length});
  const raw=await run(args.slice(0,args.indexOf("--exec")));expect(raw.status).toBe(0);expect(raw.out).toBe(SECRET);expect(raw.err).not.toContain(SECRET);
  expect(seen).toHaveLength(4);for(const body of seen)expect(body.args).toEqual(["read-secret","e1","--allow-domain=example.com"]);
 }finally{server.stop(true);await rm(dir,{recursive:true,force:true})}
});

test("secret-labelled YAML literal/folded blocks never leave continuation values",()=>{
 for(const block of ["|",">","|-",">+","|2-"]){
  const value=`- textbox "Access token" [ref=e1]: ${block}\n    hidden-first\n    hidden-second\n- textbox "Search" [ref=e2]: ordinary\n`;
  const masked=maskSnapshotSecrets(value);expect(masked).not.toContain("hidden-");expect(masked).toContain('"Search" [ref=e2]: ordinary');
 }
});

test("reports bounded sink output without forwarding a partial secret-bearing stream",async()=>{
 await expect(runSecretSink(async()=>SECRET,[process.execPath,"-e","process.stdout.write('x'.repeat(1024*1024+1));await Bun.sleep(10000)"],2000)).rejects.toThrow(/limits/);
});

test("sink does not inherit Rechrome transport/browser credentials, but keeps sink-specific environment",async()=>{
 const env={...process.env,RECHROME_URL:"synthetic-management-url",RECH_CONNECT_URL:"synthetic-invite",PLAYWRIGHT_MCP_EXTENSION_TOKEN:"synthetic-browser-token",RECH_TOKEN:"synthetic-token",rechRome_url:"synthetic-mixed-url",playwright_mcp_extension_token:"synthetic-lower-token",GH_TOKEN:"synthetic-sink-token"};
 const r=await runSecretSink(async()=>SECRET,[process.execPath,"-e","await Bun.stdin.text();const internal=['RECHROME_URL','RECH_CONNECT_URL','PLAYWRIGHT_MCP_EXTENSION_TOKEN','RECH_TOKEN'];if(Object.keys(process.env).some(k=>internal.includes(k.toUpperCase()))||process.env.GH_TOKEN!=='synthetic-sink-token')process.exit(91)"],2000,env);
 expect(r.status).toBe(0);
});

test("a timed-out sink ignoring SIGTERM cannot hold the CLI open",async()=>{
 const dir=await mkdtemp(join(tmpdir(),"rech-sink-timeout-")),pidFile=join(dir,"pid");let pid:number|undefined;
 try{
  const start=performance.now();await expect(runSecretSink(async()=>SECRET,[process.execPath,"-e",`require('fs').writeFileSync(${JSON.stringify(pidFile)},String(process.pid));process.on('SIGTERM',()=>{});await Bun.sleep(10000)`],300)).rejects.toThrow(/limits/);
  expect(performance.now()-start).toBeLessThan(2000);pid=Number(await readFile(pidFile,"utf8"));expect(()=>process.kill(pid!,0)).toThrow();
 }finally{if(pid)try{process.kill(pid,"SIGKILL")}catch{}await rm(dir,{recursive:true,force:true})}
});

test("Windows CRLF snapshots mask opaque secret-labelled values and blocks",()=>{
 expect(maskSnapshotSecrets('- textbox "Access token" [ref=e1]: opaque-value\r\n')).toBe('- textbox "Access token" [ref=e1]: ***\n');
 expect(maskSnapshotSecrets('- textbox "API key" [ref=e1]: |\r\n    opaque-value\r\n- textbox "Search": ordinary\r\n')).toBe('- textbox "API key" [ref=e1]: ***\n- textbox "Search": ordinary\n');
});
