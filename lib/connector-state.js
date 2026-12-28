'use strict';

// Translates CloudCharge's /operationaldata into Homey capabilities. Pure
// computation without Homey dependencies, so it can be tested with
// `node --test`.

// powerConsumption is kW at CloudCharge; Homey's measure_power is W.
const KW_TO_W = 1000;

const STATUS_VALUES = [
  'available',
  'occupied',
  'preparing',
  'charging',
  'suspended_ev',
  'suspended_evse',
  'finishing',
  'faulted',
  'unavailable',
  'reserved',
  'restarting',
  'facility_finishing',
  'idle',
  'ev_connected',
  'unknown',
];

const CHARGING_STATE_MAP = {
  EVConnected: 'ev_connected',
  Charging: 'charging',
  SuspendedEV: 'suspended_ev',
  SuspendedEVSE: 'suspended_evse',
  Idle: 'idle',
  UNRECOGNIZED: 'unrecognized',
};

const CHARGING_STATE_VALUES = [
  'idle',
  'ev_connected',
  'charging',
  'suspended_ev',
  'suspended_evse',
  'unrecognized',
];

// The car is plugged in but not charging right now.
const PLUGGED_IN_STATES = new Set([
  'ev_connected',
]);

// Charging is paused, by the car itself or by the charger/smart charging. Homey
// has a separate state for this, which is more precise than "connected".
const PAUSED_STATES = new Set([
  'suspended_ev',
  'suspended_evse',
]);

const PAUSED_STATUSES = new Set([
  'suspended_ev',
  'suspended_evse',
]);

const PLUGGED_IN_STATUSES = new Set([
  'preparing',
  'occupied',
  'finishing',
  'ev_connected',
  'suspended_ev',
  'suspended_evse',
]);

function toNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function normalizeStatus(raw) {
  if (!raw) return 'unknown';
  const value = String(raw).trim().toLowerCase().replace(/[\s-]+/g, '_');
  return STATUS_VALUES.includes(value) ? value : 'unknown';
}

// chargingState is null when nothing is connected.
function normalizeChargingState(raw) {
  if (!raw) return 'idle';
  const mapped = CHARGING_STATE_MAP[raw];
  if (mapped) return mapped;

  const value = String(raw).trim().toLowerCase().replace(/[\s-]+/g, '_');
  return CHARGING_STATE_VALUES.includes(value) ? value : 'unrecognized';
}

// Homey's evcharger_charging_state has four fixed values. We have more detail
// than that, so several CloudCharge states collapse into plugged_in.
function toEvChargerState(chargingState, status) {
  if (chargingState === 'charging' || status === 'charging') return 'plugged_in_charging';
  if (PAUSED_STATES.has(chargingState) || PAUSED_STATUSES.has(status)) return 'plugged_in_paused';
  if (PLUGGED_IN_STATES.has(chargingState)) return 'plugged_in';
  if (PLUGGED_IN_STATUSES.has(status)) return 'plugged_in';
  return 'plugged_out';
}

// A usable /operationaldata response is always an object. The client returns
// null when the body is empty, and the raw text when the 200 response is not
// JSON, for example an HTML error page from a load balancer. Both are real:
// without this guard toCapabilityValues() translated them into "disconnected,
// 0 W, no fault", and in the middle of a charging session it fired "charging
// stopped", "car disconnected", "status changed" and "the error is gone", while
// a real error code disappeared. Missing data should become a read error with
// backoff, not a falsely reassuring state.
function isOperationalData(payload) {
  return Boolean(payload) && typeof payload === 'object' && !Array.isArray(payload);
}

function toCapabilityValues(data) {
  const source = data && typeof data === 'object' ? data : {};
  const ocpp = source.ocpp && typeof source.ocpp === 'object' ? source.ocpp : {};

  const status = normalizeStatus(ocpp.status);
  const chargingState = normalizeChargingState(ocpp.chargingState);
  const powerKw = toNumber(source.powerConsumption);
  const evChargerState = toEvChargerState(chargingState, status);

  return {
    measure_power: powerKw === null ? null : Math.round(powerKw * KW_TO_W),
    meter_power: toNumber(source.meterValue),
    defa_session_energy: toNumber(source.transactionMeterValue),
    defa_status: status,
    defa_charging_state: chargingState,
    // If the field is missing altogether we know nothing, and "knows nothing"
    // is not the same as "no fault". null is not written to the capability, so
    // the last known value stays, and detectTransitions does not fire "the error
    // is gone".
    defa_error_code: typeof source.errorCode === 'string'
      ? (source.errorCode || 'NoError')
      : null,
    evcharger_charging: evChargerState === 'plugged_in_charging',
    evcharger_charging_state: evChargerState,
  };
}

const isCharging = (values) => Boolean(values && values.evcharger_charging);

const isPluggedIn = (values) => Boolean(values)
  && values.evcharger_charging_state !== 'plugged_out';

const hasError = (values) => Boolean(values)
  && typeof values.defa_error_code === 'string'
  && values.defa_error_code !== 'NoError';

// Picks the charge points out of /mychargers.
//
// The structure is nested and has two identifiers that are easy to mix up:
//   - the key in aliasMap is `alias`, which /charging/start and /charging/stop
//     want
//   - connector.id is what goes into /connector/{id}/…
// The account on the test installation has the charger under `receivingAccess`,
// but we do not know that this is the only location: a user reported "the
// account has no chargers" on an account that demonstrably has one. So go
// through all top-level lists of objects that have a `chargePoint`, instead of
// locking ourselves to key names we have only seen one example of. The
// extraction below is unchanged; only the search is broader.
function pickConnectors(payload) {
  const source = payload && typeof payload === 'object' ? payload : {};
  const lists = Array.isArray(source) ? [source] : Object.values(source).filter(Array.isArray);
  const entries = [];

  for (const list of lists) {
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;

      // The same charge point comes in three wrappings depending on endpoint:
      //   /mychargers      → { chargePoint: {...} }  (receivingAccess/givingAccess)
      //   /chargers/private → { data: {...} }        (confirmed in the model of
      //                                               ha-defa-power)
      // and some responses could conceivably give the charge point directly.
      // What identifies a charge point is the aliasMap, not the key it is under.
      const point = [item.chargePoint, item.data, item]
        .find((candidate) => candidate
          && typeof candidate === 'object'
          && candidate.aliasMap
          && typeof candidate.aliasMap === 'object');

      if (point) entries.push({ chargePoint: point });
    }
  }

  const seen = new Set();
  const connectors = [];

  for (const entry of entries) {
    const chargePoint = entry && entry.chargePoint;
    if (!chargePoint || typeof chargePoint !== 'object') continue;

    const aliasMap = chargePoint.aliasMap && typeof chargePoint.aliasMap === 'object'
      ? chargePoint.aliasMap
      : {};

    for (const [alias, connector] of Object.entries(aliasMap)) {
      if (!connector || typeof connector !== 'object' || !connector.id) continue;
      if (seen.has(connector.id)) continue;
      seen.add(connector.id);

      connectors.push({
        id: connector.id,
        alias,
        chargePointId: chargePoint.id || null,
        name: connector.displayName
          || connector.nickname
          || chargePoint.displayName
          || chargePoint.locationDescription
          || alias,
        vendor: connector.vendor || null,
        model: connector.model || null,
        serialNumber: connector.serialNumber || null,
        firmwareVersion: connector.firmwareVersion || null,
        connectorType: connector.connectorType || null,
        maxPowerKw: toNumber(connector.power),
        capabilities: connector.capabilities && typeof connector.capabilities === 'object'
          ? connector.capabilities
          : {},
      });
    }
  }

  return connectors;
}

// Charger discovery goes against two endpoints, /mychargers and
// /chargers/private, and a charge point can be in one without being in the
// other. The merge lives here, so that pairing and "test connection" on the
// settings page use exactly the same discovery. When each had its own copy,
// pairing found the charger while the settings page still reported "the account
// has no chargers".
function pickConnectorsFrom(...payloads) {
  const seen = new Set();

  return payloads
    .flatMap((payload) => pickConnectors(payload))
    .filter((connector) => {
      if (seen.has(connector.id)) return false;
      seen.add(connector.id);
      return true;
    });
}


// --- Cloud-based charging current -----------------------------------------
//
// Some chargers can set the charging current through CloudCharge instead of
// through the charger's local configurator. Then the user needs no IP address or
// PIN at all. Whether the charger supports it shows in capabilities.maxPower in
// /mychargers, and ultimately in /maxcurrent/alternatives not answering
// CAPABILITY_NOT_FOUND.

// The response is { "16": 11.0, "20": 13.8, … }: amperes as key, kW as value.
function currentAlternatives(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;

  const amps = Object.keys(payload)
    .map((key) => Number(key))
    .filter((value) => Number.isFinite(value) && value > 0)
    .sort((a, b) => a - b);

  if (amps.length === 0) return null;
  return { min: amps[0], max: amps[amps.length - 1], values: amps };
}

// The current charging current is on the charge point itself as
// maxProfileCurrent, not in /operationaldata. The charge point is fetched with
// /chargepoints/get.
function currentFromChargePoint(payload, connectorId) {
  const points = pickChargePoints(payload);

  for (const point of points) {
    const aliasMap = point.aliasMap && typeof point.aliasMap === 'object' ? point.aliasMap : {};
    for (const connector of Object.values(aliasMap)) {
      if (!connector || connector.id !== connectorId) continue;
      return toNumber(connector.maxProfileCurrent);
    }
  }

  return null;
}

// /chargepoints/get answers with the charge point directly, while the list
// endpoints wrap it. Both forms must be readable.
function pickChargePoints(payload) {
  if (!payload || typeof payload !== 'object') return [];
  if (payload.aliasMap) return [payload];
  if (payload.data && payload.data.aliasMap) return [payload.data];
  if (payload.chargePoint && payload.chargePoint.aliasMap) return [payload.chargePoint];

  return Object.values(payload)
    .filter(Array.isArray)
    .flat()
    .map((item) => (item && typeof item === 'object'
      ? (item.chargePoint || item.data || item)
      : null))
    .filter((point) => point && point.aliasMap);
}

module.exports = {
  KW_TO_W,
  STATUS_VALUES,
  CHARGING_STATE_VALUES,
  CHARGING_STATE_MAP,
  toNumber,
  normalizeStatus,
  normalizeChargingState,
  toEvChargerState,
  isOperationalData,
  toCapabilityValues,
  isCharging,
  isPluggedIn,
  hasError,
  pickConnectors,
  pickConnectorsFrom,
  currentAlternatives,
  currentFromChargePoint,
};
