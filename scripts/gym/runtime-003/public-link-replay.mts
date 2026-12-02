import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { launchRealPath, until } from "../../acceptance/real-path/harness.mts";
import { startScriptedModel } from "../../acceptance/real-path/scripted-model.mts";

const [output] = process.argv.slice(2);
if (!output || !process.env.SIDEAGENT_ACCEPTANCE_DIST) throw new Error("Expected a frozen extension and output folder");
const cases=[
  {status:"503",header:"Retry-After",width:620},
  {status:"503",header:"Retry-After",width:1280},
  {status:"301",header:"Location",width:620},
];
const rows=[];
for(const item of cases){
  const root="https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/";
  const start=root+"Status/"+item.status,destination=root+"Headers/"+item.header;
  const selector=`main p a[href="/en-US/docs/Web/HTTP/Reference/Headers/${item.header}"]`;
  const args={target:""};
  const ask="在当前页打开正文里的 "+item.header+" 链接。";
  const row={...item,start,destination,observed:false,opened:false,error:null as string|null,geometry:null as unknown,toolOutput:""};
  const fixture=await startScriptedModel([{match:ask,steps:[
    {tool:{name:"snapshot",args:{}}},{tool:{name:"click",args}},{text:"定位检查结束。"},
  ]}],undefined,payload=>{
    const message=payload.messages?.at(-1);
    if(message?.role!=="tool") return;
    const text=typeof message.content==="string"?message.content:JSON.stringify(message.content);
    if(args.target && text.includes("ref="+args.target.slice(1)+"] link"))row.observed=true;
    if(/Clicked|Not executed|操作未执行|挡住|目标处没有可命中/i.test(text))row.toolOutput=text.slice(0,280);
  });
  const rp=await launchRealPath({dist:process.env.SIDEAGENT_ACCEPTANCE_DIST});
  try{
    const work=await rp.attach((await rp.targets()).find(t=>t.url==="about:blank")!.targetId);
    await rp.cdp.send("Emulation.setDeviceMetricsOverride",{width:item.width,height:760,mobile:false,deviceScaleFactor:1},work);
    await rp.cdp.send("Page.navigate",{url:start},work);
    await until(async()=>await rp.evaluate(work,`!!document.querySelector(${JSON.stringify(selector)})`),25000,"public article ready");
    const panel=await rp.attach(await rp.openSidePanel());
    await rp.evaluate(panel,`chrome.storage.local.set(${JSON.stringify({inproc_model_config:{provider:"custom",modelId:"fixture",baseUrl:fixture.baseUrl},"inproc_cred:custom":{type:"api_key",key:"local-fixture"}})}).then(()=>true)`);
    const ready="document.querySelector('#conversation-new')?.disabled===false && document.querySelector('#send-btn')?.disabled===false";
    await until(async()=>await rp.evaluate(panel,ready),60000,"panel ready");
    await rp.cdp.send("Page.bringToFront",{},work);
    row.geometry=await rp.evaluate(work,`(async()=>{await document.fonts.ready;const a=document.querySelector(${JSON.stringify(selector)});a.scrollIntoView({block:'center',behavior:'instant'});const rect=a.getBoundingClientRect(),hit=document.elementFromPoint(Math.round(rect.x+rect.width/2),Math.round(rect.y+rect.height/2));return {width:innerWidth,parts:a.getClientRects().length,center:hit?.tagName,owned:a.contains(hit),ancestor:!!hit&&hit.contains(a)}})()`);
    const {root:doc}=await rp.cdp.send("DOM.getDocument",{depth:0},work);
    const {nodeId}=await rp.cdp.send("DOM.querySelector",{nodeId:doc.nodeId,selector},work);
    const {node}=await rp.cdp.send("DOM.describeNode",{nodeId},work);
    args.target="@"+node.backendNodeId;
    await rp.focusForTyping(panel,"#input");await rp.typeText(panel,ask);await rp.pressEnter(panel);
    await until(async()=>await rp.evaluate(panel,"[...document.querySelectorAll('#messages .msg.assistant')].some(n=>n.textContent.includes('定位检查结束'))"),45000,"one recorded click answered");
    row.opened=await rp.evaluate(work,"location.href.split('#')[0]")===destination;
  }catch(e){row.error=String(e).slice(0,200);}
  finally{await rp.close();await rp.remove();await fixture.close();}
  rows.push(row);console.log(item.status,item.width,JSON.stringify(row.geometry),row.observed,row.opened,row.error);
  await writeFile(join(output,"public-link-replay.json"),JSON.stringify(rows,null,2));
}
