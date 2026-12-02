'use strict';

// Hvorfor denne finnes: resten av testpakken dekker lib/, som er rene
// funksjoner. drivers/charger/device.js er filen som faktisk kjører på Homey-en,
// og den var helt utestet fordi `require('homey')` ikke finnes lokalt. 1.1.11
// gikk ut med et kall til isPluggedIn som aldri var importert. Hver polling
// kastet ReferenceError, enheten ble utilgjengelig, og de gamle verdiene sto
// igjen i UI-et som om laderen fortsatt ladet. Validering og 154 andre tester
// så ingenting.
//
// Her stubbes 'homey' i modulloaderen, slik at device.js kan lastes og
// pollingen kjøres mot en falsk klient.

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

// Et svar som ligner det CloudCharge faktisk gir for en lader med bilen
// tilkoblet og en økt i gang.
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

test('en polling leser av laderen uten å kaste', async () => {
  const { device, written, errors } = build();

  await device.poll();

  assert.deepEqual(errors, [], `pollingen logget feil: ${errors.join(' | ')}`);
  assert.equal(written.get('defa_status'), 'preparing');
  assert.equal(written.get('meter_power'), 1234.5);
  assert.ok(device._previous, '_previous skal være satt etter en vellykket polling');
});

test('måleren som stiger med bilen tilkoblet regnes som lading', async () => {
  const { device } = build();

  // Første avlesning setter utgangspunktet.
  await device.poll();
  assert.equal(device._lastMeterRiseAt, 0, 'ingen stigning å måle ennå');

  // Andre avlesning med høyere livstidsmåler: beviset på at laderen leverer.
  device.homey.app.getClient = () => ({
    getOperationalData: async () => operationalData({ meterValue: 1235.0 }),
    startLiveConsumption: async () => {},
  });
  device._polling = false;
  await device.poll();

  assert.ok(device._lastMeterRiseAt > 0, 'stigningen skal være registrert');
  assert.equal(device._previous.evcharger_charging, true);
});

test('bilen koblet fra nullstiller leveringsbeviset', async () => {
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

test('et 200-svar uten brukbar kropp behandles som feil, ikke som tilstand', async () => {
  const { device, written, errors } = build({ data: 'OK' });

  await device.poll();

  assert.equal(device._consecutiveFailures, 1);
  assert.equal(written.size, 0, 'ingen kapabiliteter skal skrives fra et ødelagt svar');
  assert.ok(errors.length > 0);
});

test('en feilende henting markerer enheten utilgjengelig etter nok forsøk', async () => {
  const { device, availability } = build({ fail: new Error('ETIMEDOUT') });

  for (let i = 0; i < 5; i += 1) {
    device._polling = false;
    await device.poll();
  }

  assert.ok(device._consecutiveFailures >= 5);
  assert.ok(availability.includes(false), 'enheten skal bli markert utilgjengelig');
});
