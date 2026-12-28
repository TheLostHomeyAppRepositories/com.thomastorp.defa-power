'use strict';

// Where CloudCharge is, and which app we pretend to be.
//
// env.json is not delivered on Homey Pro (it silently arrives empty via
// `app run --remote`), so the session lives in the app settings with the
// constants here in lib/ as a fallback.

const API_BASE_URL = 'https://prod.cloudcharge.se/services/user';

// devToken tells CloudCharge which app it thinks it is talking to. The API
// allows one active session per app, so logging in from here logs you out of
// the corresponding phone app.
//
// Only the DEFA Power token actually gets the SMS code delivered. The
// CloudCharge token answers 200 OK on /prelogin and creates a valid
// loginAttempt (/login with a wrong code then answers "Invalid login
// credentials." instead of "No loginAttempts found"), but the SMS never
// arrives. Verified 2026-08-09.
const DEV_TOKENS = {
  defa_power: 'XqP3sCFKdg4vrV8J',
  cloud_charge: 'X5zVn6MCWvrf6ft2',
};

const DEFAULT_DEV_TOKEN = DEV_TOKENS.defa_power;

const SETTING_USER_ID = 'cloudChargeUserId';
const SETTING_TOKEN = 'cloudChargeToken';
const SETTING_DEV_TOKEN = 'cloudChargeDevToken';

// CloudCharge rate limits per token. With less than ~1 s between calls,
// requests start to time out.
const MIN_REQUEST_INTERVAL_MS = 1000;
const REQUEST_TIMEOUT_MS = 30000;

const isNonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0;

// CloudCharge wants digits only. Norwegian eight-digit mobile numbers get the
// country code, so that "900 00 000" and "+47 900 00 000" end up in the same place.
function normalizePhoneNumber(value) {
  const digits = String(value == null ? '' : value).replace(/\D/g, '');
  if (digits.length === 8 && /^[49]/.test(digits)) return `47${digits}`;
  return digits;
}

function isValidPhoneNumber(value) {
  const digits = normalizePhoneNumber(value);
  return digits.length >= 8 && digits.length <= 15;
}

// The code in the SMS is six digits. The Android app's SMS Retriever hash is
// appended to the message, so we pick out the digits and ignore the rest.
function normalizeSmsCode(value) {
  return String(value == null ? '' : value).replace(/\D/g, '');
}

const isValidSmsCode = (value) => /^\d{4,8}$/.test(normalizeSmsCode(value));

const isValidUserId = (value) => isNonEmptyString(value)
  && /^[a-f0-9-]{16,64}$/i.test(value.trim());

const isValidToken = (value) => isNonEmptyString(value)
  && /^[a-z0-9]{8,128}$/i.test(value.trim());

const isValidDevToken = (value) => isNonEmptyString(value)
  && /^[a-z0-9]{8,64}$/i.test(value.trim());

// settings is a Homey ManagerSettings or any object with get().
function resolveSession(settings) {
  let userId = null;
  let token = null;
  let devToken = DEFAULT_DEV_TOKEN;
  let source = 'none';

  if (settings && typeof settings.get === 'function') {
    const storedUserId = settings.get(SETTING_USER_ID);
    const storedToken = settings.get(SETTING_TOKEN);

    if (isValidUserId(storedUserId) && isValidToken(storedToken)) {
      userId = storedUserId.trim();
      token = storedToken.trim();
      source = 'settings';
    }

    const storedDevToken = settings.get(SETTING_DEV_TOKEN);
    if (isValidDevToken(storedDevToken)) devToken = storedDevToken.trim();
  }

  return { userId, token, devToken, source };
}

// For logging and the settings page: never the whole token.
function maskSecret(value) {
  if (!isNonEmptyString(value)) return '';
  const trimmed = value.trim();
  if (trimmed.length <= 8) return '*'.repeat(trimmed.length);
  return `${trimmed.slice(0, 4)}…${trimmed.slice(-4)}`;
}

module.exports = {
  API_BASE_URL,
  DEV_TOKENS,
  DEFAULT_DEV_TOKEN,
  SETTING_USER_ID,
  SETTING_TOKEN,
  SETTING_DEV_TOKEN,
  MIN_REQUEST_INTERVAL_MS,
  REQUEST_TIMEOUT_MS,
  normalizePhoneNumber,
  isValidPhoneNumber,
  normalizeSmsCode,
  isValidSmsCode,
  isValidUserId,
  isValidToken,
  isValidDevToken,
  resolveSession,
  maskSecret,
};
