'use strict';

const Homey = require('homey');
const { pickConnectorsFrom } = require('../../lib/connector-state');
const {
  DEFAULT_DEV_TOKEN,
  isValidPhoneNumber,
  isValidSmsCode,
  normalizePhoneNumber,
} = require('../../lib/cloudcharge-config');

// The shape of an API response for diagnostics: key names and counts, never
// values, since the responses contain tokens. Shown on the pairing screen on an
// empty result. The text here is technical and deliberately English: it appears
// in the pairing view in all languages and is meant to be copied into a bug
// report. "(nothing)" helped no one.
function describeShape(payload) {
  if (payload === null || payload === undefined) return '(empty)';
  if (Array.isArray(payload)) return `[${payload.length}]`;
  if (typeof payload !== 'object') return `(${typeof payload})`;
  const shape = Object.entries(payload)
    .map(([key, value]) => (Array.isArray(value) ? `${key}[${value.length}]` : key))
    .join(' ');
  return shape || '(no fields)';
}

// CloudCharge error codes translated to something the pairing dialog can show.
const ERROR_KEYS = {
  invalid_phone_number: 'pair.errors.invalid_phone',
  invalid_code: 'pair.errors.invalid_code',
  no_login_attempt: 'pair.errors.no_login_attempt',
  invalid_dev_token: 'pair.errors.invalid_dev_token',
  unauthorized: 'pair.errors.unauthorized',
};

class DefaChargerDriver extends Homey.Driver {
  async onPair(session) {
    this.registerPairHandlers(session, 'pair');
  }

  // Deliberately no onRepair here. The login is app-global and shared by all
  // chargers, so it belongs in the app settings, not in a repair of a single
  // device. The devices become available again by themselves on the next
  // successful poll.

  registerPairHandlers(session, mode) {
    let phoneNumber = '';

    // If we are already logged in, the view jumps straight to device selection.
    session.setHandler('check_session', async () => {
      const client = this.homey.app.getClient();

      if (!client.hasSession()) {
        this.log('check_session: no stored session');
        return { ready: false, mode };
      }

      try {
        await client.getMyChargers();
        this.log('check_session: the stored session is valid');
        return { ready: true, mode };
      } catch (error) {
        this.log('check_session: the stored session no longer works:', error.message);
        return { ready: false, mode };
      }
    });

    session.setHandler('send_code', async ({ phone }) => {
      if (!isValidPhoneNumber(phone)) {
        throw new Error(this.homey.__('pair.errors.invalid_phone'));
      }

      phoneNumber = normalizePhoneNumber(phone);

      try {
        // Always the DEFA Power token, never the stored one. The CloudCharge
        // token answers 200 OK and creates a valid loginAttempt, but the SMS
        // never arrives, so a user who had chosen the CloudCharge slot got
        // "code sent" and waited in vain. The redemption below still uses the
        // chosen slot; that is the whole point of keeping the two apart.
        await this.homey.app.getClient().sendSmsCode(phoneNumber, DEFAULT_DEV_TOKEN);
      } catch (error) {
        throw this.translate(error);
      }

      this.log(`SMS code requested for ${phoneNumber.slice(0, 4)}…`);
      return { phone: phoneNumber };
    });

    session.setHandler('verify_code', async ({ code }) => {
      if (!phoneNumber) throw new Error(this.homey.__('pair.errors.no_phone'));
      if (!isValidSmsCode(code)) throw new Error(this.homey.__('pair.errors.invalid_code'));

      let credentials;
      try {
        credentials = await this.homey.app.getClient().loginWithCode(phoneNumber, code);
      } catch (error) {
        throw this.translate(error);
      }

      this.homey.app.saveSession(credentials);
      this.log('Logged in to CloudCharge');
      return { ok: true, mode };
    });

    // The device list is fetched here instead of through the list_devices
    // template. The template never calls its handler when you navigate to it
    // from a custom view, and the view just stayed blank.
    session.setHandler('list_connectors', async () => this.listConnectors());

    // Shown on the pairing screen when the list is empty. Without this the user
    // has to dig up a diagnostics report to say what happened, and then the
    // report rarely comes. Only the shape of the response: key names and counts.
    session.setHandler('empty_reason', async () => this._lastEmptyShape || '');
  }

  translate(error) {
    const key = ERROR_KEYS[error && error.code];
    if (!key) return error;

    const translated = new Error(this.homey.__(key));
    translated.code = error.code;
    return translated;
  }

  async listConnectors() {
    const client = this.homey.app.getClient();
    this.log(`list_connectors running, session: ${client.hasSession() ? 'yes' : 'no'}`);

    // A charger can be in one of two lists, and not necessarily in both:
    //   /mychargers       : chargers you have been given access to
    //   /chargers/private : your own private charge points
    // ha-defa-power merges both to find chargers, and a user has reported a
    // charger that is invisible in /mychargers. So both are queried, and only
    // /mychargers is allowed to fail the pairing.
    let chargers;
    try {
      chargers = await client.getMyChargers();
    } catch (error) {
      this.error('list_connectors: /mychargers failed', error.code || '', error.message);
      throw this.translate(error);
    }

    let priv = null;
    let privShape = '(failed)';
    try {
      priv = await client.getPrivateChargers();
      privShape = describeShape(priv);
    } catch (error) {
      this.error('/chargers/private failed', error.code || '', error.message);
    }

    const found = pickConnectorsFrom(chargers, priv);

    // Homey's own list_devices template filters out everything already added.
    // We build the list ourselves, so the filtering has to happen here,
    // otherwise the same charger can be added twice.
    const paired = new Set(this.getDevices().map((device) => device.getData().id));
    const connectors = found.filter((connector) => !paired.has(connector.id));

    this.log(
      `Found ${found.length} charge point(s), ${connectors.length} not yet added, `
      + `mychargers: ${describeShape(chargers)}, private: ${privShape}`,
    );

    // The shape is only kept when the account really yielded no chargers. If the
    // filtering above emptied the list, there is nothing wrong to diagnose.
    this._lastEmptyShape = found.length === 0
      ? `mychargers: ${describeShape(chargers)} | private: ${privShape}`
      : null;

    // "The account has no chargers" would be plain wrong here. The view already
    // shows error messages in red, so the true message goes that way.
    if (found.length > 0 && connectors.length === 0) {
      throw new Error(this.homey.__('pair.errors.all_paired'));
    }

    return connectors.map((connector) => ({
      name: connector.name,
      data: {
        // connector.id is the stable ID and is used in /connector/{id}/…
        id: connector.id,
      },
      store: {
        // alias is a different value from id, and the only one that works with
        // /charging/start and /charging/stop.
        alias: connector.alias,
        chargePointId: connector.chargePointId,
      },
      settings: {
        info_connector_id: connector.id,
        info_alias: connector.alias,
        info_serial: connector.serialNumber || '',
        info_firmware: connector.firmwareVersion || '',
      },
    }));
  }
}

module.exports = DefaChargerDriver;
