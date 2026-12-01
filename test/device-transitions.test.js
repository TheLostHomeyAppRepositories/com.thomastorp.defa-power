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
  // Uten en forrige avlesning finnes det ingen endring — ellers ville hver
  // omstart av appen sett ut som at bilen nettopp ble koblet til.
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

  // Feilen forsvinner: én defa_error_cleared, så en flow kan rydde opp etter
  // varselet sitt.
  assert.ok(ids(detectTransitions(faulted, IDLE)).includes('defa_error_cleared'));
  // Og bare på selve overgangen — ikke på hver polling etterpå.
  assert.ok(!ids(detectTransitions(IDLE, IDLE)).includes('defa_error_cleared'));
  // En feil som bytter kode er fortsatt en feil, ikke en opprydding.
  const other = values({ errorCode: 'OverCurrent' });
  assert.ok(!ids(detectTransitions(faulted, other)).includes('defa_error_cleared'));
});

test('a pause by the car does not read as unplugged', () => {
  const suspended = values({ status: 'SUSPENDED_EV', chargingState: 'SuspendedEV' });
  const events = ids(detectTransitions(CHARGING, suspended));

  assert.ok(events.includes('defa_charging_stopped'));
  assert.ok(!events.includes('defa_car_disconnected'), 'bilen står fortsatt i');
});

test('session energy starts from what the charger already reports', () => {
  // Feilen som var her før: en ny økt nullstilte til 0 og kastet den første
  // avlesningen, som godt kan være over null.
  assert.strictEqual(nextSessionEnergy(99, PLUGGED, CHARGING), 4.2);
});

test('session energy keeps climbing during a session', () => {
  const later = values({ status: 'CHARGING', chargingState: 'Charging', session: 9.6 });
  assert.strictEqual(nextSessionEnergy(4.2, CHARGING, later), 9.6);
});

test('session energy survives the charger resetting it to zero', () => {
  // transactionMeterValue faller til 0 når økten avsluttes, men flow-tokenet
  // skal fortsatt kunne fortelle hvor mye som ble ladet.
  assert.strictEqual(nextSessionEnergy(9.6, CHARGING, IDLE), 9.6);
});

test('session energy never goes backwards mid-session', () => {
  const dip = values({ status: 'CHARGING', chargingState: 'Charging', session: 2 });
  assert.strictEqual(nextSessionEnergy(9.6, CHARGING, dip), 9.6);
});

test('live consumption is needed whenever charging and not yet started', () => {
  // Dette er poenget: restarter appen midt i en økt finnes ingen overgang,
  // men live-forbruk må likevel vekkes, ellers står effekten på 0 W.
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

// --- «Feilen er borte» må ikke fyre på manglende data --------------------
//
// defa_error_code er null når CloudCharge svarte uten errorCode-feltet. Da vet
// vi ingenting om feiltilstanden. En flow som varsler «feilen er borte» er et
// varsel brukeren handler på, så den skal bare fyre når laderen faktisk sa det.

test('a missing error code does not fire "error cleared"', () => {
  const withError = { defa_error_code: 'GroundFailure', defa_status: 'faulted' };
  const unknown = { defa_error_code: null, defa_status: 'faulted' };

  const ids = detectTransitions(withError, unknown).map((event) => event.id);
  assert.ok(!ids.includes('defa_error_cleared'), `fyrte likevel: ${ids.join(', ')}`);

  // Og feltet helt fraværende, ikke bare null.
  const absent = detectTransitions(withError, { defa_status: 'faulted' }).map((e) => e.id);
  assert.ok(!absent.includes('defa_error_cleared'), `fyrte likevel: ${absent.join(', ')}`);
});

test('a real recovery still fires "error cleared"', () => {
  const withError = { defa_error_code: 'GroundFailure', defa_status: 'faulted' };
  const recovered = { defa_error_code: 'NoError', defa_status: 'available' };

  const ids = detectTransitions(withError, recovered).map((event) => event.id);
  assert.ok(ids.includes('defa_error_cleared'), `manglet: ${ids.join(', ')}`);
});

test('an error survives a poll that omitted the field, so recovery still fires', () => {
  // Regresjon fra denne auditen: da defa_error_code ble null ved manglende
  // felt, mistet _previous feiltilstanden, og «feilen er borte» fyrte aldri
  // når laderen etterpå faktisk meldte NoError. Dette gjenskaper hvordan
  // device.applyValues() nå bærer en null-verdi videre.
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

  // Steg 1: feltet mangler. Ingen trigger, og feilen huskes.
  assert.ok(!detectTransitions(withError, unknown).some((e) => e.id === 'defa_error_cleared'));
  const previous = carryForward(withError, unknown);
  assert.strictEqual(previous.defa_error_code, 'GroundFailure', 'feilen må huskes');

  // Steg 2: laderen melder faktisk at feilen er borte. Nå skal den fyre.
  assert.ok(detectTransitions(previous, recovered).some((e) => e.id === 'defa_error_cleared'));
});

// --- Plug & Charge: lading som ikke er registrert pa brukeren ------------
//
// Gjenskaper diagnoserapporten fra 30.11.2026. Tesla lader pa 11 kW, men
// CloudCharge melder chargingState=idle og okt=0 fordi laderen startet selv
// med Plug & Charge. /charging/start svarte 403 femten ganger. Det eneste
// beviset pa at det lades er livstidsmaleren: 6260.6 -> 6261.8 kWh.

const plugAndCharge = (meter) => toCapabilityValues({
  ocpp: { status: 'OCCUPIED', chargingState: null, version: 'OCPP16' },
  errorCode: 'NoError',
  meterValue: meter,
  transactionMeterValue: 0,
  powerConsumption: 0,
});

test('a Plug & Charge session reads as plugged in, not charging, on its own', () => {
  // Utgangspunktet: dette er akkurat det brukeren sa.
  const v = plugAndCharge(6261.8);
  assert.strictEqual(v.evcharger_charging_state, 'plugged_in');
  assert.strictEqual(v.evcharger_charging, false);
  assert.strictEqual(v.defa_session_energy, 0);
  assert.strictEqual(v.measure_power, 0);
});

test('a rising lifetime meter is treated as charging', () => {
  const før = plugAndCharge(6260.6);
  const nå = plugAndCharge(6261.8);

  assert.ok(meterRose(før, nå), 'maleren steg, sa laderen leverer');

  const rettet = withDeliveryEvidence(nå, true);
  assert.strictEqual(rettet.evcharger_charging_state, 'plugged_in_charging');
  assert.strictEqual(rettet.evcharger_charging, true);

  // Og det er nettopp dette som bryter sirkelen: na ber appen om live-forbruk.
  assert.ok(needsLiveConsumption(false, rettet));
  assert.ok(!needsLiveConsumption(false, nå), 'uten beviset skjer ingenting');
});

test('the raw CloudCharge fields are left alone', () => {
  // defa_status og defa_charging_state skal fortsatt vise hva skyen svarte.
  // Mister man det, mister man sporet av at okten ikke er brukerens.
  const rettet = withDeliveryEvidence(plugAndCharge(6261.8), true);
  assert.strictEqual(rettet.defa_status, 'occupied');
  assert.strictEqual(rettet.defa_charging_state, 'idle');
  assert.strictEqual(rettet.defa_session_energy, 0);
});

test('a flat or falling meter is not charging', () => {
  const a = plugAndCharge(6261.8);
  assert.ok(!meterRose(a, a), 'uendret maler');
  assert.ok(!meterRose(a, plugAndCharge(6260.6)), 'maleren falt, f.eks. bytte');
  assert.ok(!meterRose(null, a), 'forste avlesning har ingenting a sammenligne med');
});

test('the delivery window rides out a meter that only moves every few polls', () => {
  // Maleren har en desimal. Ved 10 sekunders polling star den stille pa de
  // fleste rundene selv under full lading, og uten vinduet ville tilstanden
  // blafret og fyrt triggere hver gang.
  const nå = Date.now();
  const v = plugAndCharge(6261.8);

  assert.ok(isDelivering(nå - 30 * 1000, nå, v), 'steg for 30 sekunder siden');
  assert.ok(isDelivering(nå - 9 * 60 * 1000, nå, v), 'steg for ni minutter siden');
  assert.ok(!isDelivering(nå - 11 * 60 * 1000, nå, v), 'elleve minutter er for lenge');
  assert.ok(!isDelivering(0, nå, v), 'maleren har aldri steget');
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
  assert.strictEqual(withDeliveryEvidence(frakoblet, true), frakoblet, 'skal stå urørt');
});

test('charging the app already recognises is left exactly as it was', () => {
  const lader = toCapabilityValues({
    ocpp: { status: 'CHARGING', chargingState: 'Charging' },
    errorCode: 'NoError',
    meterValue: 6261.8,
    transactionMeterValue: 3.2,
    powerConsumption: 11.0,
  });

  assert.strictEqual(withDeliveryEvidence(lader, true), lader, 'ingen endring');
  assert.strictEqual(lader.measure_power, 11000);
});
