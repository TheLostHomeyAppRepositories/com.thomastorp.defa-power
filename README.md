# DEFA Power for Homey

<p align="center">
  <img src="docs/images/overview.png" alt="DEFA Power for Homey: the charger reports to CloudCharge, which Homey reads and controls" width="100%">
</p>

<p>
  <a href="https://homey.app/a/com.thomastorp.defa-power/"><img src="docs/images/badge-homey.svg" alt="Homey: App Store"></a>
  <img src="https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2Fthotorp%2Fhomey-defa-power%2Fmain%2Fapp.json&query=%24.version&label=version&color=2ea44f" alt="App version">
  <img src="https://img.shields.io/badge/Homey%20Pro-%E2%89%A5%2012.4.5-475569" alt="Requires Homey Pro 12.4.5 or newer">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="License: MIT"></a>
</p>

**[Installation](#installation)** · **[Screenshots](#screenshots)** · **[Flow cards](#flow-cards)** · **[Charging current](#charging-current)** · **[How it works](docs/HOW_IT_WORKS.md)** · **[Development](#development)**

**DEFA Power for Homey** monitors and controls a DEFA Power or eRange charger through
DEFA's CloudCharge service. You see power and energy as they happen, and decide in a Flow
when and how fast the car charges.

> [!IMPORTANT]
> This is an unofficial app. The CloudCharge API is reverse-engineered and undocumented,
> and may stop working without notice. CloudCharge also allows only **one active session per
> app**, so sign in to Homey as the app you do *not* use on your phone. See [Installation](#installation).

## Highlights

- **Live readings.** Power, total energy and energy for the session, every 10 seconds while
  the car is charging.
- **Full control.** Start, stop, restart, eco mode, and charge now regardless of the schedule.
- **Charging current.** Set the current in amps, straight to the charger on your own network.
- **Plug & Charge and offline charging.** Turned on and off from Homey.
- **Errors as triggers.** A Flow can tell you when the charger reports an error, and when it clears.
- **13 languages.**

## Installation

1. Install [DEFA Power from the Homey App Store](https://homey.app/a/com.thomastorp.defa-power/).
2. Add the charger, enter your mobile number and type in the code from the SMS.
3. If you use the DEFA Power app on your phone, open the app settings in Homey and pick the
   other app slot for the login. Otherwise the two keep signing each other out.

The login lives in the app settings and is shared by all your chargers. After a new login
they become available again by themselves.

## Screenshots

<p>
  <a href="docs/screenshots/device.png"><img src="docs/screenshots/device.png" alt="Charger status" width="250"></a>
</p>

The device with no car connected. Charging current, Plug & Charge and offline charging
appear as controls once local control is enabled in the device settings.

## Flow cards

| Type | Card |
| --- | --- |
| Trigger | A car is plugged in, The car is unplugged |
| Trigger | A charging session ends |
| Trigger | The charger status changes |
| Trigger | The charger reports an error, The error is cleared |
| Trigger | Eco mode, Plug & Charge or offline charging is turned on or off |
| Condition | A car is / isn't plugged in |
| Condition | Eco mode is / isn't active |
| Condition | Plug & Charge or offline charging is / isn't enabled |
| Condition | The charger has / doesn't have an error |
| Action | Turn eco mode on or off, Charge now, ignoring smart charging |
| Action | Set the charging current |
| Action | Turn Plug & Charge or offline charging on or off |
| Action | Restart the charger, Refresh the charger data |

Starting and stopping, and the trigger for when charging starts, use Homey's own cards for
EV chargers.

## Charging current

CloudCharge **cannot** set a current limit on this charger.
`/connector/{id}/maxcurrent/alternatives` answers `404 CAPABILITY_NOT_FOUND`, and
the charger itself reports `capabilities.maxPower: false`. The same holds for
load balancing and manual charging schedules: `/schedule/active-settings`
reports only `capable: ["ECOMODE"]`.

But the charger's own configurator can. Turn on **Control the charging current
locally** in the device settings and fill in the charger's IP address and PIN,
and the `defa_charge_current` capability appears, along with the flow card "Set
the charging current to X A".

The limits come from the configurator's own schema:

| Field | Limits |
| --- | --- |
| `maxTotalChargeCurrent` | integer, min 7 A, `lessOrEqual` the main fuse |
| `connectors[].maxCurrent` | integer, 6–32 A |

The effective limit is the lower of the two, and the slider is ranged
accordingly at startup. On a 50 A installation with one Gen2 charge point that
comes out to 7–32 A.

**This is a commissioning endpoint, not a runtime knob.** `/set-homeCLU` takes
the whole configuration (network type, fuse size, phase wiring), so the app
always reads fresh, changes only the current, and writes the rest back
unchanged. In addition:

- the write is skipped if the value is already the same
- values outside the schema's limits are rejected before any network call
- an incompletely read configuration aborts the write
- the installation parameters are stored on the first read, and a write aborts
  if they have changed since

Use it for a few changes a day, such as day and night, or when the heat pump draws a lot,
not for load balancing every minute.

## Development

```bash
node --test
```

```bash
homey app validate --level publish
```

```bash
homey app run --remote
```

`--remote` uploads to the Homey. Without the flag, CLI v4 builds into a local
Docker container.

Note that `env.json` is not delivered on Homey Pro 13.4.0: `this.homey.env`
arrives silently empty. The session is therefore stored in the app settings,
with the constants in [`lib/cloudcharge-config.js`](lib/cloudcharge-config.js) as
a fallback.

How the app talks to CloudCharge, and the traps along the way, is described in
[docs/HOW_IT_WORKS.md](docs/HOW_IT_WORKS.md). Version history is in
[.homeychangelog.json](.homeychangelog.json).

## Credits

The API mapping builds on [Bebbssos/ha-defa-power](https://github.com/Bebbssos/ha-defa-power),
the Home Assistant integration. The CloudCharge API is unofficial and may change
without notice.

## Disclaimer

This is not made by, affiliated with, or endorsed by DEFA. "DEFA", "DEFA Power", "eRange"
and "CloudCharge" are trademarks of DEFA and are used here only to describe what the app
talks to. The Homey logo is a trademark of Athom B.V. Use at your own risk, without
warranty.

## License

MIT, see [LICENSE](LICENSE). Trademarks and third-party references are listed in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
