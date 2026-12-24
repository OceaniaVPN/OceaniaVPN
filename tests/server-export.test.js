import test from "node:test";
import assert from "node:assert/strict";
import { parseJson } from "../src/parsers.js";
import { parseSubscriptionServerUris, splitServerUris, formatServerGroup } from "../src/server-export.js";

test("JSON with multiple Xray outbounds becomes a URI group", () => {
  const input = {
    outbounds: [
      {
        tag: "Node BS",
        protocol: "vless",
        settings: { address: "edge.example", port: 443, id: "00000000-0000-4000-8000-000000000001" },
        streamSettings: { network: "ws", wsSettings: { path: "/tunnel", headers: { Host: "cdn.example" } }, security: "tls", tlsSettings: { serverName: "cdn.example" } }
      },
      {
        tag: "Node CHS",
        protocol: "trojan",
        settings: { servers: [{ address: "secure.example", port: 443, password: "example-secret" }] },
        streamSettings: { network: "tcp", security: "tls", tlsSettings: { serverName: "secure.example" } }
      },
      { tag: "direct", protocol: "freedom", settings: {} }
    ]
  };

  const result = parseJson(JSON.stringify(input));
  assert.equal(result.ok, true);
  assert.equal(result.uris.length, 2);
  assert.ok(result.uris.some(uri => uri.startsWith("vless://")));
  assert.ok(result.uris.some(uri => uri.startsWith("trojan://")));
});

test("JSON server groups split into BS and CHS without dropping entries", () => {
  const input = [
    "vless://uuid@bs.example:443#%F0%9F%87%B7%F0%9F%87%BA%20BS%20Node",
    "vless://uuid@chs.example:443#CHS%20Node",
    "trojan://secret@black.example:443#ЧС",
    "vless://uuid@bs.example:443#%F0%9F%87%B7%F0%9F%87%BA%20BS%20Node"
  ];

  const groups = splitServerUris(input);
  assert.equal(groups.BS.length, 1);
  assert.equal(groups.CHS.length, 2);
});

test("server group output is a multiline Happ-compatible subscription", () => {
  const content = formatServerGroup("BS", [
    "vless://uuid@one.example:443#One",
    "vless://uuid@two.example:443#Two"
  ]);
  assert.match(content, /# Group: BS/);
  assert.match(content, /vless:\/\/uuid@one\.example:443/);
  assert.match(content, /vless:\/\/uuid@two\.example:443/);
  assert.ok(content.split("\n").length >= 5);
});


test("subscription JSON with several Xray outbounds parses into a multiline URI group", () => {
  const json = JSON.stringify({
    outbounds: [
      {
        tag: "Node One",
        protocol: "vless",
        settings: {
          address: "one.example",
          port: 443,
          id: "00000000-0000-4000-8000-000000000001"
        },
        streamSettings: {
          network: "ws",
          wsSettings: { path: "/ws", headers: { Host: "cdn.example" } },
          security: "tls",
          tlsSettings: { serverName: "cdn.example" }
        }
      },
      {
        tag: "Node Two",
        protocol: "trojan",
        settings: {
          servers: [{ address: "two.example", port: 443, password: "example-secret" }]
        },
        streamSettings: {
          network: "tcp",
          security: "tls",
          tlsSettings: { serverName: "two.example" }
        }
      }
    ]
  });

  const parsed = parseSubscriptionServerUris("#profile-title: test\\n" + json);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.uris.length, 2);
  assert.ok(parsed.uris[0].includes("://"));
  assert.ok(parsed.uris[1].includes("://"));
});
