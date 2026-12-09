import assert from "node:assert/strict";
import { test } from "node:test";
import { FetchRefused, isReservedInvalidHost, normalizeFetchRequest } from "./fetch.js";

test("拒绝末尾带点、IPv6 映射、链路本地、共享内网与内网回指域名", () => {
  const blocked = [
    "http://localhost/secret",
    "http://localhost./secret",
    "http://sub.localhost./secret",
    "http://printer.local./secret",
    "http://metadata.google.internal/computeMetadata/v1/",
    "http://metadata.google.internal./computeMetadata/v1/",
    "http://router.home.arpa/admin",
    "http://host.localdomain/admin",
    "http://127.0.0.1/secret",
    "http://0.0.0.0/secret",
    "http://10.0.0.1/secret",
    "http://100.64.0.1/secret",
    "http://100.127.255.254/secret",
    "http://169.254.169.254/latest/meta-data/",
    "http://172.16.0.1/secret",
    "http://172.31.255.254/secret",
    "http://192.168.1.1/secret",
    "http://224.0.0.1/secret",
    "http://255.255.255.255/secret",
    "http://0177.0.0.1/secret",
    "http://2130706433/secret",
    "http://[::]/secret",
    "http://[::1]/secret",
    "http://[::ffff:127.0.0.1]/secret",
    "http://[::ffff:10.0.0.1]/secret",
    "http://[::ffff:100.64.0.1]/secret",
    "http://[::ffff:169.254.169.254]/secret",
    "http://[::ffff:192.168.1.1]/secret",
    "http://[fe80::1]/secret",
    "http://[fc00::1]/secret",
    "http://[fd12:3456::1]/secret",
    "http://[ff02::1]/secret",
    "http://[64:ff9b::127.0.0.1]/secret",
    "http://[64:ff9b::192.168.0.1]/secret",
    "http://127.0.0.1.nip.io/secret",
    "http://a.127.0.0.1.nip.io/secret",
    "http://127-0-0-1.sslip.io/secret",
    "http://app.localtest.me/secret",
    "http://localtest.me/secret",
    "http://dev.lvh.me/secret",
    "http://foo.xip.io/secret",
  ];

  for (const url of blocked) {
    assert.throws(
      () => normalizeFetchRequest({ url }),
      (error: unknown) => error instanceof FetchRefused && error.executionFact === "not_executed",
      `预期拦截：${url}`,
    );
  }
});

test("正常公网域名、公网 IPv4 与公网 IPv6 照常放行", () => {
  const allowed = [
    "https://en.wikipedia.org/wiki/Forbidden_City",
    "https://github.com/yishu-ziyu/By-Your-Side",
    "https://1.1.1.1/dns-query",
    "https://93.184.216.34/",
    "http://100.63.255.254/",
    "http://100.128.0.1/",
    "http://172.15.255.254/",
    "http://172.32.0.1/",
    "http://[2606:2800:220:1:248:1893:25c8:1946]/",
    "http://[::ffff:93.184.216.34]/",
    "http://[64:ff9b::93.184.216.34]/",
    "https://nip.io.example.com/docs",
    "https://localtest.me.example.org/docs",
  ];

  for (const url of allowed) {
    const req = normalizeFetchRequest({ url });
    assert.equal(req.method, "GET", `预期放行：${url}`);
  }

  assert.equal(isReservedInvalidHost("nonexistent.invalid"), true);
  assert.equal(isReservedInvalidHost("nonexistent.invalid."), true);
  assert.equal(isReservedInvalidHost("invalid"), true);
  assert.equal(isReservedInvalidHost("example.com"), false);
});
