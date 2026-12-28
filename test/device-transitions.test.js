'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { toCapabilityValues } = require('../lib/connector-state');
const {
  UNAVAILABLE_AFTER_FAILURES,
  MAX_BACKOFF_SECONDS,
  detectTransitions,
  meterRose,
  isDelivering,
  withDeliveryEvidence,
  nextSessionEnergy,
  needsLiveConsumption,
  nextLiveConsumptionState,
  backoffSeconds,
  shouldMarkUnavailable,
} = require('../lib/device-transitions');

const values = ({ status = 'AVAILABLE', chargingState = null, session = 0, errorCode = 'NoError' } = {}) =>
  toCapabilityValues({
    ocpp: { status, chargingState, version: 'OCPP16' },
    errorCode,
    meterValue: 7367.7,
    transactionMeterValue: session,
    powerConsumption: chargingState === 'Charging' ? 7.4 : 0,
  });

const IDLE = values();
const PLUGGED = values({ status: 'PREPARING', chargingState: 'EVConnected' });
const CHARGING = values({ status: 'CHARGING', chargingState: 'Charging', session: 4.2 });

const ids = (events) => events.map((event) => event.id);

test('the first poll after startup fires nothing', () => {
  // Without a previous reading there is no change, otherwise every restart of
  // the app would look like the car had just been plugged in.
  assert.deepStrictEqual(detectTransitions(null, CHARGING), []);
  assert.deepStrictEqual(detectTransitions(undefined, IDLE), []);
});

test('plugging in and starting to charge fires both events', () => {
  assert.deepStrictEqual(ids(detectTransitions(IDLE, PLUGGED)),
    ['defa_car_connected', 'defa_status_changed']);

  assert.deepStrictEqual(ids(detectTransitions(PLUGGED, CHARGING)),
    ['defa_charging_started', 'defa_status_changed']);
});

test('unplugging fires stop and disconnect', () => {
  assert.deepStrictEqual(ids(detectTransitions(CHARGING, IDLE)),
    ['defa_charging_stopped', 'defa_car_disconnected', 'defa_status_changed']);
});

test('a steady state fires nothing', () => {
  assert.deepStrictEqual(detectTransitions(CHARGING, CHARGING), []);
  assert.deepStrictEqual(detectTransitions(IDLE, IDLE), []);
});

test('the status token carries the new status', () => {
  const [event] = detectTransitions(IDLE, values({ status: 'FAULTED' }));
  assert.strictEqual(event.id, 'defa_status_changed');
  assert.strictEqual(event.tokens.status, 'faulted');
});

test('an error fires once, not on every poll while it persists', () => {
  const faulted = values({ errorCode: 'GroundFailure' });

  assert.ok(ids(detectTransitions(IDLE, faulted)).includes('defa_error_occurred'));
  assert.ok(!ids(detectTransitions(faulted, faulted)).includes('defa_error_occurred'));
});

test('the error token carries the code', () => {
  const events = detectTransitions(IDLE, values({ errorCode: 'GroundFailure' }));
  const error = events.find((event) => event.id === 'defa_error_occurred');
  assert.strictEqual(error.tokens.error_code, 'GroundFailure');
});

test('a cleared error fires the falling-edge event exactly once', () => {
  const faulted = values({ errorCode: 'GroundFailure' });

  // The error disappears: one defa_error_cleared, so a Flow can clean up after
  // its alert.
  assert.ok(ids(detectTransitions(faulted, IDLE)).includes('defa_error_cleared'));
  // And only on the transition itself, not on every poll afterwards.
  assert.ok(!ids(detectTransitions(IDLE, IDLE)).includes('defa_error_cleared'));
  // An error that changes code is still an error, not a cleanup.
  const other = values({ errorCode: 'OverCurrent' });
  assert.ok(!ids(detectTransitions(faulted, other)).includes('defa_error_cleared'));
});

test('a pause by the car does not read as unplugged', () => {
  const suspended = values({ status: 'SUSPENDED_EV', chargingState: 'SuspendedEV' });
  const events = ids(detectTransitions(CHARGING, suspended));

  assert.ok(events.includes('defa_charging_stopped'));
  assert.ok(!events.includes('defa_car_disconnected'), 'the car is still plugged in');
});

test('session energy starts from what the charger already reports', () => {
  // The bug that was here before: a new session reset to 0 and threw away the
  // first reading, which may well be above zero.
  assert.strictEqual(nextSessionEnergy(99, PLUGGED, CHARGING), 4.2);
});

test('session energy keeps climbing during a session', () => {
  const later = values({ status: 'CHARGING', chargingState: 'Charging', session: 9.6 });
  assert.strictEqual(nextSessionEnergy(4.2, CHARGING, later), 9.6);
});

test('session energy survives the charger resetting it to zero', () => {
  // transactionMeterValue drops to 0 when the session ends, but the Flow token
  // must still be able to tell how much was charged.
  assert.strictEqual(nextSessionEnergy(9.6, CHARGING, IDLE), 9.6);
});

test('session energy never goes backwards mid-session', () => {
  const dip = values({ status: 'CHARGING', chargingState: 'Charging', session: 2 });
  assert.strictEqual(nextSessionEnergy(9.6, CHARGING, dip), 9.6);
});

test('live consumption is needed whenever charging and not yet started', () => {
  // This is the point: if the app restarts in the middle of a session there is no
  // transition, but live consumption must still be woken, or the power stays at 0 W.
  assert.ok(needsLiveConsumption(false, CHARGING));
  assert.ok(!needsLiveConsumption(true, CHARGING));
  assert.ok(!needsLiveConsumption(false, IDLE));
  assert.ok(!needsLiveConsumption(false, PLUGGED));
});

test('live consumption state resets when charging ends', () => {
  assert.strictEqual(nextLiveConsumptionState(true, IDLE, false), false);
  assert.strictEqual(nextLiveConsumptionState(true, CHARGING, false), true);
});

test('a failed start is retried on the next poll', () => {
  assert.strictEqual(nextLiveConsumptionState(false, CHARGING, false), false);
  assert.strictEqual(nextLiveConsumptionState(false, CHARGING, true), true);
});

test('the device only goes unavailable after repeated failures', () => {
  assert.ok(!shouldMarkUnavailable(1));
  assert.ok(!shouldMarkUnavailable(2));
  assert.ok(shouldMarkUnavailable(UNAVAILABLE_AFTER_FAILURES));
  assert.ok(shouldMarkUnavailable(10));
});

test('backoff grows but stays bounded', () => {
  assert.strictEqual(backoffSeconds(60, 1), 60);
  assert.strictEqual(backoffSeconds(60, 2), 120);
  assert.strictEqual(backoffSeconds(60, 3), 240);
  assert.strictEqual(backoffSeconds(60, 9), MAX_BACKOFF_SECONDS);
  assert.strictEqual(backoffSeconds(10, 1), 10);
});

test('backoff tolerates nonsense input', () => {
  assert.strictEqual(backoffSeconds(0, 1), 60);
  assert.strictEqual(backoffSeconds(60, 0), 60);
  assert.strictEqual(backoffSeconds(undefined, undefined), 60);
});

// --- "The error is gone" must not fire on missing data -------------------
//
// defa_error_code is null when CloudCharge answered without the errorCode field.
// Then we know nothing about the fault state. A Flow that alerts "the error is
// gone" is an alert the user acts on, so it should fire only when the charger
// actually said so.

test('a missing error code does not fire "error cleared"', () => {
  const withError = { defa_error_code: 'GroundFailure', defa_status: 'faulted' };
  const unknown = { defa_error_code: null, defa_status: 'faulted' };

  const ids = detectTransitions(withError, unknown).map((event) => event.id);
  assert.ok(!ids.includes('defa_error_cleared'), `fired anyway: ${ids.join(', ')}`);

  // And the field entirely absent, not just null.
  const absent = detectTransitions(withError, { defa_status: 'faulted' }).map((e) => e.id);
  assert.ok(!absent.includes('defa_error_cleared'), `fired anyway: ${absent.join(', ')}`);
});

test('a real recovery still fires "error cleared"', () => {
  const withError = { defa_error_code: 'GroundFailure', defa_status: 'faulted' };
  const recovered = { defa_error_code: 'NoError', defa_status: 'available' };

  const ids = detectTransitions(withError, recovered).map((event) => event.id);
  assert.ok(ids.includes('defa_error_cleared'), `missing: ${ids.join(', ')}`);
});

test('an error survives a poll that omitted the field, so recovery still fires', () => {
  // Regression from this audit: when defa_error_code became null on a missing
  // field, _previous lost the fault state, and "the error is gone" never fired
  // when the charger later actually reported NoError. This reproduces how
  // device.applyValues() now carries a null value forward.
  const carryForward = (previous, values) => {
    const applied = { ...values };
    for (const [key, value] of Object.entries(values)) {
      if (value === null) applied[key] = previous ? previous[key] : null;
    }
    return applied;
  };

  const withError = { defa_error_code: 'GroundFailure', defa_status: 'faulted' };
  const unknown = { defa_error_code: null, defa_status: 'faulted' };
  const recovered = { defa_error_code: 'NoError', defa_status: 'available' };

  // Step 1: the field is missing. No trigger, and the error is remembered.
  assert.ok(!detectTransitions(withError, unknown).some((e) => e.id === 'defa_error_cleared'));
  const previous = carryForward(withError, unknown);
  assert.strictEqual(previous.defa_error_code, 'GroundFailure', 'the error must be remembered');

  // Step 2: the charger actually reports that the error is gone. Now it should fire.
  assert.ok(detectTransitions(previous, recovered).some((e) => e.id === 'defa_error_cleared'));
});

// --- Plug & Charge: charging that is not registered to the user ----------
//
// Reproduces the diagnostics report from 30.11.2026. A Tesla charges at 11 kW,
// but CloudCharge reports chargingState=idle and session=0 because the charger
// started by itself with Plug & Charge. /charging/start answered 403 fifteen
// times. The only proof of charging is the lifetime meter: 6260.6 -> 6261.8 kWh.

const plugAndCharge = (meter) => toCapabilityValues({
  ocpp: { status: 'OCCUPIED', chargingState: null, version: 'OCPP16' },
  errorCode: 'NoError',
  meterValue: meter,
  transactionMeterValue: 0,
  powerConsumption: 0,
});

test('a Plug & Charge session reads as plugged in, not charging, on its own', () => {
  // The starting point: this is exactly what the user said.
  const v = plugAndCharge(6261.8);
  assert.strictEqual(v.evcharger_charging_state, 'plugged_in');
  assert.strictEqual(v.evcharger_charging, false);
  assert.strictEqual(v.defa_session_energy, 0);
  assert.strictEqual(v.measure_power, 0);
});

test('a rising lifetime meter is treated as charging', () => {
  const før = plugAndCharge(6260.6);
  const nå = plugAndCharge(6261.8);

  assert.ok(meterRose(før, nå), 'the meter rose, so the charger is delivering');

  const rettet = withDeliveryEvidence(nå, true);
  assert.strictEqual(rettet.evcharger_charging_state, 'plugged_in_charging');
  assert.strictEqual(rettet.evcharger_charging, true);

  // And this is exactly what breaks the circle: now the app asks for live consumption.
  assert.ok(needsLiveConsumption(false, rettet));
  assert.ok(!needsLiveConsumption(false, nå), 'without the evidence nothing happens');
});

test('the raw CloudCharge fields are left alone', () => {
  // defa_status and defa_charging_state should still show what the cloud answered.
  // Lose that and you lose track of the session not being the user's.
  const rettet = withDeliveryEvidence(plugAndCharge(6261.8), true);
  assert.strictEqual(rettet.defa_status, 'occupied');
  assert.strictEqual(rettet.defa_charging_state, 'idle');
  assert.strictEqual(rettet.defa_session_energy, 0);
});

test('a flat or falling meter is not charging', () => {
  const a = plugAndCharge(6261.8);
  assert.ok(!meterRose(a, a), 'unchanged meter');
  assert.ok(!meterRose(a, plugAndCharge(6260.6)), 'the meter dropped, e.g. a swap');
  assert.ok(!meterRose(null, a), 'the first reading has nothing to compare with');
});

test('the delivery window rides out a meter that only moves every few polls', () => {
  // The meter has one decimal. At 10-second polling it stands still on most
  // rounds even during full charging, and without the window the state would
  // flicker and fire triggers every time.
  const nå = Date.now();
  const v = plugAndCharge(6261.8);

  assert.ok(isDelivering(nå - 30 * 1000, nå, v), 'rose 30 seconds ago');
  assert.ok(isDelivering(nå - 9 * 60 * 1000, nå, v), 'rose nine minutes ago');
  assert.ok(!isDelivering(nå - 11 * 60 * 1000, nå, v), 'eleven minutes is too long');
  assert.ok(!isDelivering(0, nå, v), 'the meter has never risen');
});

test('an unplugged charger is never delivering, whatever the meter did', () => {
  const frakoblet = toCapabilityValues({
    ocpp: { status: 'AVAILABLE', chargingState: null },
    errorCode: 'NoError',
    meterValue: 6261.8,
    transactionMeterValue: 0,
    powerConsumption: 0,
  });

  assert.strictEqual(frakoblet.evcharger_charging_state, 'plugged_out');
  assert.ok(!isDelivering(Date.now(), Date.now(), frakoblet));
  assert.strictEqual(withDeliveryEvidence(frakoblet, true), frakoblet, 'should stay untouched');
});

test('charging the app already recognises is left exactly as it was', () => {
  const lader = toCapabilityValues({
    ocpp: { status: 'CHARGING', chargingState: 'Charging' },
    errorCode: 'NoError',
    meterValue: 6261.8,
    transactionMeterValue: 3.2,
    powerConsumption: 11.0,
  });

  assert.strictEqual(withDeliveryEvidence(lader, true), lader, 'no change');
  assert.strictEqual(lader.measure_power, 11000);
});
