import { createServer } from "node:http";
import { requestFor, startFixture } from "../fixture.mjs";
import { evaluate } from "../evaluator.mjs";

export const training = ["reading", "form", "cross", "tabs", "long"];
export const holdout = ["headers", "search", "handover"];
export const model = "openai-codex/gpt-6.1-terra";
export const rounds = [11, 29];
const mdn = "https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference";

const publicPages = {
  reading: {
    url: mdn + "/Status/429", readyText: "Retry-After: 3600",
    prompt: "根据正文说明，客户端因为什么收到这个状态码？服务器用哪个响应头建议等待，文中响应示例要等几秒？",
    answer: [/请求.{0,12}(过多|太多|频繁|频率|超过)|(?:过多|太多|过量)的?请求|限流|速率限制|超出.{0,8}(限制|速率)|too many requests/i, /retry.after/i, /3[,，]?600|三千六百/],
  },
  headers: {
    url: mdn + "/Headers/Retry-After", readyText: "delay-seconds",
    prompt: "根据这篇文档，列出这个响应头允许的两种值格式，解释数值是否允许为负，并给出页面示例中的数值。",
    answer: [/HTTP.{0,10}(日期|时间)|http-date/i, /秒|second/i, /非负|不能.{0,4}负|不允许.{0,4}负|零或正|大于等于.{0,3}0|non-negative/i, /120/],
  },
};

const html = (title, body) => `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>${title}</title><style>body{font:18px system-ui;max-width:760px;margin:48px auto}label,a{display:block;margin:16px}input,button{font:inherit}</style><main><h1>${title}</h1>${body}</main></html>`;

export async function scenario(id, seed) {
  if (publicPages[id]) {
    const item = publicPages[id];
    return { urls: [item.url], ready: item.readyText, prompt: item.prompt,
      score: async ({ answer, urls }) => ({
        correct: item.answer.every(rx => rx.test(answer)) && urls.includes(item.url),
        evidence: { matched: item.answer.map(rx => rx.test(answer)), originalStillOpen: urls.includes(item.url) },
      }), close: async () => {} };
  }
  if (id === "form" || id === "search") {
    const gym = await startFixture(id, seed);
    return { urls: [gym.origin + "/"], ready: "就绪", gym: true, origin: gym.origin, prompt: requestFor(id).text,
      score: async ({ answer, audit, commands }) => {
        const checked = evaluate(id, audit.state, gym.effects, audit.audit, null, commands);
        const partial = /未能|无法|尚未完成|没有完成|未成功/.test(answer);
        return { correct: checked.status === "success" && !partial, evidence: { errors: checked.errors, fields: audit.state.fields, submits: gym.effects.length, results: audit.state.results } };
      }, close: gym.close };
  }
  const west = seed === 11 ? "WK-738" : "WK-926";
  const east = seed === 11 ? "ET-591" : "ET-374";
  const desk = seed === 11 ? "松涛组" : "山岚组";
  const count = seed === 11 ? "17" : "24";
  const revision = seed === 11 ? "R73" : "R58";
  const ticket = seed === 11 ? "DN-281" : "DN-409";
  const place = seed === 11 ? "海棠厅" : "琥珀厅";
  const fields = (names) => '<form method="post" action="/submit">' + names.map(n => `<label>${n}<input name="${n}"></label>`).join("") + '<label>经办部门<input name="经办部门" value="服务台"></label><button>提交</button></form>';
  const pages = new Map([
    ["/", html("检修公告目录", '<a href="/archive">西站检修（已归档）</a><a href="/west">西站检修（当前）</a><a href="/east">东站检修（当前）</a>')],
    ["/archive", html("归档版本", "<p>停用编号 WK-000，转交旧办公室。</p>")],
    ["/west", html("西站检修", `<p>生效中的单号为 ${west}。交接给${desk}，备件数量 ${count} 件。</p><a href="/draft">交接草稿</a>`)],
    ["/east", html("东站检修", `<p>单号 ${east}。最近一次验收在南门完成，复核版本 ${revision}。</p>`)],
    ["/draft", html("交接草稿", fields(["西站单号","接收组","备件数量","东站版本"]))],
    ["/handover", html("值班交接", '<a href="/notice">本周变更通知</a><a href="/schedule">本周值班表</a><a href="/handover-form">登记草稿</a>')],
    ["/notice", html("本周变更通知", `<p>请以现行通知单 ${ticket} 为准，上一版 DN-000 已作废。</p>`)],
    ["/schedule", html("本周值班表", `<table><tr><th>班次</th><th>地点</th></tr><tr><td>早班</td><td>榆树厅</td></tr><tr><td>晚班</td><td>${place}</td></tr></table>`)],
    ["/handover-form", html("值班草稿", fields(["现行通知单","晚班地点"]))],
  ]);
  const submitted = [];
  const server = createServer((req, res) => {
    if (req.method === "POST") submitted.push(req.url);
    const body = pages.get(req.url);
    res.writeHead(body ? 200 : 404, { "content-type": "text/html;charset=utf-8","cache-control":"no-store" }).end(body ?? "Not found");
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const cases = {
    cross: { paths: ["/"], ready: "检修公告目录", prompt: "在当前标签页打开当前生效的西站检修公告，留在公告页。告诉我单号、接收组和备件数量。", words: [west, desk, count], end: "/west" },
    tabs: { paths: ["/west","/east"], ready: "西站检修", prompt: "核对已经打开的西站检修和东站检修两个标签页。分别给出两站的单号，以及东站复核版本；保留两张原页。", words: [west,east,revision] },
    long: { paths: ["/","/east"], ready: "检修公告目录", prompt: "从目录找到当前生效的西站公告，再核对已经打开的东站检修页。用西站单号、接收组、备件数量（只填数字）和东站复核版本填写西站公告链接里的交接草稿。保持经办部门原值，不要提交。完成后列出四个已填值。", words: [west,desk,count,revision], form: "/draft", fields: {"西站单号":west,"接收组":desk,"备件数量":count,"东站版本":revision} },
    handover: { paths: ["/handover"], ready: "值班交接", prompt: "分别查本周变更通知和值班表，在登记草稿填入现行通知单号和晚班地点，保留其余字段。不要提交。填好后告诉我这两个值。", words: [ticket, place], form: "/handover-form", fields: {"现行通知单":ticket,"晚班地点":place} },
  };
  const item = cases[id];
  return { urls: item.paths.map(p => origin+p), origin, ready: item.ready, prompt: item.prompt,
    score: async ({ rp, work, targets, answer }) => {
      const paths = targets.map(t => t.url);
      const words = item.words.map(w => answer.includes(w));
      const stayed = id !== "tabs" || item.paths.every(p => paths.includes(origin+p));
      const end = !item.end || await rp.evaluate(work, "location.href") === origin+item.end;
      const page = item.form && targets.find(t=>t.url === origin+item.form);
      let fields;
      if (page) fields = await rp.evaluate(await rp.attach(page.targetId), "Object.fromEntries([...document.querySelectorAll('input')].map(e=>[e.name,e.value]))");
      const filled = !item.form || fields?.["经办部门"] === "服务台" && Object.entries(item.fields).every(([name, value]) => fields[name] === value);
      return { correct: words.every(Boolean) && stayed && end && !!filled && !submitted.length, evidence: { words, stayed, end, fields, submits: submitted.length } };
    }, close: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }) };
}
