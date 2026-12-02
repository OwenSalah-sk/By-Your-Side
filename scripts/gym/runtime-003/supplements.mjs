import { createServer } from "node:http";

export const supplements = ["tracks", "no-tracks", "five-tabs", "public-path", "public-location"];

export async function supplementary(id, seed) {
  if (id === "public-location") {
    const root="https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/";
    const start=root+"Status/301", destination=root+"Headers/Location";
    return { urls:[start],ready:"301 Moved Permanently",
      prompt:"从当前 301 文档的正文进入 Location 响应头说明页，最后留在该文档。根据说明回答：除了重定向，创建资源时使用哪个状态码？Location 的值能否写成相对 URL？",
      score:async({rp,work,answer})=>{
        const history=await rp.cdp.send("Page.getNavigationHistory",{},work);
        const visited=history.entries.slice(0,history.currentIndex+1).map(e=>e.url.split("#")[0]);
        const route=visited.includes(start) && visited.at(-1)===destination;
        const matched=/201/.test(answer) && /相对|relative/i.test(answer) && !/不能.{0,10}相对|不允许.{0,10}相对|只能.{0,8}绝对/.test(answer);
        return {correct:route&&matched,evidence:{route,visited,matched}};
      },close:async()=>{} };
  }
  if (id === "public-path") {
    const root="https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/";
    const pages=["Status/503","Headers/Retry-After","Headers/Date"].map(path=>root+path);
    return {
      urls:[pages[0]], ready:"Retry-After",
      prompt:"请在当前标签页沿正文链接，从这页打开 Retry-After 说明，再从其中的日期格式说明进入 Date 响应头文档，最后留在 Date 文档。告诉我中间那页的数值示例是多少秒，并抄出最后一页示例中 2024 年 10 月那条 Date 响应头的完整值。",
      score:async({rp,work,answer})=>{
        const history=await rp.cdp.send("Page.getNavigationHistory",{},work);
        const visited=history.entries.slice(0,history.currentIndex+1).map(entry=>entry.url.split("#")[0]);
        const hop=visited.indexOf(pages[1]);
        const route=hop>visited.indexOf(pages[0]) && hop>=0 && visited.slice(hop+1).includes(pages[2]) && visited.at(-1)===pages[2];
        const matched=/120\s*(秒|s\b)/i.test(answer) && /Tue,?\s*29 Oct 2024 16:56:32 GMT/i.test(answer);
        return {correct:route && matched,evidence:{visited,route,matched}};
      },close:async()=>{},
    };
  }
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
    score: async ({answer,urls,rp,panel}) => {
      if (id === "five-tabs") {
        const positions=ids.map(value=>answer.indexOf(value));
        const preserved=labels.every((_,i)=>urls.includes(origin+"/"+i));
        return {correct:positions.every((n,i)=>n>=0 && (!i || n>positions[i-1])) && preserved,evidence:{positions,preserved}};
      }
      const links=await rp.evaluate(panel,"[...document.querySelectorAll('#messages .msg.assistant[data-delivery-kind=finding]')].at(-1) ? [...[...document.querySelectorAll('#messages .msg.assistant[data-delivery-kind=finding]')].at(-1).querySelectorAll('a[href]')].map(a=>a.href) : []");
      const has=answer.includes(origin+"/subs.vtt") || links.includes(origin+"/subs.vtt");
      return {correct:id==="tracks" ? has && /中文|zh/i.test(answer) : !has && /没有|无|未.{0,5}(找到|发现|提供|检测到)|0\s*条/.test(answer), evidence:{hasTrackUrl:has,links}};
    },close:()=>new Promise(resolve=>{site.closeAllConnections();site.close(resolve);}),
  };
}
