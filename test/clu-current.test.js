'use strict';

const test = require('node:test');
const assert = require('node:assert');

const {
  TOTAL_MIN_AMPS,
  CONNECTOR_MIN_AMPS,
  CluConfigError,
  parseFuseSize,
  isUsableConfig,
  resolveCurrentLimits,
  currentFromConfig,
  applyCurrent,
  assertMatchesExpected,
} = require('../lib/clu-current');

// Actual response from /get-homeCLU on the charger, 2026-08-09.
const CONFIG = {
  connectors: [
    {
      address: 1,
      energyMeter: true,
      maxCurrent: '32',
      rfid: true,
      rfidGroup: 'None',
      evccType: 'Gen2',
      isFree: true,
      priority: true,
    },
  ],
  distNetType: 'IT',
  chargePointType: 'Single-phase only',
  homeFuseSize: '63A',
  connector1Phase: 'L1-L2',
  homeCluSensor: 'None',
  maxTotalChargeCurrent: '32',
  chargeOffline: false,
};

test('parseFuseSize reads the number out of the label', () => {
  assert.strictEqual(parseFuseSize('63A'), 63);
  assert.strictEqual(parseFuseSize('100A'), 100);
  assert.strictEqual(parseFuseSize(''), null);
  assert.strictEqual(parseFuseSize(null), null);
});

test('resolveCurrentLimits is capped by the connector, not just the fuse', () => {
  // The main fuse is 63 A, but the charge point takes 32 A. Offering 63 A in
  // Homey would be a lie: it has no effect.
  const limits = resolveCurrentLimits(CONFIG, 32);
  // The floor is 6, not 7: below the total field's minimum the connector field is used.
  assert.strictEqual(limits.min, CONNECTOR_MIN_AMPS);
  assert.strictEqual(limits.max, 32);
  assert.strictEqual(limits.fuse, 63);
  assert.strictEqual(limits.connectorMax, 32);
});

test('resolveCurrentLimits follows a smaller fuse when that is the tighter bound', () => {
  const limits = resolveCurrentLimits({ ...CONFIG, homeFuseSize: '20A' });
  assert.strictEqual(limits.max, 20);
});

test('resolveCurrentLimits uses the lowest connector when several exist', () => {
  const limits = resolveCurrentLimits({
    ...CONFIG,
    connectors: [{ maxCurrent: '32' }, { maxCurrent: '16' }],
  });
  assert.strictEqual(limits.max, 16);
});

test('currentFromConfig reads the value the CLU reports as a string', () => {
  assert.strictEqual(currentFromConfig(CONFIG), 32);
  assert.strictEqual(currentFromConfig({}), null);
});

test('isUsableConfig demands the installation parameters', () => {
  assert.ok(isUsableConfig(CONFIG));
  assert.ok(!isUsableConfig(null));
  assert.ok(!isUsableConfig({}));
  assert.ok(!isUsableConfig({ ...CONFIG, connectors: [] }));
  assert.ok(!isUsableConfig({ ...CONFIG, distNetType: undefined }));
});

test('applyCurrent changes only the charging current', () => {
  // The installation parameters must never be touched. As of the 6 A support,
  // connectors[].maxCurrent is written too, but ONLY that field; the rest of
  // the connector block must stay exactly as it was.
  const next = applyCurrent(CONFIG, 10);

  assert.strictEqual(next.maxTotalChargeCurrent, 10);
  assert.strictEqual(next.distNetType, 'IT');
  assert.strictEqual(next.homeFuseSize, '63A');
  assert.strictEqual(next.connector1Phase, 'L1-L2');
  assert.strictEqual(next.chargePointType, 'Single-phase only');

  assert.strictEqual(next.connectors.length, CONFIG.connectors.length);
  next.connectors.forEach((connector, i) => {
    const { maxCurrent, ...resten } = connector;
    const { maxCurrent: _, ...forventet } = CONFIG.connectors[i];
    assert.deepStrictEqual(resten, forventet, 'only maxCurrent should change');
  });
});

test('6 A is reached through the connector field, not the total', () => {
  // The total field refuses below 7 A. The connector field goes to 6, and the
  // effective current is the lower of the two: that is the whole way below 7.
  const next = applyCurrent(CONFIG, 6, 32);

  assert.strictEqual(next.maxTotalChargeCurrent, CONFIG.maxTotalChargeCurrent,
    'the total field should stay untouched below 7 A');
  assert.strictEqual(next.connectors[0].maxCurrent, 6);
  assert.strictEqual(currentFromConfig(next), 6, 'effective current');
});

test('going back above 7 A restores the connector ceiling', () => {
  // Without this an earlier 6 A write would have kept the current down forever.
  const etter6 = applyCurrent(CONFIG, 6, 32);
  const tilbake = applyCurrent(etter6, 16, 32);

  assert.strictEqual(tilbake.maxTotalChargeCurrent, 16);
  assert.strictEqual(tilbake.connectors[0].maxCurrent, 32, 'the ceiling is restored');
  assert.strictEqual(currentFromConfig(tilbake), 16);
});

test('the connector field is never raised above the installer ceiling', () => {
  // If it is at 16 because the cable takes 16, no Flow must be able to make it
  // 32. This is the most important guard in the whole 6 A support.
  const kabel = { ...CONFIG, connectors: [{ ...CONFIG.connectors[0], maxCurrent: 16 }] };

  assert.throws(() => applyCurrent(kabel, 32, 16), (e) => e.code === 'out_of_range');

  const satt = applyCurrent(kabel, 16, 16);
  assert.strictEqual(satt.connectors[0].maxCurrent, 16);

  // And even if the ceiling is read from a configuration already lowered to 6,
  // the stored ceiling must win, not the lowered value.
  const senket = { ...CONFIG, connectors: [{ ...CONFIG.connectors[0], maxCurrent: 6 }] };
  assert.strictEqual(applyCurrent(senket, 16, 16).connectors[0].maxCurrent, 16);
});

test('applyCurrent sends a number, matching the configurator', () => {
  assert.strictEqual(typeof applyCurrent(CONFIG, 16).maxTotalChargeCurrent, 'number');
});

test('applyCurrent refuses to write an incomplete config', () => {
  // This is the guard that stops a half-read configuration from overwriting the
  // net type or fuse size.
  assert.throws(
    () => applyCurrent({ maxTotalChargeCurrent: '32' }, 10),
    (error) => error instanceof CluConfigError && error.code === 'incomplete_config',
  );
});

test('applyCurrent enforces the schema bounds', () => {
  assert.throws(() => applyCurrent(CONFIG, 5, 32), (e) => e.code === 'out_of_range');
  assert.throws(() => applyCurrent(CONFIG, 33), (e) => e.code === 'out_of_range');
  assert.throws(() => applyCurrent(CONFIG, 10.5), (e) => e.code === 'not_integer');
  assert.throws(() => applyCurrent(CONFIG, 'abc'), (e) => e.code === 'not_integer');
});

test('applyCurrent accepts both ends of the range', () => {
  assert.strictEqual(applyCurrent(CONFIG, 7).maxTotalChargeCurrent, 7);
  assert.strictEqual(applyCurrent(CONFIG, 32).maxTotalChargeCurrent, 32);
});

test('assertMatchesExpected blocks a write when the installation changed', () => {
  const expected = {
    distNetType: 'IT',
    chargePointType: 'Single-phase only',
    homeFuseSize: '63A',
    connector1Phase: 'L1-L2',
  };

  assert.doesNotThrow(() => assertMatchesExpected(CONFIG, expected));
  assert.throws(
    () => assertMatchesExpected({ ...CONFIG, homeFuseSize: '20A' }, expected),
    (error) => error.code === 'config_changed',
  );
  assert.throws(
    () => assertMatchesExpected({ ...CONFIG, distNetType: 'TN' }, expected),
    (error) => error.code === 'config_changed',
  );
});

test('assertMatchesExpected is a no-op without a baseline', () => {
  assert.doesNotThrow(() => assertMatchesExpected(CONFIG, null));
});

test('6 A is refused when the ceiling is unknown', () => {
  // Without a stored ceiling 6 A would be a one-way door: the next reading would
  // have seen 6 as the new ceiling. So we refuse instead, and the floor is 7 as
  // before.
  assert.strictEqual(resolveCurrentLimits(CONFIG).min, TOTAL_MIN_AMPS);
  assert.throws(() => applyCurrent(CONFIG, 6), (e) => e.code === 'out_of_range');
});
