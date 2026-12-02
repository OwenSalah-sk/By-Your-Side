import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { REPO, launchRealPath, requireHeadless, siteAddress, until } from "./harness.mts";
import { startScriptedModel } from "./scripted-model.mts";

requireHeadless();
const cases = ["ax","css","covered","covered-pieces","offset","replaced","css-replaced","hover-child"] as const;
const hits: string[] = [];
const server = createServer((req,res) => {
  const path = req.url?.slice(1);
  if (path?.startsWith("hit?")) { hits.push(path.slice(4)); res.writeHead(204).end(); return; }
  const overlay = path === "covered" ? '<div id="overlay" style="position:fixed;inset:0;background:#eee">Cover</div>' : '';
  const replace = path?.endsWith("replaced") ? 'document.addEventListener("mousemove",()=>{let el=document.querySelector("a");let copy=el.cloneNode(true);copy.dataset.id="replacement";el.replaceWith(copy)},{once:true});' : '';
  const fragments = path === "covered-pieces" ? 'for(const r of document.querySelector("a").getClientRects()){const cover=document.createElement("div");cover.id="piece-cover";cover.style.cssText="position:fixed;background:#aaa;left:"+r.x+"px;top:"+r.y+"px;width:"+r.width+"px;height:"+r.height+"px";document.body.append(cover)}' : '';
  const hover = path === "hover-child" ? 'document.querySelector("a").addEventListener("mousemove",e=>{const span=e.currentTarget.querySelector("span");span.setAttribute("role","button");span.tabIndex=0},{once:true});' : '';
  res.writeHead(200,{"content-type":"text/html;charset=utf-8"}).end(`<!doctype html><title>Link layout</title><style>p{font:16px/32px monospace;width:20ch;margin:80px}a{font:inherit}</style><main><p>abcdefghijkl <a id="record" data-id="original" href="/entry"><span>Retry-<wbr>After</span></a> end</p><output>Ready</output></main>${overlay}<script>${replace}${fragments}${hover}document.addEventListener("click",e=>{e.preventDefault();const id=e.target.closest("a")?.dataset.id||e.target.id||e.target.tagName;document.querySelector("output").textContent=id;fetch("/hit?"+id)})</script>`);
});
await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
const origin=`http://127.0.0.1:${siteAddress(server).port}`;
const question=(id:string)=>"检查折行链接「"+id+"」";
const callbacks = cases.map(id => ({match:question(id), steps:[
  {tool:{name:"browser_run",args:{code:`const s=await browser.snapshot(); const ref=s.text.match(/\\[ref=(\\d+)\\] link "Retry-/); if(!ref) throw Error('Missing link'); return await browser.click({target:${id.startsWith("css")?"'#record'":"'@'+ref[1]"}${id==="offset"?",position:{x:90,y:23}":""}});`}}},
  {text:"已结束 "+id},
]}));
const model=await startScriptedModel(callbacks);
const rp=await launchRealPath();
const out=join(REPO,"out/acceptance/real-path",new Date().toISOString().replace(/[:.]/g,"-")+"-fragmented-link");
await mkdir(out,{recursive:true});
const results=[];
try {
  const work=await rp.attach((await rp.targets()).find(t=>t.url==="about:blank")!.targetId);
  const panel=await rp.attach(await rp.openSidePanel());
  await rp.evaluate(panel,`chrome.storage.local.set(${JSON.stringify({inproc_model_config:{provider:"custom",modelId:"fixture",baseUrl:model.baseUrl},"inproc_cred:custom":{type:"api_key",key:"local-fixture"}})}).then(()=>true)`);
  const ready="document.querySelector('#conversation-new')?.disabled===false && document.querySelector('#send-btn')?.disabled===false";
  await until(async()=>await rp.evaluate(panel,ready),60000,"sidebar ready");
  for (const id of cases) {
    await rp.cdp.send("Page.navigate",{url:origin+"/"+id},work);
    await until(async()=>await rp.evaluate(work,"!!document.querySelector('#record')"),10000,"link ready");
    const geometry=await rp.evaluate(work,`(()=>{const a=document.querySelector("a"),r=a.getBoundingClientRect();const hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);return {pieces:a.getClientRects().length,center:hit?.tagName,hit:a.contains(hit)}})()`);
    assert.ok(geometry.pieces>=2 && !geometry.hit,"fixture must put the union center outside the link");
    await rp.cdp.send("Page.bringToFront",{},work);
    await rp.focusForTyping(panel,"#input");await rp.typeText(panel,question(id));await rp.pressEnter(panel);
    await until(async()=>await rp.evaluate(panel,`${ready} && [...document.querySelectorAll('#messages .msg.assistant')].some(el=>el.textContent.includes(${JSON.stringify("已结束 "+id)}))`),30000,"answered "+id);
    const shown=await rp.evaluate(work,"document.querySelector('output').textContent");
    const expected=id==="ax"||id==="css"?"original":"Ready";
    results.push({id,geometry,shown,pass:shown===expected});
    console.log(shown===expected?"PASS":"FAIL",id,shown);
  }
  assert.ok(results.every(r=>r.pass) && hits.join(",")==="original,original","visible fragments must activate only the two original links");
} finally {
  await writeFile(join(out,"result.json"),JSON.stringify({results,hits},null,2));
  await rp.close();await rp.remove();await model.close();server.closeAllConnections();server.close();
  console.log(out);
}
