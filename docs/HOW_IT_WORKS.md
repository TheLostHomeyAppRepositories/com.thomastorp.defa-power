# How it works

[← Back to the README](../README.md)

## Why cloud and not the local network

The charger's local web interface (the CLU Commissioning tool, Flask on port 80)
is a *commissioning tool*. It exposes `/get-status`, `/get-homeCLU`,
`/set-homeCLU`, `/set-wan` and PIN handling: distribution-network
type, fuse size and Wi-Fi. There is no power, energy, charging status or
start/stop there. So all control goes through CloudCharge:

```
https://prod.cloudcharge.se/services/user
x-authorization: <token>
x-user: <user-id>
```

## Where each value comes from

| Capability | Source |
| --- | --- |
| `measure_power` | `powerConsumption` from `/connector/{id}/operationaldata` (kW → W) |
| `meter_power` | `meterValue`, total kWh |
| `defa_session_energy` | `transactionMeterValue`, kWh this session |
| `evcharger_charging_state` | `ocpp.chargingState` + `ocpp.status` |
| `defa_status`, `defa_charging_state` | same, but at full detail |
| Start / stop | `POST /charging/start` and `/charging/stop` |
| Eco mode | `GET`/`PUT /connector/{id}/ecomode/configuration` |
| Charge now | `PUT /connector/{id}/schedule/override` |
| Restart | `POST /connector/{id}/reset?type=soft\|hard` |

## Two identifiers that are easy to mix up

Every charge point has both, and they are not the same:

- **`alias`**: the key in `aliasMap`, e.g. `00.00.00.0000`. Used by
  `/charging/start` and `/charging/stop`.
- **`connector.id`**: a UUID. Used by everything under `/connector/{id}/…`.

Swap them and both calls fail silently. `pickConnectors()` in
[`lib/connector-state.js`](../lib/connector-state.js) keeps them apart, and that is
covered by tests.

## Login

Pairing asks for a mobile number and sends an SMS code.

The app identifies itself as the **DEFA Power** app (`devToken`
`XqP3sCFKdg4vrV8J`). That is not an arbitrary choice: with the CloudCharge app's
token, `/prelogin` answers `200 OK` and creates a valid login attempt (`/login`
with a wrong code then answers `Invalid login credentials.` instead of
`No loginAttempts found`), but the SMS is never delivered.

CloudCharge allows **one active session per app**, and it bites both ways: if
Homey uses the same `devToken` as your phone, they keep signing each other out.
Open the DEFA Power app and Homey gets `401` on the next poll and the charger
goes unavailable.

So Homey should occupy the slot of the app you *don't* use. In the app settings
you can pick which app slot the login takes. The SMS is always requested as DEFA
Power, the only route that delivers a code, but the code is redeemed against
the slot you choose.

The login lives in the **app settings**, not in a device repair. The session is
app-global and shared by all chargers, and devices become available again on
their own at the first successful poll after a new login.

The SMS looks like this, where the last eleven characters are Android's SMS
Retriever hash and not something you type in:

```
123456 is your confirmation code for signing in to DEFA Power.

AbCdEfGhIjK
```

## Rate limiting

CloudCharge rate-limits per token, and calls closer together than about one
second start to time out. `CloudChargeClient` therefore serializes the start of
each call with at least 1000 ms between them, no matter how many devices or
flows ask at once.

Polling is adaptive: every 60 seconds normally, every 10 seconds while a session
is running. Both are adjustable per device. On the transition to charging,
`/startliveconsumption` is called. Without it `powerConsumption` stays at 0 for
the whole session.
