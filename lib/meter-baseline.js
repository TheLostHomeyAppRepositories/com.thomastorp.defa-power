'use strict';

// CloudCharge can report a lifetime meter of 0 for a charger whose own meter is
// fine. Measured here on 29 December 2026: /operationaldata answered
// meterValue = 0 while the charger itself read 7367.79 kWh, and had done since
// the last session four months earlier. Homey treats meter_power as a counter
// that only climbs, so writing that 0 throws away years of history and skews
// the energy statistics.
//
// The guard is a floor, not an offset. A floor can only ever hold a value back
// from falling; it never adds anything to the reading. That distinction is the
// whole design:
//
//   An offset would have to be added once and kept. If the cloud then recovers
//   and reports the real 7367.79 again, the total reads 14735 and never
//   corrects itself. That is the usual way this kind of repair fails.
//
//   A floor disappears by itself. The moment the cloud reports a real value at
//   or above the floor, the floor stops mattering and the raw reading is passed
//   through untouched.
//
// The trade-off is deliberate: a charger that is genuinely replaced, and starts
// counting from zero again, stays stuck at the old total until the new meter
// passes it. Re-pairing the device clears the store and with it the floor, so
// there is a way out. A phantom doubling has no way out at all.

// The meter is reported with three decimals, so this is comfortably below
// anything real while absorbing float noise.
const EPSILON = 0.001;

function emptyMeterState() {
  return { floor: 0 };
}

// Returns { state, reported, held }. `held` is set on the polls where the floor
// actually changed the number, so the caller can log it instead of silently
// rewriting the user's meter.
function stepMeter(state, raw) {
  const current = { ...emptyMeterState(), ...(state || {}) };
  const { floor } = current;

  // null means the charger said nothing about the meter. Silence decides
  // nothing and must not lower the floor.
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return { state: current, reported: null, held: null };
  }

  if (raw >= floor - EPSILON) {
    return { state: { floor: raw }, reported: raw, held: null };
  }

  return { state: current, reported: floor, held: { raw, floor } };
}

// The highest meter reading CloudCharge has ever recorded for this account.
// POST /transactions returns every session, each with the meter reading at its
// end, so the top one is where the meter stood before the cloud lost it.
// Summing the sessions instead would undercount: Plug & Charge sessions are
// started by the charger rather than the user and never appear in that list.
// Measured here: the sessions summed to 6665 kWh while the top meterEnd was
// 7367.7, against 7367.79 on the charger itself.
function baselineFromTransactions(transactions, connectorId) {
  if (!Array.isArray(transactions)) return null;

  // One account can hold several chargers, and this list covers all of them.
  // Without the filter, a second charger's higher meter would become this
  // device's floor and freeze it above anything it will ever report.
  // connectorUuid is the field that carries the same id the device is paired
  // on; connectorId and chargePointId are different numbers entirely.
  const wanted = connectorId === undefined || connectorId === null
    ? null
    : String(connectorId);

  let highest = null;
  let sawTheField = false;

  for (const transaction of transactions) {
    if (!transaction) continue;

    if (transaction.connectorUuid !== undefined) sawTheField = true;

    if (wanted !== null && String(transaction.connectorUuid) !== wanted) continue;

    const value = transaction.meterEnd;

    if (typeof value === 'number' && Number.isFinite(value)
      && (highest === null || value > highest)) {
      highest = value;
    }
  }

  // An unfamiliar response shape is a reason to do nothing, not a reason to
  // guess with somebody else's meter.
  if (wanted !== null && !sawTheField) return null;

  return highest;
}

// Raising the floor is the only thing the history is ever allowed to do. It
// cannot lower one, and it cannot add to a reading.
function raiseFloor(state, transactions, connectorId) {
  const current = { ...emptyMeterState(), ...(state || {}) };
  const highest = baselineFromTransactions(transactions, connectorId);

  if (highest === null || highest <= current.floor + EPSILON) return null;

  return { floor: highest };
}

module.exports = {
  emptyMeterState,
  stepMeter,
  baselineFromTransactions,
  raiseFloor,
};
