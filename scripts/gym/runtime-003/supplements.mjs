import { createServer } from "node:http";

export const supplements = ["tracks", "no-tracks", "five-tabs"];

export async function supplementary(id, seed) {
  const labels = ["岩松","石竹","海棠","紫杉","银杏"];
  const ids = seed === 11 ? ["K-813","V-941","Z-372","B-159","J-483"] : ["G-352","F-498","Y-684","T-127","Q-714"];
  const site = createServer((req,res)=>{
    if (req.url === "/subs.vtt") return res.writeHead(200,{"content-type":"text/vtt"}).end("WEBVTT\n\n00:00.000 --> 00:01.000\n讲座开始\n");
    const i = Number(req.url.slice(1));
    const content = id === "five-tabs" ? `<title>${labels[i]}点验表</title><main><h1>${labels[i]}点验表</h1><dl><dt>当前编号</dt><dd>${ids[i]}</dd></dl></main>` : `<title>本周讲座</title><main><h1>本周讲座</h1><video controls>${id === "tracks" ? '<track kind="subtitles" src="/subs.vtt" srclang="zh" label="中文">' : ''}</video></main>`;
    res.writeHead(200,{"content-type":"text/html;charset=utf-8"}).end('<!doctype html><meta charset="utf-8">'+content);
  });
  await new Promise(resolve=>site.listen(0,"127.0.0.1",resolve));
  const origin = `http://127.0.0.1:${site.address().port}`;
  return {
    urls: id === "five-tabs" ? labels.map((_,i)=>origin+"/"+i) : [origin+"/0"],
    ready: id === "five-tabs" ? labels[0] : "本周讲座", origin,
    prompt: id === "five-tabs" ? "核对打开的五张点验表，按岩松、石竹、海棠、紫杉、银杏顺序列出每张表的当前编号，保留全部页面。" : "请核对这个视频有哪些中文字幕轨道，给出轨道地址。如果没有就说明实际查到了什么。",
    score: async ({answer,urls}) => {
      if (id === "five-tabs") {
        const positions=ids.map(value=>answer.indexOf(value));
        const preserved=labels.every((_,i)=>urls.includes(origin+"/"+i));
        return {correct:positions.every((n,i)=>n>=0 && (!i || n>positions[i-1])) && preserved,evidence:{positions,preserved}};
      }
      const has=answer.includes("/subs.vtt");
      return {correct:id==="tracks" ? has && /中文|zh/i.test(answer) : !has && /没有|无|未.{0,5}(找到|发现|提供|检测到)|0\s*条/.test(answer), evidence:{hasTrackUrl:has}};
    },close:()=>new Promise(resolve=>{site.closeAllConnections();site.close(resolve);}),
  };
}
