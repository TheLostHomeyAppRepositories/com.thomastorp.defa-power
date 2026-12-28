'use strict';

// The transitions between two polls: which Flow cards to trigger, how much
// energy the session ended up with, and whether live consumption must be
// started.
//
// This used to live inside device.js, where it could not be tested. This is
// exactly where the subtle bugs sit: ordering, the first run after startup, and
// values the charger resets.

const { isCharging, isPluggedIn, hasError } = require('./connector-state');

// After this many failed polls in a row the charger counts as unavailable. A
// single blip against a rate-limited cloud API should not grey out the tile.
const UNAVAILABLE_AFTER_FAILURES = 3;
const MAX_BACKOFF_SECONDS = 300;


// --- Charging as seen from the lifetime meter ----------------------------
//
// CloudCharge reports `chargingState` and `transactionMeterValue` for YOUR
// session. If the charger started by itself with Plug & Charge, there is no such
// session: chargingState stays idle, the session at 0, and /charging/start
// answers 403. A user reported exactly this, with the car charging at 11 kW
// while Homey showed 0 W and "connected".
//
// The lifetime meter does not lie. If it rises, the charger is delivering,
// whatever the session-based fields say. It is also the only way out of a circle
// in the app: `startLiveConsumption` is what brings powerConsumption above 0,
// but it was only called when the app already believed charging was under way.
function meterRose(previous, current) {
  if (!previous || !current) return false;

  const før = previous.meter_power;
  const nå = current.meter_power;
  if (typeof før !== 'number' || typeof nå !== 'number') return false;

  // Only an increase counts. If the charger is swapped or the meter reset, the
  // number drops, and that is not charging.
  return nå - før > 1e-6;
}

// The meter has one decimal of resolution, so it does not move on every poll:
// 11 kW gives 0.03 kWh in ten seconds, so it ticks about every third time.
// Without a window the state would flicker between "charging" and "connected"
// and fire Flow triggers each time. Ten minutes covers down to about 0.6 kW.
const DELIVERY_WINDOW_MS = 10 * 60 * 1000;

function isDelivering(lastRiseAt, now, values) {
  if (!isPluggedIn(values)) return false;
  if (!lastRiseAt) return false;
  return now - lastRiseAt < DELIVERY_WINDOW_MS;
}

// Corrects Homey's own capabilities when the meter proves that charging is going
// on. defa_status and defa_charging_state are NOT touched: they should keep
// showing what CloudCharge actually answers, otherwise you lose track of the
// session not being yours.
function withDeliveryEvidence(values, delivering) {
  if (!values || !delivering) return values;
  if (values.evcharger_charging) return values;
  if (!isPluggedIn(values)) return values;

  return {
    ...values,
    evcharger_charging: true,
    evcharger_charging_state: 'plugged_in_charging',
  };
}

function detectTransitions(previous, current) {
  // The first poll after startup is not a change: we have nothing to compare
  // with and must not trigger anything.
  if (!previous || !current) return [];

  const events = [];

  if (!isCharging(previous) && isCharging(current)) {
    events.push({ id: 'defa_charging_started', tokens: {} });
  }

  if (isCharging(previous) && !isCharging(current)) {
    events.push({ id: 'defa_charging_stopped', tokens: {} });
  }

  if (!isPluggedIn(previous) && isPluggedIn(current)) {
    events.push({ id: 'defa_car_connected', tokens: {} });
  }

  if (isPluggedIn(previous) && !isPluggedIn(current)) {
    events.push({ id: 'defa_car_disconnected', tokens: {} });
  }

  if (previous.defa_status !== current.defa_status) {
    events.push({ id: 'defa_status_changed', tokens: { status: current.defa_status } });
  }

  if (!hasError(previous) && hasError(current)) {
    events.push({ id: 'defa_error_occurred', tokens: { error_code: current.defa_error_code } });
  }

  // Falling edge: a Flow that alerts on errors must also be able to clean up
  // after itself when the error disappears. But only when the charger actually
  // said the error is gone: if the field is missing, defa_error_code is null,
  // and then we know nothing. Firing "the error is gone" on missing data is an
  // untrue message about something the user may have set up an alert on.
  // typeof string, not `!== null`: that covers undefined too, and the condition
  // says precisely what it should, that the charger did state an error code.
  if (hasError(previous) && typeof current.defa_error_code === 'string' && !hasError(current)) {
    events.push({ id: 'defa_error_cleared', tokens: {} });
  }

  return events;
}

// transactionMeterValue is reset by the charger when the session ends, so the
// number for the Flow token must be held on to along the way.
function nextSessionEnergy(tracked, previous, current) {
  const reading = current && typeof current.defa_session_energy === 'number'
    ? current.defa_session_energy
    : null;

  // New session: start at what the charger reports now, not at zero, since the
  // first reading may already be above zero.
  if (previous && !isCharging(previous) && isCharging(current)) {
    return reading === null ? 0 : reading;
  }

  if (reading !== null && reading > 0) return Math.max(tracked || 0, reading);
  return tracked || 0;
}

// Live consumption must be woken for every charging session, otherwise the
// charger reports 0 W. It cannot hang on the transition alone: if the app
// restarts in the middle of a session, there is no transition to hang it on.
function needsLiveConsumption(alreadyStarted, current) {
  return isCharging(current) && !alreadyStarted;
}

function nextLiveConsumptionState(alreadyStarted, current, startSucceeded) {
  if (!isCharging(current)) return false;
  if (alreadyStarted) return true;
  return Boolean(startSucceeded);
}

// Exponential backoff, but never longer than MAX_BACKOFF_SECONDS.
function backoffSeconds(baseSeconds, consecutiveFailures) {
  const base = Number(baseSeconds) > 0 ? Number(baseSeconds) : 60;
  const failures = Math.max(1, Number(consecutiveFailures) || 1);
  return Math.min(base * 2 ** (failures - 1), MAX_BACKOFF_SECONDS);
}

const shouldMarkUnavailable = (consecutiveFailures) =>
  Number(consecutiveFailures) >= UNAVAILABLE_AFTER_FAILURES;

module.exports = {
  UNAVAILABLE_AFTER_FAILURES,
  MAX_BACKOFF_SECONDS,
  DELIVERY_WINDOW_MS,
  meterRose,
  isDelivering,
  withDeliveryEvidence,
  detectTransitions,
  nextSessionEnergy,
  needsLiveConsumption,
  nextLiveConsumptionState,
  backoffSeconds,
  shouldMarkUnavailable,
};
