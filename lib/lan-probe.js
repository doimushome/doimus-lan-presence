"use strict";

const { execFile } = require("node:child_process");
const net = require("node:net");
const os = require("node:os");

// ─── ARP table ────────────────────────────────────────────────────────────────
// The ARP cache is the cheapest possible presence signal: no packet is sent,
// the entry just needs to be fresh. Phones on a home LAN keep a recent entry
// while their Wi-Fi is joined. Sandbox note: inside the plugin container the
// table only covers the container's own subnet view; on host networking
// (production) it is the real LAN table.

// Broadcast and all-zero neighbour entries are not real hosts (the subnet
// broadcast address shows up in `ip neigh` with ff:ff:ff:ff:ff:ff).
function validMac(mac) {
  if (!mac) return false;
  const m = String(mac).toLowerCase();
  return m !== "ff:ff:ff:ff:ff:ff" && m !== "00:00:00:00:00:00";
}

function parseArpOutput(text) {
  const entries = new Map(); // ip -> mac (lowercase)
  for (const line of String(text).split(/\r?\n/)) {
    // Linux `ip neigh`: "192.168.1.42 dev eth0 lladdr aa:bb:cc:dd:ee:ff REACHABLE"
    let m = line.match(/(\d+\.\d+\.\d+\.\d+)\s+dev\s+\S+\s+lladdr\s+([0-9a-fA-F:]+)/);
    if (m && validMac(m[2])) {
      entries.set(m[1], m[2].toLowerCase());
      continue;
    }
    // macOS/BSD `arp -an`: "? (192.168.1.42) at aa:bb:cc:dd:ee:ff on en0 ifscope [ethernet]"
    m = line.match(/\((\d+\.\d+\.\d+\.\d+)\)\s+at\s+([0-9a-fA-F:]+)/);
    if (m && !line.includes("(incomplete)") && validMac(m[2])) {
      entries.set(m[1], m[2].toLowerCase());
    }
  }
  return entries;
}

function readArpTable() {
  return new Promise((resolve) => {
    const commands = [
      ["ip", ["neigh", "show"]],
      ["arp", ["-an"]],
    ];
    let i = 0;
    const tryNext = () => {
      if (i >= commands.length) return resolve(new Map());
      const [cmd, args] = commands[i++];
      execFile(cmd, args, { timeout: 3000 }, (err, stdout) => {
        if (err || !stdout) return tryNext();
        resolve(parseArpOutput(stdout));
      });
    };
    tryNext();
  });
}

// ─── TCP probe ────────────────────────────────────────────────────────────────
// A connect to a port phones keep open (and one plain HTTP GET for the ones
// that don't) answers "something is at this address" without needing ICMP
// privileges the sandbox may not grant.

function tcpConnectable(ip, port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
    socket.connect(port, ip);
  });
}

// Phones answer ICMP ping while awake but drop it in doze; a TCP connect to
// 80/443 is answered by their network stack even then on most devices.
async function probeHost(ip) {
  if (await tcpConnectable(ip, 443)) return true;
  return tcpConnectable(ip, 80);
}

// ─── Subnets ──────────────────────────────────────────────────────────────────

function isPrivateIPv4(address) {
  const octets = String(address).split(".").map(Number);
  const in10 = octets[0] === 10;
  const in172 = octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31;
  const in192 = octets[0] === 192 && octets[1] === 168;
  return in10 || in172 || in192;
}

function interfacePrefixes() {
  const set = new Set();
  for (const [name, addresses] of Object.entries(os.networkInterfaces())) {
    if (/^(lo|docker\d*|br-|veth|virbr)/.test(name)) continue;
    for (const address of addresses || []) {
      if (address.family !== "IPv4" && address.family !== 4) continue;
      if (address.internal) continue;
      if (!isPrivateIPv4(address.address)) continue;
      set.add(address.address.replace(/\.\d+$/, ""));
    }
  }
  return Array.from(set);
}

// /24 prefixes worth sweeping: the host's own interfaces first (production
// runs host-networked), then the well-known home ranges as fallback.
function detectSubnets() {
  const set = new Set(interfacePrefixes());
  for (const p of ["192.168.1", "192.168.0", "192.168.2", "10.0.0", "10.0.1"]) {
    set.add(p);
  }
  return Array.from(set);
}

// The /24 this process sits on. Unlike the device plugins, presence *wants*
// this subnet — the phones are on it. Virtual/container bridges are skipped so
// a host with both docker0 and a physical NIC reports the real LAN; in a
// bridge-only container the well-known home prefixes in detectSubnets remain
// the fallback.
function ownSubnet() {
  return interfacePrefixes()[0] || null;
}

// Walk a /24, probing in batches, until the budget runs out.
async function sweepSubnet(prefix, probe, budgetMs, batchSize = 64) {
  const deadline = Date.now() + budgetMs;
  const found = [];
  for (let start = 1; start <= 254; start += batchSize) {
    if (Date.now() >= deadline) break;
    const batch = [];
    for (let i = start; i < Math.min(start + batchSize, 255); i++) {
      batch.push(prefix + "." + i);
    }
    const results = await Promise.all(batch.map(probe));
    results.forEach((alive, idx) => {
      if (alive) found.push(batch[idx]);
    });
  }
  return found;
}

// Active host discovery for one /24. A bare TCP-connect sweep misses phones:
// they keep no listening ports, so every connect fails even while they are
// awake on Wi-Fi and answering ARP. The connect attempts still make the kernel
// ARP for each address, so after the sweep the neighbour table lists every
// live host — including randomized-MAC phones. Merge those ARP entries with
// the TCP-open devices and return IP+MAC candidates.
async function discoverSubnet(prefix, { budgetMs = 14000, batchSize = 64 } = {}) {
  const tcpAlive = await sweepSubnet(prefix, probeHost, budgetMs, batchSize);
  const arp = await readArpTable();

  const hosts = new Map(); // ip -> {ip, mac}
  for (const [ip, mac] of arp) {
    if (!ip.startsWith(prefix + ".")) continue;
    const lastOctet = Number(ip.slice(ip.lastIndexOf(".") + 1));
    if (!Number.isInteger(lastOctet) || lastOctet === 0 || lastOctet === 255) continue;
    hosts.set(ip, { ip, mac });
  }
  // Routed/bridge case: a TCP-open device with no on-link ARP entry.
  for (const ip of tcpAlive) {
    if (!hosts.has(ip)) hosts.set(ip, { ip, mac: arp.get(ip) || null });
  }

  return [...hosts.values()];
}

module.exports = {
  parseArpOutput,
  readArpTable,
  tcpConnectable,
  probeHost,
  isPrivateIPv4,
  detectSubnets,
  ownSubnet,
  sweepSubnet,
  discoverSubnet,
};
