'use strict';

// The arithmetic around charging current on the local CLU.
//
// The limits are taken from the configurator's own schema (assets/settings.json
// in the CLU web app):
//   maxTotalChargeCurrent : integer, min 7, lessOrEqual homeFuseSize
//   connectors[].maxCurrent : integer, 6–32
//
// The effective charging current is the lower of the two. That is also the key
// to getting below 7 A: the total field refuses it, but the connector field goes
// to 6, and the lowest one wins. A user with solar panels asked for exactly 6 A.
//
// IMPORTANT: the connector field may have been set deliberately by the installer
// based on the cable cross section. We lower it, but never raise it above the
// value it had when the device was paired, see `connectorCeiling`.
//
// Pure functions, no Homey or network dependencies.

const TOTAL_MIN_AMPS = 7;
const CONNECTOR_MIN_AMPS = 6;
const CONNECTOR_MAX_AMPS = 32;

// The fields that must be present before we dare write the configuration back.
// If any of these are missing, we have not read a valid configuration, and a
// write could destroy installation parameters.
const REQUIRED_KEYS = [
  'distNetType',
  'chargePointType',
  'homeFuseSize',
  'connector1Phase',
  'connectors',
];

class CluConfigError extends Error {
  constructor(message, code = 'invalid') {
    super(message);
    this.name = 'CluConfigError';
    this.code = code;
  }
}

// "63A" -> 63
function parseFuseSize(value) {
  const match = /^(\d+)/.exec(String(value == null ? '' : value).trim());
  return match ? Number(match[1]) : null;
}

function toAmps(value) {
  const text = String(value == null ? '' : value).trim();
  // Number('') is 0, and an empty value must not turn into 0 A.
  if (!text) return null;

  const number = Number(text);
  return Number.isFinite(number) ? number : null;
}

function isUsableConfig(config) {
  if (!config || typeof config !== 'object') return false;
  if (!Array.isArray(config.connectors) || config.connectors.length === 0) return false;
  return REQUIRED_KEYS.every((key) => config[key] !== undefined && config[key] !== null);
}

// The lowest connector maxCurrent in the configuration right now.
function connectorMaxFromConfig(config) {
  return (Array.isArray(config && config.connectors) ? config.connectors : [])
    .map((connector) => toAmps(connector && connector.maxCurrent))
    .filter((amps) => amps !== null)
    .reduce((lowest, amps) => (lowest === null ? amps : Math.min(lowest, amps)), null);
}

// The ceiling we never go above. `ceiling` is the value the connector field had
// when the device was paired, stored by the device. Without it we fall back to
// the current value, but then we have never lowered it either.
function connectorCeiling(config, ceiling) {
  const lagret = toAmps(ceiling);
  return lagret === null ? connectorMaxFromConfig(config) : lagret;
}

// What the Homey user can actually choose between.
function resolveCurrentLimits(config, ceiling) {
  const fuse = parseFuseSize(config && config.homeFuseSize);
  const connectorMax = connectorCeiling(config, ceiling);

  const ceilings = [fuse, connectorMax, CONNECTOR_MAX_AMPS].filter((value) => value !== null);
  const max = ceilings.length ? Math.min.apply(null, ceilings) : CONNECTOR_MAX_AMPS;

  // 6 is offered only when we KNOW what the connector field was originally.
  // Without that ceiling a 6 A write would be a one-way door: the next reading
  // would see 6 as the new ceiling, and the user could never get back up.
  const min = toAmps(ceiling) === null ? TOTAL_MIN_AMPS : CONNECTOR_MIN_AMPS;

  return {
    min,
    max: Math.max(min, max),
    fuse,
    connectorMax,
  };
}

// The effective charging current: the lower of the total field and the connector
// field. Reading only the total field, a charger set to 6 A would report 7 or
// more.
function currentFromConfig(config) {
  const total = toAmps(config && config.maxTotalChargeCurrent);
  const connector = connectorMaxFromConfig(config);

  if (total === null) return connector;
  if (connector === null) return total;
  return Math.min(total, connector);
}

function assertUsable(config) {
  if (!isUsableConfig(config)) {
    throw new CluConfigError(
      'Did not read a complete CLU configuration, writing nothing',
      'incomplete_config',
    );
  }
}

// The charge point is found by `address`. With only one charge point the choice
// is obvious; with several we would rather refuse than guess which one is yours.
function resolveConnectorIndex(config, address) {
  const connectors = config.connectors;
  if (connectors.length === 1) return 0;

  if (address === null || address === undefined || address === '') {
    throw new CluConfigError(
      'The charger has several charge points, and we do not know which one belongs to the device',
      'ambiguous_connector',
    );
  }

  const index = connectors.findIndex((c) => Number(c.address) === Number(address));
  if (index < 0) {
    throw new CluConfigError(`Found no charge point with address ${address}`, 'connector_not_found');
  }

  return index;
}

// Plug & Charge: charging is free and can be started without authorisation. Set
// per charge point.
function applyPlugAndCharge(config, address, enabled) {
  assertUsable(config);
  const index = resolveConnectorIndex(config, address);

  return {
    ...config,
    connectors: config.connectors.map((connector, i) =>
      (i === index ? { ...connector, isFree: Boolean(enabled) } : connector)),
  };
}

// Turns Plug & Charge on automatically if the internet connection drops.
function applyChargeOffline(config, enabled) {
  assertUsable(config);
  return { ...config, chargeOffline: Boolean(enabled) };
}

function plugAndChargeFromConfig(config, address) {
  if (!isUsableConfig(config)) return null;
  try {
    return Boolean(config.connectors[resolveConnectorIndex(config, address)].isFree);
  } catch (error) {
    return null;
  }
}

const chargeOfflineFromConfig = (config) =>
  (config && typeof config.chargeOffline === 'boolean' ? config.chargeOffline : null);

// Builds the configuration to send back. Everything except
// maxTotalChargeCurrent is copied unchanged from what we just read: we must
// never invent values for net type, fuse size or phase wiring.
function applyCurrent(config, amps, ceiling) {
  assertUsable(config);

  const requested = toAmps(amps);
  if (requested === null || !Number.isInteger(requested)) {
    throw new CluConfigError(`Charging current must be an integer, got ${amps}`, 'not_integer');
  }

  const limits = resolveCurrentLimits(config, ceiling);
  if (requested < limits.min || requested > limits.max) {
    throw new CluConfigError(
      `Charging current must be between ${limits.min} and ${limits.max} A, got ${requested}`,
      'out_of_range',
    );
  }

  // Two fields, two roles:
  //   below 7 A: the total field refuses, so the connector field is lowered
  //              instead and the total field stays at its own valid value.
  //   7 A or more: the total field is set, and the connector field is set back
  //              to the installer's original ceiling. Without that, an earlier
  //              6 A write would have kept the current down forever.
  //
  // The connector field is never raised above the ceiling. If it says 16 A
  // because the cable can take 16, no Homey Flow must be able to make it 32.
  const tak = connectorCeiling(config, ceiling);
  const connectorVerdi = requested < TOTAL_MIN_AMPS
    ? requested
    : (tak === null ? null : Math.min(tak, CONNECTOR_MAX_AMPS));

  const next = { ...config };

  if (requested >= TOTAL_MIN_AMPS) next.maxTotalChargeCurrent = requested;

  // Touched only when the value really differs. Otherwise a 16 A write would
  // have turned the installer's `"32"` into `32` for no reason: we should hand
  // the configuration back as unchanged as possible.
  if (connectorVerdi !== null) {
    next.connectors = config.connectors.map((connector) => {
      const naa = toAmps(connector && connector.maxCurrent);
      if (naa === null || naa === connectorVerdi) return connector;
      return { ...connector, maxCurrent: connectorVerdi };
    });
  }

  return next;
}

// Safety net: refuses to write if the installation parameters have changed since
// the device was paired. Then there is something we do not understand, and a
// write could do damage.
function assertMatchesExpected(config, expected) {
  if (!expected) return;

  const mismatches = ['distNetType', 'chargePointType', 'homeFuseSize', 'connector1Phase']
    .filter((key) => expected[key] && String(expected[key]) !== String(config[key]))
    .map((key) => `${key}: expected ${expected[key]}, found ${config[key]}`);

  if (mismatches.length) {
    throw new CluConfigError(
      `The CLU configuration has changed since pairing, writing nothing.\n${mismatches.join('\n')}`,
      'config_changed',
    );
  }
}

module.exports = {
  TOTAL_MIN_AMPS,
  CONNECTOR_MIN_AMPS,
  CONNECTOR_MAX_AMPS,
  REQUIRED_KEYS,
  CluConfigError,
  parseFuseSize,
  toAmps,
  isUsableConfig,
  assertUsable,
  resolveConnectorIndex,
  resolveCurrentLimits,
  connectorMaxFromConfig,
  connectorCeiling,
  currentFromConfig,
  plugAndChargeFromConfig,
  chargeOfflineFromConfig,
  applyCurrent,
  applyPlugAndCharge,
  applyChargeOffline,
  assertMatchesExpected,
};
