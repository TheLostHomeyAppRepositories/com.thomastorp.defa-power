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

  // The device keeps the meter floor in its store. Without these the poll
  // throws before it ever reaches the values it is meant to apply.
  const store = new Map();
  device.getStoreValue = (key) => (store.has(key) ? store.get(key) : null);
  device.setStoreValue = async (key, value) => { store.set(key, value); };
  device.unsetStoreValue = async (key) => { store.delete(key); };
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

// --- The displayed timestamp -----------------------------------------------
//
// "Last update" is the one string the app formats itself. The language used to
// be a choice between Norwegian and English, which meant the other eleven
// languages read an English date once the app was translated. Verified against
// Homey Pro: its Node carries the full locale data, so these tags really do
// produce localised months and not a silent English fallback.

function timestampIn(language, timeZone = 'Europe/Oslo') {
  const device = new DefaChargerDevice();

  device.homey = {
    i18n: { getLanguage: () => language },
    clock: { getTimezone: () => timeZone },
  };

  return device.timestamp();
}

test('every supported language gets its own date, not an English one', () => {
  const english = timestampIn('en');

  for (const language of ['no', 'nl', 'de', 'fr', 'it', 'sv', 'es', 'da', 'ru', 'pl', 'ko', 'ar']) {
    assert.notStrictEqual(timestampIn(language), english,
      `${language} fell back to the English date`);
  }
});

test('the non-latin languages are really translated', () => {
  assert.match(timestampIn('ko'), /\uc6d4/, 'Korean should name the month with 월');
  assert.match(timestampIn('ru'), /[\u0400-\u04FF]/, 'Russian should be Cyrillic');
  assert.match(timestampIn('ar'), /[\u0600-\u06FF]/, 'Arabic should be Arabic script');
});

test('"no" is mapped to nb: it is a language, not a formatting locale', () => {
  // Intl silently falls back on "no" in some builds, which would quietly undo
  // the Norwegian formatting this app has always had.
  const expected = new Intl.DateTimeFormat('nb-NO', {
    timeZone: 'Europe/Oslo', day: 'numeric', month: 'short',
  }).format(new Date()).replace(/\.$/, '');

  assert.ok(timestampIn('no').startsWith(expected));
});

test('an unknown language degrades to a readable date instead of throwing', () => {
  const stamp = timestampIn('zz');
  assert.strictEqual(typeof stamp, 'string');
  assert.ok(stamp.length > 0);
});

test('the timezone follows the Homey, not the machine the app runs on', () => {
  const oslo = timestampIn('en', 'Europe/Oslo');
  const auckland = timestampIn('en', 'Pacific/Auckland');

  // Same instant, two clocks: if the timezone were ignored these would match
  // for all but a sliver of the day.
  assert.notStrictEqual(oslo, auckland);
});

// --- The meter floor, through a real poll ----------------------------------

test('a poll does not write a cloud zero over a known meter', async () => {
  const { device, written, logged } = build({ data: operationalData({ meterValue: 0 }) });

  device._meterState = { floor: 4218.3 };
  device.client = () => ({
    getOperationalData: async () => operationalData({ meterValue: 0 }),
    startLiveConsumption: async () => {},
    getTransactions: async () => [{ connectorUuid: 'c1', meterEnd: 4218.3 }],
  });

  await device.poll();

  assert.equal(written.get('meter_power'), 4218.3, 'the total must survive the cloud forgetting it');
  assert.ok(logged.some((line) => line.includes('keeping the higher figure')),
    'rewriting the meter has to be logged, not silent');
});

test('a poll follows the meter back up the moment the cloud recovers', async () => {
  const { device, written } = build({ data: operationalData({ meterValue: 7400 }) });

  device._meterState = { floor: 4218.3 };

  await device.poll();

  assert.equal(written.get('meter_power'), 7400, 'no offset is ever added');
  assert.equal(device._meterState.floor, 7400);
});

test('the session history lifts a Homey that has been showing zero', async () => {
  const { device, written } = build({ data: operationalData({ meterValue: 0 }) });

  device._meterState = { floor: 0 };
  device.client = () => ({
    getOperationalData: async () => operationalData({ meterValue: 0 }),
    startLiveConsumption: async () => {},
    getTransactions: async () => [{ connectorUuid: 'c1', meterEnd: 127.4 }, { connectorUuid: 'c1', meterEnd: 4218.3 }, { connectorUuid: 'another-charger', meterEnd: 90000 }],
  });

  // The floor starts at 0, so the first poll has nothing to hold on to and the
  // history is never consulted. The second one has.
  await device.poll();
  await device.poll();

  assert.equal(device._meterState.floor, 4218.3);
  assert.equal(written.get('meter_power'), 4218.3);
});

test('a failing history lookup never breaks the poll', async () => {
  const { device, errors } = build({ data: operationalData({ meterValue: 0 }) });

  device._meterState = { floor: 4218.3 };
  device.client = () => ({
    getOperationalData: async () => operationalData({ meterValue: 0 }),
    startLiveConsumption: async () => {},
    getTransactions: async () => { throw new Error('CloudCharge is down'); },
  });

  await device.poll();

  assert.ok(errors.some((line) => line.includes('Could not read the session history')));
  assert.ok(!errors.some((line) => line.includes('in a row')), 'the poll itself must still succeed');
});
