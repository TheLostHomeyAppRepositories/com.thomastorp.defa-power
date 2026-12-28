'use strict';

// Why this exists: the rest of the test suite covers lib/, which is pure
// functions. drivers/charger/device.js is the file that actually runs on the
// Homey, and it was completely untested because `require('homey')` does not
// exist locally. 1.1.11 shipped with a call to isPluggedIn that was never
// imported. Every poll threw a ReferenceError, the device became unavailable,
// and the old values stayed in the UI as if the charger were still charging.
// Validation and 154 other tests saw nothing.
//
// Here 'homey' is stubbed in the module loader, so device.js can be loaded and
// the polling run against a fake client.

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

class StubDevice {
  log() {}

  error() {}
}

const homeyStub = {
  Device: StubDevice,
  App: class {},
  Driver: class {},
};

const originalLoad = Module._load;
Module._load = function stubbedLoad(request, ...rest) {
  if (request === 'homey') return homeyStub;
  return originalLoad.call(this, request, ...rest);
};

let DefaChargerDevice;
try {
  // eslint-disable-next-line global-require
  DefaChargerDevice = require('../drivers/charger/device');
} finally {
  Module._load = originalLoad;
}

const CAPABILITIES = [
  'onoff',
  'measure_power',
  'meter_power',
  'defa_status',
  'defa_charging_state',
  'defa_session_energy',
  'defa_error_code',
  'defa_last_update',
  'evcharger_charging',
  'evcharger_charging_state',
];

// A response resembling what CloudCharge actually gives for a charger with the
// car connected and a session in progress.
function operationalData({ ocpp = {}, ...overrides } = {}) {
  return {
    ocpp: {
      status: 'Preparing',
      chargingState: 'SuspendedEV',
      ...ocpp,
    },
    powerConsumption: 0,
    meterValue: 1234.5,
    transactionMeterValue: 0,
    errorCode: 'NoError',
    ...overrides,
  };
}

function build({ data = operationalData(), fail = null } = {}) {
  const written = new Map();
  const logged = [];
  const errors = [];
  const availability = [];

  const device = new DefaChargerDevice();

  Object.assign(device, {
    _connectorId: 'c1',
    _alias: 'alias',
    _stopped: false,
    _previous: null,
    _lastSessionEnergy: 0,
    _liveConsumptionStarted: false,
    _lastMeterRiseAt: 0,
    _consecutiveFailures: 0,
    _polling: false,
    _nextPollAt: 0,
    _lastUpdateWrittenAt: 0,
    _timeFormatter: null,
    _dateFormatter: null,
    _ecoRefreshedAt: Date.now(),
    _ecoSupported: false,
    _clu: null,
    _cluRefreshedAt: Date.now(),
    _cloudCurrent: null,
    _cloudCurrentRefreshedAt: Date.now(),
    _cloudCurrentSupported: false,
  });

  device.homey = {
    app: {
      getClient: () => ({
        getOperationalData: async () => {
          if (fail) throw fail;
          return data;
        },
        startLiveConsumption: async () => {},
      }),
      triggerDeviceFlow: async () => {},
    },
    i18n: { getLanguage: () => 'no' },
    __: (key) => key,
    setTimeout: () => null,
    clearTimeout: () => {},
  };

  device.log = (...args) => logged.push(args.join(' '));
  device.error = (...args) => errors.push(args.join(' '));
  device.getSetting = () => undefined;
  device.getSettings = () => ({});
  device.hasCapability = (id) => CAPABILITIES.includes(id);
  device.setCapabilityValue = async (id, value) => { written.set(id, value); };
  device.getCapabilityValue = (id) => written.get(id);
  device.getAvailable = () => true;
  device.setAvailable = async () => { availability.push(true); };
  device.setUnavailable = async () => { availability.push(false); };
  device.schedulePoll = () => {};

  return {
    device, written, logged, errors, availability,
  };
}

test('a poll reads the charger without throwing', async () => {
  const { device, written, errors } = build();

  await device.poll();

  assert.deepEqual(errors, [], `the poll logged errors: ${errors.join(' | ')}`);
  assert.equal(written.get('defa_status'), 'preparing');
  assert.equal(written.get('meter_power'), 1234.5);
  assert.ok(device._previous, '_previous should be set after a successful poll');
});

test('a meter rising with the car connected counts as charging', async () => {
  const { device } = build();

  // The first reading sets the baseline.
  await device.poll();
  assert.equal(device._lastMeterRiseAt, 0, 'no rise to measure yet');

  // Second reading with a higher lifetime meter: proof the charger is delivering.
  device.homey.app.getClient = () => ({
    getOperationalData: async () => operationalData({ meterValue: 1235.0 }),
    startLiveConsumption: async () => {},
  });
  device._polling = false;
  await device.poll();

  assert.ok(device._lastMeterRiseAt > 0, 'the rise should be recorded');
  assert.equal(device._previous.evcharger_charging, true);
});

test('a disconnected car resets the delivery evidence', async () => {
  const { device } = build();
  device._lastMeterRiseAt = Date.now();

  device.homey.app.getClient = () => ({
    getOperationalData: async () => operationalData({
      ocpp: { status: 'Available', chargingState: 'Idle' },
    }),
    startLiveConsumption: async () => {},
  });

  await device.poll();

  assert.equal(device._lastMeterRiseAt, 0);
});

test('a 200 response without a usable body is treated as an error, not as state', async () => {
  const { device, written, errors } = build({ data: 'OK' });

  await device.poll();

  assert.equal(device._consecutiveFailures, 1);
  assert.equal(written.size, 0, 'no capabilities should be written from a broken response');
  assert.ok(errors.length > 0);
});

test('a failing fetch marks the device unavailable after enough attempts', async () => {
  const { device, availability } = build({ fail: new Error('ETIMEDOUT') });

  for (let i = 0; i < 5; i += 1) {
    device._polling = false;
    await device.poll();
  }

  assert.ok(device._consecutiveFailures >= 5);
  assert.ok(availability.includes(false), 'the device should be marked unavailable');
});
