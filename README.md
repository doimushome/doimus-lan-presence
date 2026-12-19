# doimus-lan-presence

LAN-based home presence for Doimus. The plugin probes each tracked person's
phone on the home Wi-Fi and publishes a `presence_sensor` per person with an
`occupancy` state and the `presence_feeder` capability marking it as a person
presence source for the hub's household count; this plugin only senses.

Use it alongside or instead of `doimus-ble-presence`. Both feeders tag their
sensor with the same `person_id` (the slug of the person's name), and the hub
counts a person once even when both transports see them — home when *either*
transport does.

## How a phone is found

- **Scan** in the plugin settings sweeps the home subnet and lists what
  answers with its current IP, MAC, and hostname (often the phone's own name,
  e.g. `alexs-iphone.local`). Pick your phone there — no router hunting.
- The probe cycle checks the host ARP table first (free, no packets sent),
  then TCP-probes configured IPs directly.

## Configuration

| Field | Default | Notes |
| --- | --- | --- |
| People → Name | — | Sensor name; also the `person_id` slug shared with other feeders. |
| People → Phone IP | — | The phone's address on home Wi-Fi. Rotating Wi-Fi MACs don't matter — the MAC is re-learned silently whenever it changes under the same IP. |
| Probe Interval | 60s | How often each phone is checked. |
| Away Delay | 180s | Unanswered time before marked away. Phones doze and drop Wi-Fi briefly, so this spans several probes. |

## License

MIT — see [LICENSE.md](./LICENSE.md).
