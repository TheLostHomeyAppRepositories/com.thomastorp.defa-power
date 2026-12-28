'use strict';

const Homey = require('homey');
const { version } = require('./app.json');
const { CloudChargeClient } = require('./lib/cloudcharge-client');
const {
  API_BASE_URL,
  MIN_REQUEST_INTERVAL_MS,
  SETTING_USER_ID,
  SETTING_TOKEN,
  SETTING_DEV_TOKEN,
  resolveSession,
  maskSecret,
} = require('./lib/cloudcharge-config');

const TRIGGER_CARDS = [
  'defa_charging_started',
  'defa_charging_stopped',
  'defa_car_connected',
  'defa_car_disconnected',
  'defa_status_changed',
  'defa_error_occurred',
  'defa_error_cleared',
  'defa_eco_mode_changed',
  'defa_plug_and_charge_changed',
  'defa_charge_offline_changed',
];

class DefaPowerApp extends Homey.App {
  async onInit() {
    this._client = null;
    this._triggers = new Map();
    // Logging in from the settings page takes two calls (SMS, then code), so
    // the number has to survive between them.
    this._pendingPhone = '';

    this.registerFlowCards();

    // Deliberately no listener on settings here. The app is the only writer, and
    // a listener that tears the client down in the middle of pairing forces the
    // next call to read the session back from settings before the write is
    // visible. Instead the session is set explicitly on the client, see
    // saveSession().

    const { userId, token, devToken, source } = resolveSession(this.homey.settings);
    this.log(
      `DEFA Power v${version} initialized — session ${source}`
      + (userId ? `, user ${maskSecret(userId)}, token ${maskSecret(token)}` : '')
      + `, devToken ${maskSecret(devToken)}`,
    );
  }

  getClient() {
    if (!this._client) {
      const { userId, token, devToken } = resolveSession(this.homey.settings);

      this._client = new CloudChargeClient({
        baseUrl: API_BASE_URL,
        minRequestInterval: MIN_REQUEST_INTERVAL_MS,
        devToken,
        log: (...args) => this.log('[cloudcharge]', ...args),
      });

      if (userId && token) this._client.setSession({ userId, token });
      this.log(`CloudCharge client created, ${userId ? 'with' : 'without'} a stored session`);
    }
    return this._client;
  }

  resetClient() {
    if (!this._client) return;
    this._client = null;
    this.log('Session changed, rebuilding the CloudCharge client on the next call');
  }

  // The session must survive a restart, and env.json is not delivered on Homey
  // Pro, so it is stored in the app settings. But it is also set directly on
  // the client: the rest of pairing happens within milliseconds and must not
  // depend on the write being readable right away.
  saveSession({ userId, token }) {
    this.homey.settings.set(SETTING_USER_ID, userId);
    this.homey.settings.set(SETTING_TOKEN, token);
    this.getClient().setSession({ userId, token });
    this.log(`Session saved: user ${maskSecret(userId)}, token ${maskSecret(token)}`);
  }

  clearStoredSession() {
    this.homey.settings.unset(SETTING_USER_ID);
    this.homey.settings.unset(SETTING_TOKEN);
    if (this._client) this._client.clearSession();
  }

  setPendingPhone(phone) {
    this._pendingPhone = phone || '';
  }

  getPendingPhone() {
    return this._pendingPhone;
  }

  // Which app Homey pretends to be. CloudCharge allows one session per app, so
  // this decides whether your phone app kicks Homey out or not.
  setDevToken(devToken) {
    this.homey.settings.set(SETTING_DEV_TOKEN, devToken);
    this.resetClient();
    this.log(`devToken changed to ${maskSecret(devToken)}`);
  }

  async logout() {
    const client = this.getClient();
    try {
      if (client.hasSession()) await client.logout();
    } catch (error) {
      // The session is cleared locally regardless: an error here usually just
      // means the token was already dead, and should not show as a failed logout.
      this.log('Logout against CloudCharge failed, clearing locally anyway:', error.message);
    } finally {
      this.clearStoredSession();
      this.resetClient();
    }
  }

  // The devices call this; the cards are fetched once at startup.
  async triggerDeviceFlow(id, device, tokens = {}) {
    const card = this._triggers.get(id);
    if (!card) return;

    try {
      await card.trigger(device, tokens);
    } catch (error) {
      this.error(`Flow card ${id} failed`, error);
    }
  }

  registerFlowCards() {
    for (const id of TRIGGER_CARDS) {
      this._triggers.set(id, this.homey.flow.getDeviceTriggerCard(id));
    }

    this.homey.flow
      .getConditionCard('defa_condition_charging')
      .registerRunListener(({ device }) => Boolean(device.getCapabilityValue('evcharger_charging')));

    this.homey.flow
      .getConditionCard('defa_condition_car_connected')
      .registerRunListener(({ device }) =>
        device.getCapabilityValue('evcharger_charging_state') !== 'plugged_out');

    this.homey.flow
      .getConditionCard('defa_condition_eco_mode')
      .registerRunListener(({ device }) => Boolean(device.getCapabilityValue('defa_eco_mode')));

    // The device answers this itself, from the raw value. The capability holds
    // the translated text, so the comparison that used to be here never matched
    // 'NoError' and the condition returned true even for a fault-free charger.
    this.homey.flow
      .getConditionCard('defa_condition_error')
      .registerRunListener(({ device }) => device.hasActiveError());

    this.homey.flow
      .getActionCard('defa_action_start')
      .registerRunListener(({ device }) => device.startCharging());

    this.homey.flow
      .getActionCard('defa_action_stop')
      .registerRunListener(({ device }) => device.stopCharging());

    this.homey.flow
      .getActionCard('defa_action_set_eco_mode')
      .registerRunListener(({ device, mode }) => device.setEcoMode(mode === 'on'));

    this.homey.flow
      .getActionCard('defa_action_override_schedule')
      .registerRunListener(({ device }) => device.overrideSchedule());

    this.homey.flow
      .getActionCard('defa_action_reset')
      .registerRunListener(({ device, type }) => device.resetCharger(type));

    this.homey.flow
      .getActionCard('defa_action_refresh')
      .registerRunListener(({ device }) => device.refreshNow());

    this.homey.flow
      .getActionCard('defa_action_set_current')
      .registerRunListener(({ device, amps }) => device.setChargeCurrent(amps));

    this.homey.flow
      .getActionCard('defa_action_set_plug_and_charge')
      .registerRunListener(({ device, mode }) => device.setPlugAndCharge(mode === 'on'));

    this.homey.flow
      .getActionCard('defa_action_set_charge_offline')
      .registerRunListener(({ device, mode }) => device.setChargeOffline(mode === 'on'));

    this.homey.flow
      .getConditionCard('defa_condition_plug_and_charge')
      .registerRunListener(({ device }) => Boolean(device.getCapabilityValue('defa_plug_and_charge')));

    this.homey.flow
      .getConditionCard('defa_condition_charge_offline')
      .registerRunListener(({ device }) => Boolean(device.getCapabilityValue('defa_charge_offline')));
  }
}

module.exports = DefaPowerApp;
