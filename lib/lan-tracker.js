"use strict";

/**
 * LAN Tracker — last-seen hysteresis for phone IPs.
 *
 * One entry per person. A probe is only a sighting while it answers, so the
 * state machine is simpler than the BLE tracker's RSSI version:
 *
 *   unknown → home   (first answering probe)
 *   home    → away   (awayDelay since the last answering probe)
 *   away    → home   (first answering probe again)
 *
 * Notifications come only from transitions. The away delay is sized in
 * probe cycles: phones drop Wi-Fi in doze and miss probes while still home,
 * so one missed probe must never read as a departure.
 */

class LanTracker {
  /**
   * @param {object} opts
   * @param {number} opts.awayDelay    - ms unseen before confirming away (default 180000)
   * @param {function} opts.onStateChange - (personId, home)
   */
  constructor({ awayDelay = 180000, onStateChange = () => {} } = {}) {
    this.awayDelay = awayDelay;
    this.onStateChange = onStateChange;
    this._people = new Map(); // id -> { home, lastSeenAt }
  }

  _person(id) {
    let p = this._people.get(id);
    if (!p) {
      p = { home: false, lastSeenAt: 0 };
      this._people.set(id, p);
    }
    return p;
  }

  /** A probe answered for this person. */
  seen(id) {
    const p = this._person(id);
    p.lastSeenAt = Date.now();
    if (!p.home) {
      p.home = true;
      this.onStateChange(id, true);
    }
  }

  /** Re-evaluate the away transition for a person whose probe just failed. */
  checkAway(id) {
    const p = this._people.get(id);
    if (!p || !p.home) return;
    if (Date.now() - p.lastSeenAt >= this.awayDelay) {
      p.home = false;
      this.onStateChange(id, false);
    }
  }

  isHome(id) {
    const p = this._people.get(id);
    return !!p && p.home;
  }

  resetAll() {
    this._people.clear();
  }
}

module.exports = { LanTracker };
