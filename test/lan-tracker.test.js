"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { LanTracker } = require("../lib/lan-tracker");

test("first sighting marks home and fires once", () => {
  const events = [];
  const tracker = new LanTracker({ awayDelay: 1000, onStateChange: (id, home) => events.push([id, home]) });

  tracker.seen("Matteo");
  tracker.seen("Matteo");

  assert.equal(tracker.isHome("Matteo"), true);
  assert.deepEqual(events, [["Matteo", true]]);
});

test("away fires only after the delay with no sighting", () => {
  const events = [];
  const tracker = new LanTracker({ awayDelay: 0, onStateChange: (id, home) => events.push([id, home]) });

  tracker.seen("Sara");
  tracker.checkAway("Sara"); // delay 0: lastSeen is now, but >= 0 always true
  assert.deepEqual(events, [["Sara", true], ["Sara", false]]);
  assert.equal(tracker.isHome("Sara"), false);
});

test("a missed probe inside the delay keeps the person home", () => {
  const events = [];
  const tracker = new LanTracker({ awayDelay: 60000, onStateChange: (id, home) => events.push([id, home]) });

  tracker.seen("Matteo");
  tracker.checkAway("Matteo");

  assert.equal(tracker.isHome("Matteo"), true);
  assert.deepEqual(events, [["Matteo", true]]);
});

test("unknown person is not home", () => {
  const tracker = new LanTracker({});
  assert.equal(tracker.isHome("Nobody"), false);
});
