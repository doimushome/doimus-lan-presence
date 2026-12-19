"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { parseArpOutput, isPrivateIPv4 } = require("../lib/lan-probe");

test("parses Linux ip neigh output", () => {
  const out = [
    "192.168.1.1 dev eth0 lladdr 00:11:22:33:44:55 REACHABLE",
    "192.168.1.42 dev eth0 lladdr AA:BB:CC:DD:EE:FF STALE",
    "192.168.1.43 dev eth0 FAILED",
  ].join("\n");
  const table = parseArpOutput(out);
  assert.equal(table.get("192.168.1.1"), "00:11:22:33:44:55");
  assert.equal(table.get("192.168.1.42"), "aa:bb:cc:dd:ee:ff");
  assert.equal(table.has("192.168.1.43"), false);
});

test("parses macOS arp -an output and skips incomplete entries", () => {
  const out = [
    "? (192.168.1.42) at aa:bb:cc:dd:ee:ff on en0 ifscope [ethernet]",
    "? (192.168.1.99) at (incomplete) on en0 ifscope [ethernet]",
  ].join("\n");
  const table = parseArpOutput(out);
  assert.equal(table.get("192.168.1.42"), "aa:bb:cc:dd:ee:ff");
  assert.equal(table.has("192.168.1.99"), false);
});

test("skips broadcast and all-zero neighbour entries", () => {
  const out = [
    "192.168.1.255 dev eth0 lladdr ff:ff:ff:ff:ff:ff REACHABLE",
    "192.168.1.0 dev eth0 lladdr 00:00:00:00:00:00 REACHABLE",
    "192.168.1.42 dev eth0 lladdr aa:bb:cc:dd:ee:ff REACHABLE",
  ].join("\n");
  const table = parseArpOutput(out);
  assert.equal(table.has("192.168.1.255"), false);
  assert.equal(table.has("192.168.1.0"), false);
  assert.equal(table.get("192.168.1.42"), "aa:bb:cc:dd:ee:ff");
});

test("isPrivateIPv4 covers RFC1918 only", () => {
  assert.equal(isPrivateIPv4("192.168.1.5"), true);
  assert.equal(isPrivateIPv4("10.0.0.5"), true);
  assert.equal(isPrivateIPv4("172.20.1.5"), true);
  assert.equal(isPrivateIPv4("172.32.1.5"), false);
  assert.equal(isPrivateIPv4("8.8.8.8"), false);
});
