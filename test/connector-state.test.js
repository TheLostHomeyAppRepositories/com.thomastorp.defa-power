'use strict';

const test = require('node:test');
const assert = require('node:assert');

const {
  normalizeStatus,
  normalizeChargingState,
  toEvChargerState,
  isOperationalData,
  toCapabilityValues,
  pickConnectorsFrom,
  currentAlternatives,
  currentFromChargePoint,
  isCharging,
  isPluggedIn,
  hasError,
  pickConnectors,
} = require('../lib/connector-state');

// Actual response from /connector/{id}/operationaldata, 2026-08-09.
const IDLE_OPERATIONAL_DATA = {
  id: '11111111-1111-4111-8111-111111111111',
  ocpp: { chargingState: null, status: 'AVAILABLE', version: 'OCPP16' },
  errorCode: 'NoError',
  info: 'A',
  hbLastAlive: 'Sun Aug 09 07:51:25 GMT 2026',
  hbTimeout: false,
  meterValue: 7367.7,
  transactionMeterValue: 0.0,
  powerConsumption: 0.0,
  chargingBlocks: [],
};

// Actual response from /mychargers, shortened to the fields the app uses.
const MY_CHARGERS = {
  timestamp: 1786264586852,
  receivingAccess: [
    {
      chargePoint: {
        id: '00.00.00.0000.00000000.00.00.00.00.0000',
        locationDescription: 'Testveien 1',
        displayName: '',
        aliasMap: {
          '00.00.00.0000': {
            id: '11111111-1111-4111-8111-111111111111',
            connector: 1,
            smsAlias: '00.00.00.0000',
            displayName: null,
            nickname: null,
            power: 7.4,
            meterValue: 7367.7,
            connectorType: 'TYPE2_SOCKET',
            status: 'AVAILABLE',
            vendor: 'DEFA',
            model: 'homeCLU',
            serialNumber: '00.00.00.0000.00000000.00.00.00.00.0000',
            firmwareVersion: 'v3.4.0',
            capabilities: { ecoMode: true, maxPower: false, loadBalancing: false },
          },
        },
      },
      token: { role: 'OWNER' },
    },
  ],
  givingAccess: [],
};

test('normalizeStatus lowercases known OCPP statuses', () => {
  assert.strictEqual(normalizeStatus('AVAILABLE'), 'available');
  assert.strictEqual(normalizeStatus('SUSPENDED_EV'), 'suspended_ev');
  assert.strictEqual(normalizeStatus('Charging'), 'charging');
});

test('normalizeStatus falls back to unknown rather than inventing enum values', () => {
  // Homey rejects an enum value that is not in app.json, so anything unknown
  // must collapse to unknown.
  assert.strictEqual(normalizeStatus('SOMETHING_NEW'), 'unknown');
  assert.strictEqual(normalizeStatus(null), 'unknown');
  assert.strictEqual(normalizeStatus(''), 'unknown');
});

test('normalizeChargingState treats a missing state as idle', () => {
  // chargingState is null when nothing is connected.
  assert.strictEqual(normalizeChargingState(null), 'idle');
  assert.strictEqual(normalizeChargingState(undefined), 'idle');
});

test('normalizeChargingState maps the CloudCharge spellings', () => {
  assert.strictEqual(normalizeChargingState('EVConnected'), 'ev_connected');
  assert.strictEqual(normalizeChargingState('Charging'), 'charging');
  assert.strictEqual(normalizeChargingState('SuspendedEVSE'), 'suspended_evse');
  assert.strictEqual(normalizeChargingState('Whatever'), 'unrecognized');
});

test('toEvChargerState maps onto the Homey EV charger states', () => {
  assert.strictEqual(toEvChargerState('charging', 'charging'), 'plugged_in_charging');
  assert.strictEqual(toEvChargerState('ev_connected', 'occupied'), 'plugged_in');
  assert.strictEqual(toEvChargerState('idle', 'preparing'), 'plugged_in');
  assert.strictEqual(toEvChargerState('idle', 'available'), 'plugged_out');
});

test('a paused session uses Homey own paused state, not just plugged in', () => {
  // Homey has plugged_in_paused. Collapsing a pause into "connected" threw away
  // what the user actually wants to see: the car is plugged in but not charging.
  assert.strictEqual(toEvChargerState('suspended_ev', 'suspended_ev'), 'plugged_in_paused');
  assert.strictEqual(toEvChargerState('idle', 'suspended_evse'), 'plugged_in_paused');
  // Charging still wins over pause if the charger reports both.
  assert.strictEqual(toEvChargerState('suspended_evse', 'charging'), 'plugged_in_charging');
});

test('toCapabilityValues converts kW to W', () => {
  // powerConsumption is kW at CloudCharge, measure_power is W in Homey.
  const values = toCapabilityValues({ ...IDLE_OPERATIONAL_DATA, powerConsumption: 7.36 });
  assert.strictEqual(values.measure_power, 7360);
});

test('toCapabilityValues maps the real idle payload', () => {
  const values = toCapabilityValues(IDLE_OPERATIONAL_DATA);

  assert.strictEqual(values.measure_power, 0);
  assert.strictEqual(values.meter_power, 7367.7);
  assert.strictEqual(values.defa_session_energy, 0);
  assert.strictEqual(values.defa_status, 'available');
  assert.strictEqual(values.defa_charging_state, 'idle');
  assert.strictEqual(values.defa_error_code, 'NoError');
  assert.strictEqual(values.evcharger_charging, false);
  assert.strictEqual(values.evcharger_charging_state, 'plugged_out');
});

test('toCapabilityValues reports charging when the car draws power', () => {
  const values = toCapabilityValues({
    ...IDLE_OPERATIONAL_DATA,
    ocpp: { chargingState: 'Charging', status: 'CHARGING', version: 'OCPP16' },
    powerConsumption: 7.4,
    transactionMeterValue: 3.25,
  });

  assert.strictEqual(values.measure_power, 7400);
  assert.strictEqual(values.defa_session_energy, 3.25);
  assert.strictEqual(values.evcharger_charging, true);
  assert.strictEqual(values.evcharger_charging_state, 'plugged_in_charging');
  assert.ok(isCharging(values));
  assert.ok(isPluggedIn(values));
});

test('toCapabilityValues survives a malformed payload', () => {
  const values = toCapabilityValues(null);
  assert.strictEqual(values.measure_power, null);
  assert.strictEqual(values.meter_power, null);
  assert.strictEqual(values.defa_status, 'unknown');
  assert.strictEqual(values.evcharger_charging_state, 'plugged_out');
});

test('hasError only fires on a real error code', () => {
  assert.ok(!hasError(toCapabilityValues(IDLE_OPERATIONAL_DATA)));
  assert.ok(hasError(toCapabilityValues({ ...IDLE_OPERATIONAL_DATA, errorCode: 'GroundFailure' })));
});

test('pickConnectors keeps alias and connector id apart', () => {
  // This is the whole point: alias goes to /charging/start, id goes to
  // /connector/{id}/…. Swap them and both fail silently.
  const connectors = pickConnectors(MY_CHARGERS);

  assert.strictEqual(connectors.length, 1);
  assert.strictEqual(connectors[0].alias, '00.00.00.0000');
  assert.strictEqual(connectors[0].id, '11111111-1111-4111-8111-111111111111');
  assert.notStrictEqual(connectors[0].alias, connectors[0].id);
});

test('pickConnectors falls back to the location when no name is set', () => {
  const connectors = pickConnectors(MY_CHARGERS);
  assert.strictEqual(connectors[0].name, 'Testveien 1');
  assert.strictEqual(connectors[0].vendor, 'DEFA');
  assert.strictEqual(connectors[0].model, 'homeCLU');
  assert.strictEqual(connectors[0].maxPowerKw, 7.4);
});

test('pickConnectors reports that this charger cannot set a current limit', () => {
  // /connector/{id}/maxcurrent/alternatives answers CAPABILITY_NOT_FOUND, and
  // that is mirrored in capabilities.maxPower. The app must not offer what it lacks.
  const connectors = pickConnectors(MY_CHARGERS);
  assert.strictEqual(connectors[0].capabilities.maxPower, false);
  assert.strictEqual(connectors[0].capabilities.ecoMode, true);
});

test('pickConnectors handles an empty or malformed response', () => {
  assert.deepStrictEqual(pickConnectors(null), []);
  assert.deepStrictEqual(pickConnectors({}), []);
  assert.deepStrictEqual(pickConnectors({ receivingAccess: [] }), []);
  assert.deepStrictEqual(pickConnectors({ receivingAccess: [{ chargePoint: null }] }), []);
});

test('pickConnectors deduplicates a connector shared through both lists', () => {
  const payload = {
    receivingAccess: MY_CHARGERS.receivingAccess,
    givingAccess: MY_CHARGERS.receivingAccess,
  };
  assert.strictEqual(pickConnectors(payload).length, 1);
});

test('pickConnectors finds a charger under a list name we have never seen', () => {
  // A user reported "the account has no chargers" on an account with a charger.
  // We have only seen receivingAccess/givingAccess on one account, so the search
  // must not be locked to those two names.
  const connectors = pickConnectors({ someOtherAccess: MY_CHARGERS.receivingAccess });
  assert.strictEqual(connectors.length, 1);
  assert.strictEqual(connectors[0].id, '11111111-1111-4111-8111-111111111111');
});

test('pickConnectors ignores top-level lists that are not charger entries', () => {
  assert.deepStrictEqual(pickConnectors({ notifications: [{ text: 'hei' }] }), []);
  assert.deepStrictEqual(pickConnectors({ tags: ['a', 'b'], timestamp: 1 }), []);
});

test('pickConnectors accepts a bare top-level array of access entries', () => {
  // The /chargers/private shape is unknown: the response may be a bare array.
  const connectors = pickConnectors(MY_CHARGERS.receivingAccess);
  assert.strictEqual(connectors.length, 1);
});

test('pickConnectors reads the /chargers/private wrapper', () => {
  // /chargers/private wraps the charge point in `data`, not `chargePoint`.
  // Confirmed against PrivateChargePoint in ha-defa-power's models.py.
  const priv = MY_CHARGERS.receivingAccess.map((entry) => ({
    access: 'OWNER',
    type: 'PRIVATE',
    data: entry.chargePoint,
  }));

  const connectors = pickConnectors(priv);
  assert.strictEqual(connectors.length, 1);
  assert.strictEqual(connectors[0].id, '11111111-1111-4111-8111-111111111111');
  assert.strictEqual(connectors[0].alias, '00.00.00.0000');
});

test('pickConnectors accepts charge points without an access wrapper', () => {
  const bare = MY_CHARGERS.receivingAccess.map((entry) => entry.chargePoint);
  const connectors = pickConnectors({ chargers: bare });
  assert.strictEqual(connectors.length, 1);
  assert.strictEqual(connectors[0].id, '11111111-1111-4111-8111-111111111111');
});

// --- Invalid 200 responses must not become a falsely safe state -----------
//
// CloudCharge can answer 200 with an empty body (the client returns null) or
// with an HTML error page from a load balancer (the client returns the raw
// text). Without a guard toCapabilityValues() translated both into
// "disconnected, 0 W, no fault", and device.poll() then fired four Flow
// triggers in the middle of an ongoing charging session while a real error code
// disappeared.

test('isOperationalData rejects the payloads a broken 200 actually produces', () => {
  assert.strictEqual(isOperationalData(null), false, 'empty body');
  assert.strictEqual(isOperationalData(undefined), false);
  assert.strictEqual(isOperationalData('<html>502 Bad Gateway</html>'), false, 'invalid JSON');
  assert.strictEqual(isOperationalData(''), false);
  assert.strictEqual(isOperationalData([]), false, 'an array is not operationaldata');
  assert.strictEqual(isOperationalData(IDLE_OPERATIONAL_DATA), true);
  // An object without ocpp is still a response: the guard must not be stricter
  // than necessary, or valid responses with unknown fields get rejected.
  assert.strictEqual(isOperationalData({}), true);
});

test('a broken 200 would otherwise unplug the car, so the guard must reject it', () => {
  // Documents why the guard exists: this is the outcome it prevents.
  const values = toCapabilityValues(null);
  assert.strictEqual(values.evcharger_charging_state, 'plugged_out');
  assert.strictEqual(values.evcharger_charging, false);
  // That is why device.poll() must never feed this into applyValues().
  assert.strictEqual(isOperationalData(null), false);
});

test('a missing errorCode is unknown, not "no error"', () => {
  // "Knows nothing" must not become "no fault". null is not written to the
  // capability, so the last known error code stays.
  const { errorCode, ...withoutErrorCode } = IDLE_OPERATIONAL_DATA;
  assert.strictEqual(toCapabilityValues(withoutErrorCode).defa_error_code, null);
  // An empty string from the API, however, means the charger answered, with no fault.
  assert.strictEqual(toCapabilityValues({ ...IDLE_OPERATIONAL_DATA, errorCode: '' }).defa_error_code, 'NoError');
  assert.strictEqual(toCapabilityValues(IDLE_OPERATIONAL_DATA).defa_error_code, 'NoError');
});

// --- Shared charger discovery --------------------------------------------

test('pickConnectorsFrom merges both charger lists without duplicating', () => {
  // The same charger in both endpoints should give one device, not two.
  const priv = MY_CHARGERS.receivingAccess.map((entry) => ({ data: entry.chargePoint }));
  const merged = pickConnectorsFrom(MY_CHARGERS, priv);
  assert.strictEqual(merged.length, 1);
  assert.strictEqual(merged[0].id, '11111111-1111-4111-8111-111111111111');
});

test('pickConnectorsFrom finds a charger present in only one list', () => {
  // The owner's charger is in /chargers/private while /mychargers is completely
  // empty: exactly the case a user reported.
  const empty = { timestamp: 1, receivingAccess: [], givingAccess: [] };
  const priv = MY_CHARGERS.receivingAccess.map((entry) => ({ data: entry.chargePoint }));
  assert.strictEqual(pickConnectorsFrom(empty, priv).length, 1);
  // And the other way round, when the private endpoint failed and became null.
  assert.strictEqual(pickConnectorsFrom(MY_CHARGERS, null).length, 1);
});

// --- Cloud-based charging current ----------------------------------------

test('currentAlternatives reads the amp keys and finds the range', () => {
  // The response is { amperes: kW }, and the keys do not necessarily come sorted.
  const limits = currentAlternatives({ '20': 13.8, '6': 4.1, '16': 11.0 });
  assert.deepStrictEqual(limits, { min: 6, max: 20, values: [6, 16, 20] });
});

test('currentAlternatives refuses anything that is not a usable answer', () => {
  // Had these given {min:0,max:0}, the slider in Homey would have been unusable.
  assert.strictEqual(currentAlternatives(null), null);
  assert.strictEqual(currentAlternatives({}), null);
  assert.strictEqual(currentAlternatives([]), null);
  assert.strictEqual(currentAlternatives('CAPABILITY_NOT_FOUND'), null);
  assert.strictEqual(currentAlternatives({ tull: 1 }), null);
});

test('currentFromChargePoint finds maxProfileCurrent for the right connector', () => {
  // The current charging current is here, not in /operationaldata.
  const point = {
    id: 'cp-1',
    aliasMap: {
      a1: { id: 'conn-1', maxProfileCurrent: 16 },
      a2: { id: 'conn-2', maxProfileCurrent: 32 },
    },
  };

  assert.strictEqual(currentFromChargePoint(point, 'conn-1'), 16);
  assert.strictEqual(currentFromChargePoint(point, 'conn-2'), 32);
  assert.strictEqual(currentFromChargePoint(point, 'ukjent'), null);
});

test('currentFromChargePoint accepts every wrapper the API uses', () => {
  const point = { id: 'cp-1', aliasMap: { a1: { id: 'conn-1', maxProfileCurrent: 10 } } };

  assert.strictEqual(currentFromChargePoint(point, 'conn-1'), 10, 'direct');
  assert.strictEqual(currentFromChargePoint({ data: point }, 'conn-1'), 10, 'private wrapper');
  assert.strictEqual(currentFromChargePoint({ chargePoint: point }, 'conn-1'), 10, 'access wrapper');
  assert.strictEqual(currentFromChargePoint({ receivingAccess: [{ chargePoint: point }] }, 'conn-1'), 10, 'list');
  assert.strictEqual(currentFromChargePoint(null, 'conn-1'), null);
});
