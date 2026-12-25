import test from "node:test";
import assert from "node:assert/strict";
import { buildProfileExport } from "../src/profile-export.js";
import { parseJson } from "../src/parsers.js";

const VLESS = "vless://00000000-0000-4000-8000-000000000001@edge.example:443?security=tls&type=tcp#Edge";

test("URI subscriptions export as both URI text and generated Xray JSON", () => {
  const result = buildProfileExport("#profile-title: test\n" + VLESS + "\n");
  assert.equal(result.uri, VLESS);
  assert.equal(result.uriCount, 1);
  assert.equal(result.jsonCount, 1);
  const parsed = parseJson(result.json);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.uris.length, 1);
});

test("raw Xray JSON stays JSON and also converts recognised servers to URI", () => {
  const input = {
    remarks: "Example",
    outbounds: [{
      tag: "Edge",
      protocol: "vless",
      settings: { address: "edge.example", port: 443, id: "00000000-0000-4000-8000-000000000001" },
      streamSettings: { network: "tcp", security: "tls", tlsSettings: { serverName: "edge.example" } }
    }, { tag: "direct", protocol: "freedom" }],
    routing: { domainStrategy: "AsIs", rules: [{ type: "field", domain: ["example.org"] }] }
  };
  const result = buildProfileExport(JSON.stringify(input));
  assert.deepEqual(JSON.parse(result.json), input);
  assert.match(result.uri, /^vless:\/\//);
  assert.equal(result.uriCount, 1);
});

test("Hiddify JSON is preserved and its server URLs are exported as URI", () => {
  const input = { configs: [{ url: VLESS }] };
  const result = buildProfileExport(JSON.stringify(input));
  assert.deepEqual(JSON.parse(result.json), input);
  assert.equal(result.uri, VLESS);
});

test("encoded raw JSON subscription markers are decoded for both exports", () => {
  const raw = JSON.stringify({ outbounds: [{
    tag: "Edge",
    protocol: "vless",
    settings: { address: "edge.example", port: 443, id: "00000000-0000-4000-8000-000000000001" }
  }] });
  const encoded = Buffer.from(raw, "utf8").toString("base64");
  const result = buildProfileExport("#x-raw-json-config-b64:" + encoded + "\n");
  assert.deepEqual(JSON.parse(result.json), JSON.parse(raw));
  assert.match(result.uri, /^vless:\/\//);
});

test("JSON without VPN server entries remains exportable as JSON but has no URI", () => {
  const input = { title: "regular data", options: { enabled: true } };
  const result = buildProfileExport(JSON.stringify(input));
  assert.deepEqual(JSON.parse(result.json), input);
  assert.equal(result.uri, "");
  assert.equal(result.uriCount, 0);
});

test("Clash-style JSON proxies arrays also export as URI", () => {
  const input = {
    proxies: [
      { type: "vless", name: "Edge", server: "edge.example", port: 443, uuid: "00000000-0000-4000-8000-000000000001" },
      { type: "ss", name: "Backup", server: "backup.example", port: 8388, cipher: "aes-128-gcm", password: "example-secret" }
    ]
  };
  const result = buildProfileExport(JSON.stringify(input));
  assert.equal(result.uriCount, 2);
  assert.match(result.uri, /vless:\/\//);
  assert.match(result.uri, /ss:\/\//);
});

test("URI protocols not supported by Happ JSON remain available in generic JSON form", () => {
  const uri = "hysteria2://password@edge.example:443?sni=edge.example#Edge";
  const result = buildProfileExport(uri);
  assert.equal(result.uri, uri);
  const parsed = parseJson(result.json);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.uris[0], uri);
});

test("arrays of Hiddify JSON documents expose their nested URI entries", () => {
  const input = [{ configs: [{ url: VLESS }] }];
  const result = buildProfileExport(JSON.stringify(input));
  assert.equal(result.uri, VLESS);
  assert.deepEqual(JSON.parse(result.json), input);
});
