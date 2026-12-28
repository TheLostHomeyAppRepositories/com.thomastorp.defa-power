'use strict';

const {
  DEV_TOKENS,
  DEFAULT_DEV_TOKEN,
  resolveSession,
  maskSecret,
  normalizePhoneNumber,
  isValidPhoneNumber,
  isValidSmsCode,
} = require('./lib/cloudcharge-config');
const { pickConnectorsFrom } = require('./lib/connector-state');

// Which app slot Homey should occupy. CloudCharge allows one active session
// per app, so if you pick the app you do not use on your phone, the two stop
// kicking each other out.
const SLOTS = {
  cloud_charge: DEV_TOKENS.cloud_charge,
  defa_power: DEV_TOKENS.defa_power,
};

const fail = (error) => ({
  ok: false,
  code: (error && error.code) || 'unknown',
  message: error && error.message,
});

module.exports = {
  // The settings page only shows masked values: the full token never leaves
  // the app.
  async getSession({ homey }) {
    const { userId, token, devToken, source } = resolveSession(homey.settings);

    const slot = Object.keys(SLOTS).find((key) => SLOTS[key] === devToken) || 'custom';

    return {
      loggedIn: Boolean(userId && token),
      userId: maskSecret(userId),
      token: maskSecret(token),
      devToken: maskSecret(devToken),
      slot,
      source,
    };
  },

  async testConnection({ homey }) {
    const client = homey.app.getClient();

    if (!client.hasSession()) {
      return { ok: false, code: 'not_logged_in', connectors: 0 };
    }

    try {
      // Both endpoints, the same discovery that pairing uses. With /mychargers
      // alone this reported "the account has no chargers" for an account where
      // pairing found the charger just fine.
      const chargers = await client.getMyChargers();
      const priv = await client.getPrivateChargers().catch(() => null);
      const connectors = pickConnectorsFrom(chargers, priv);

      return {
        ok: true,
        connectors: connectors.length,
        names: connectors.map((connector) => connector.name),
      };
    } catch (error) {
      return { ...fail(error), connectors: 0 };
    }
  },

  // The SMS is always sent as DEFA Power. It is the only app CloudCharge
  // actually delivers the code for: the CloudCharge token gives 200 OK and a
  // valid loginAttempt, but the message never arrives.
  async sendCode({ homey, body }) {
    const phone = body && body.phone;
    if (!isValidPhoneNumber(phone)) return { ok: false, code: 'invalid_phone_number' };

    const normalized = normalizePhoneNumber(phone);

    try {
      await homey.app.getClient().sendSmsCode(normalized, DEFAULT_DEV_TOKEN);
      homey.app.setPendingPhone(normalized);
      return { ok: true, phone: normalized };
    } catch (error) {
      return fail(error);
    }
  },

  // The code is redeemed against the chosen app slot. Whether CloudCharge
  // allows the code to be requested as one app and redeemed as another is
  // precisely what decides if Homey can stop fighting with the phone app.
  async login({ homey, body }) {
    const code = body && body.code;
    if (!isValidSmsCode(code)) return { ok: false, code: 'invalid_code' };

    const phone = homey.app.getPendingPhone();
    if (!phone) return { ok: false, code: 'no_phone' };

    const slot = (body && body.slot) || 'defa_power';
    const devToken = SLOTS[slot] || DEFAULT_DEV_TOKEN;

    try {
      const credentials = await homey.app.getClient().loginWithCode(phone, code, devToken);

      homey.app.setDevToken(devToken);
      homey.app.saveSession(credentials);
      homey.app.setPendingPhone('');

      return { ok: true, slot };
    } catch (error) {
      return fail(error);
    }
  },

  async logout({ homey }) {
    await homey.app.logout();
    return { ok: true };
  },
};
