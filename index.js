"use strict";

const dns = require("node:dns");
const {
  readArpTable,
  probeHost,
  detectSubnets,
  ownSubnet,
  discoverSubnet,
} = require("./lib/lan-probe");
const { LanTracker } = require("./lib/lan-tracker");

// ─── State ────────────────────────────────────────────────────────────────────

let savedApi = null;
let log = null;
let tracker = null;
let probeTimer = null;
let debugEnabled = false;
let disposeAction = null;

// person name -> learned MAC (lowercase), refreshed whenever ARP shows a
// different MAC at the person's IP. Phones rotate their Wi-Fi MAC; the IP
// they hold on *this* network is the stable half, so the MAC is a learned
// label, never the probe target.
const learnedMacs = new Map();

// ─── Helpers ──────────────────────────────────────────────────────────────────

// Slug of a person name — the shared person_id convention the hub aggregator
// and the other presence feeders use to recognise the same person.
function makePersonId(name) {
  return String(name)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function makeDeviceId(name) {
  return `lan-${makePersonId(name)}`;
}

function normalizeMac(mac) {
  return mac ? String(mac).toLowerCase() : null;
}

function pushPersonState(name) {
  const id = makeDeviceId(name);
  savedApi.updateDeviceState(id, {
    occupancy: tracker.isHome(name) ? 1 : 0,
  });
}

function personConfig(config) {
  return (config.people || []).filter((p) => p && p.name && p.ip);
}

// One probe cycle: ARP first (free — entries exist for phones that recently
// talked), then a direct probe for anyone ARP did not cover. A person counts
// as seen when either answers.
async function runProbeCycle(config) {
  if (!tracker || !savedApi) return;
  const people = personConfig(config);
  if (people.length === 0) return;

  const arp = await readArpTable();
  for (const person of people) {
    const mac = arp.get(person.ip);
    if (mac && learnedMacs.get(person.name) !== normalizeMac(mac)) {
      // MAC rotated under the same IP (or first sighting): re-learn quietly.
      if (learnedMacs.has(person.name)) {
        debugEnabled && log("debug", `${person.name}: MAC rotated at ${person.ip} -> ${mac}`);
      }
      learnedMacs.set(person.name, normalizeMac(mac));
    }

    let alive = arp.has(person.ip);
    if (!alive) {
      alive = await probeHost(person.ip);
    }
    if (alive) {
      tracker.seen(person.name);
    } else {
      tracker.checkAway(person.name);
    }
    pushPersonState(person.name);
  }
}

// ─── Actions ──────────────────────────────────────────────────────────────────

// Reverse DNS / mDNS name for a candidate. Never rejects and always settles
// within its timeout: one slow PTR lookup must not eat the hub's 20s action
// budget and truncate the candidate list.
function reverseDns(ip) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), 1200);
    timer.unref();
    dns.reverse(ip, (err, hostnames) => {
      if (err || !hostnames || hostnames.length === 0) return finish(null);
      finish(hostnames[0].replace(/\.$/, ""));
    });
  });
}

// The config form's Scan button: sweep the home subnet(s) and list what
// answers, so a phone can be claimed by name without hunting its IP in the
// router. Each candidate is { ip, mac, hostname } — hostname is the mDNS /
// reverse-DNS name when the phone answers to one (often literally the device
// name, e.g. "alexs-iphone.local").
async function scanLan() {
  const budgetMs = 14000; // inside the hub's 20s action limit
  const own = ownSubnet();
  const prefixes = own ? [own, ...detectSubnets().filter((p) => p !== own)] : detectSubnets();

  // First productive prefix is the connected LAN (host networking). Discovery
  // is ARP-aware, so phones with no open ports are included, not just servers.
  const found = new Map(); // ip -> {ip, mac}
  for (const prefix of prefixes) {
    const hosts = await discoverSubnet(prefix, { budgetMs });
    if (hosts.length === 0) continue;
    for (const h of hosts) {
      if (!found.has(h.ip)) found.set(h.ip, h);
    }
    break;
  }

  // PTR/mDNS lookups in parallel, each bounded by reverseDns's own timeout so
  // DNS can never truncate or hang the action result.
  const candidates = await Promise.all(
    [...found.values()].map(async (h) => {
      const hostname = await reverseDns(h.ip);
      const short = hostname ? hostname.split(".")[0] : null;
      return {
        ...h,
        hostname,
        // The config-form discover picker renders labelKey; phones often have
        // no PTR/mDNS name, so fall back to the IP rather than a blank row.
        label: short ? `${short} · ${h.ip}` : h.ip,
      };
    }),
  );
  return { candidates };
}

// Prove the plugin can probe the LAN: answer for the first configured person.
async function testConfig() {
  const config = savedApi.getConfig ? savedApi.getConfig() : {};
  const people = personConfig(config || {});
  if (people.length === 0) {
    return { ok: false, message: "No people configured yet — add a person and pick their phone from Scan." };
  }
  const first = people[0];
  const alive = (await readArpTable()).has(first.ip) || (await probeHost(first.ip));
  return alive
    ? { ok: true, message: `${first.name}'s phone answers at ${first.ip}.` }
    : { ok: false, message: `No answer from ${first.name}'s phone at ${first.ip} (it may be asleep or away).` };
}

// ─── Plugin entry ─────────────────────────────────────────────────────────────

module.exports = {
  start(config, api) {
    savedApi = api;
    debugEnabled = !!config.debug;
    log = (level, msg) => api.log(level, `[LanPresence] ${msg}`);

    log("info", "Starting LAN Presence plugin...");

    disposeAction = api.onAction(async (action) => {
      switch (action) {
        case "scanLan":
          return scanLan();
        case "testConfig":
          return testConfig();
        default:
          throw new Error(`unknown action: ${action}`);
      }
    });

    const awayDelay = (config.awayDelay || 180) * 1000;
    tracker = new LanTracker({
      awayDelay,
      onStateChange: (personId, home) => {
        log("info", `${personId}: ${home ? "home" : "away"}`);
        pushPersonState(personId);
      },
    });

    const people = personConfig(config);
    for (const person of people) {
      const personId = makePersonId(person.name);
      api.registerDevice({
        id: makeDeviceId(person.name),
        name: person.name,
        type: "presence_sensor",
        capabilities: ["occupancy", "presence_feeder"],
        state: { occupancy: 0 },
        // person_id (in metadata) is the cross-feeder identity: the hub
        // aggregator counts a person once even when several feeders
        // (BLE, LAN) each publish an occupancy sensor for them.
        metadata: {
          person_id: personId,
          source: "lan",
          activity: {
            occupancy: { label: "Occupancy" },
          },
          ui: {
            sections: [
              {
                title: "Presence",
                rows: [{ type: "value", key: "occupancy", label: "Present" }],
              },
            ],
          },
        },
      });
      log("info", `Registered: ${person.name} (${makeDeviceId(person.name)}, ip ${person.ip})`);
    }

    if (people.length === 0) {
      log("warn", "No people configured. Add people in the plugin settings.");
      return;
    }

    const intervalMs = (config.probeInterval || 60) * 1000;
    log("info", `Probe interval: ${config.probeInterval || 60}s`);

    runProbeCycle(config).catch((e) => log("error", `Initial probe: ${e.message}`));
    probeTimer = setInterval(() => {
      runProbeCycle(config).catch((e) => log("error", `Probe: ${e.message}`));
    }, intervalMs);
    probeTimer.unref();
  },

  stop() {
    if (probeTimer) {
      clearInterval(probeTimer);
      probeTimer = null;
    }
    if (disposeAction) {
      disposeAction();
      disposeAction = null;
    }
    if (tracker) {
      tracker.resetAll();
      tracker = null;
    }
    learnedMacs.clear();
    savedApi = null;
    log = null;
  },

  setConfig(config) {
    const api = savedApi;
    if (!api) return;
    this.stop();
    this.start(config, api);
  },
};
