import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyRequest, needsRequestConfirm } from "./request-confirm.js";
import { confirmCopy } from "./send-confirm-copy.js";
import { describeTimeout } from "./timeouts.js";
import { liveStatus, runMetaLine, LIVE_ESCALATE_MS } from "./run-status.js";

test("POST 不靠地址或正文猜只读，统一要确认", () => {
  const ieee = {
    method: "POST",
    url: "https://ieeexplore.ieee.org/rest/search",
    body: JSON.stringify({ queryText: '"A Comprehensive Study on Cross-View Gait"', highlight: true }),
  };
  const send = { method: "POST", url: "https://mail.example/api/messages", body: JSON.stringify({ text: "hi" }) };
  const gqlQuery = { method: "POST", url: "https://app.example/graphql", body: JSON.stringify({ query: "query { viewer { id } }" }) };
  const gqlMut = { method: "POST", url: "https://app.example/graphql", body: JSON.stringify({ query: "mutation { send(id:1) }" }) };
  const unknown = { method: "POST", url: "https://shop.example/api/v2/cart", body: "{}" };
  const issue = { method: "POST", url: "https://api.github.com/repos/a/b/issues", body: JSON.stringify({ title: "New issue", body: "body" }) };
  const queryOutsideGraphql = { method: "POST", url: "https://api.github.com/repos/a/b/issues", body: JSON.stringify({ title: "New issue", body: "query" }) };
  const get = { method: "GET", url: "https://ieeexplore.ieee.org/rest/search?q=gait" };

  assert.equal(classifyRequest(ieee).intent, "unknown");
  assert.equal(classifyRequest(ieee).confirm, true);
  assert.equal(classifyRequest(ieee).query, '"A Comprehensive Study on Cross-View Gait"');
  assert.equal(classifyRequest(gqlQuery).confirm, true);
  assert.equal(classifyRequest(send).intent, "unknown");
  assert.equal(classifyRequest(send).confirm, true);
  assert.equal(classifyRequest(gqlMut).intent, "unknown");
  assert.equal(classifyRequest(unknown).intent, "unknown");
  assert.equal(classifyRequest(unknown).confirm, true);
  assert.equal(classifyRequest(issue).intent, "unknown");
  assert.equal(classifyRequest(issue).confirm, true);
  assert.equal(classifyRequest(queryOutsideGraphql).intent, "unknown");
  assert.equal(classifyRequest(queryOutsideGraphql).confirm, true);
  assert.equal(classifyRequest(get).confirm, false);
  assert.equal(needsRequestConfirm(ieee), true);
  assert.equal(needsRequestConfirm(send), true);
});

test("确认卡标题是人话，JSON 只进技术细节", () => {
  const body = JSON.stringify({ queryText: '"A Comprehensive Study on Cross-View Gait"', highlight: true });
  const searchCard = confirmCopy({
    host: "ieeexplore.ieee.org",
    label: "POST /rest/search",
    content: body,
    route: "request",
    method: "POST",
    path: "/rest/search",
    body,
  });
  assert.equal(searchCard.kind, "request");
  assert.match(searchCard.headline, /IEEE Xplore/);
  assert.match(searchCard.headline, /提交/);
  assert.doesNotMatch(searchCard.headline, /POST|\/rest\/|\{/);
  assert.equal(searchCard.yes, "允许提交");
  assert.ok(searchCard.quote?.includes("Comprehensive Study"));
  assert.equal(searchCard.tech?.path, "/rest/search");

  const sendCard = confirmCopy({ host: "mail.example", label: "发送", content: "周五下午三点开会。", route: "click" });
  assert.equal(sendCard.kind, "send");
  assert.equal(sendCard.yes, "发送");
  assert.equal(sendCard.no, "先不发");
  assert.match(sendCard.headline, /「发送」/);
  assert.equal(sendCard.quote, "周五下午三点开会。");

  const netCard = confirmCopy({ host: "en.wikipedia.org", label: "GET /robots.txt", route: "request", kind: "network", method: "GET", path: "/robots.txt" });
  assert.equal(netCard.kind, "network");
  assert.match(netCard.headline, /en\.wikipedia\.org/);
  assert.match(netCard.impact ?? "", /本机代理/);
  assert.equal(netCard.yes, "允许访问");
  assert.equal(netCard.no, "先不要");
  assert.equal(netCard.tech?.method, "GET");
  assert.equal(netCard.tech?.path, "/robots.txt");
});

test("超时原文收成带耗时的中文", () => {
  const first = describeTimeout("first response timeout: openai/gpt sent nothing within 15 s");
  assert.ok(first);
  assert.equal(first.kind, "model");
  assert.match(first.copy, /15 秒/);
  assert.doesNotMatch(`${first.title}${first.copy}`, /timeout|sent nothing/i);

  const tool = describeTimeout('Tool call "click" timed out after 30000ms');
  assert.ok(tool);
  assert.equal(tool.kind, "tool");
  assert.match(tool.copy, /30 秒/);

  const stall = describeTimeout("stream idle timeout: x sent nothing for 30 s mid-response");
  assert.ok(stall);
  assert.match(stall.copy, /30 秒/);
});

test("过程行 10 秒内写正在做，超过才升级", () => {
  const live = liveStatus({ step: "搜索论文标题", from: 0, now: LIVE_ESCALATE_MS });
  assert.deepEqual(live, { title: "正在：搜索论文标题", time: "10 秒" });
  const stuck = liveStatus({ step: "搜索论文标题", from: 0, now: LIVE_ESCALATE_MS + 1000 });
  assert.equal(stuck?.title, "仍在处理");
  assert.match(stuck?.time ?? "", /已 /);
  assert.equal(runMetaLine(21, 7), "已试了 21 步，其中 7 次没做成，已换别的方法");
  assert.equal(runMetaLine(2, 0), null);
  assert.equal(runMetaLine(1, 1), null);
});
