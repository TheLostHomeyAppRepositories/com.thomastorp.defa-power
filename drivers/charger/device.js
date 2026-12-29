'use strict';

const Homey = require('homey');
const { stepMeter, raiseFloor } = require('../../lib/meter-baseline');

const {
  toCapabilityValues,
  isCharging,
  isPluggedIn,
  isOperationalData,
  currentAlternatives,
  currentFromChargePoint,
} = require('../../lib/connector-state');
const { CluClient } = require('../../lib/clu-client');
const {
  resolveCurrentLimits,
  connectorMaxFromConfig,
  currentFromConfig,
  plugAndChargeFromConfig,
  chargeOfflineFromConfig,
} = require('../../lib/clu-current');
const {
  meterRose,
  isDelivering,
  withDeliveryEvidence,
  detectTransitions,
  nextSessionEnergy,
  needsLiveConsumption,
  nextLiveConsumptionState,
  backoffSeconds,
  shouldMarkUnavailable,
} = require('../../lib/device-transitions');

const DEFAULT_IDLE_INTERVAL = 60;
const DEFAULT_CHARGING_INTERVAL = 10;

// Eco mode changes rarely, and every call eats into the rate limit.
const ECO_REFRESH_INTERVAL_MS = 15 * 60 * 1000;

// The charging current is read from the charger itself, not from the cloud. It
// only changes when someone changes it, so reading it rarely is enough.
const CLU_CAPABILITIES = ['defa_charge_current', 'defa_plug_and_charge', 'defa_charge_offline'];
const CLU_REFRESH_INTERVAL_MS = 15 * 60 * 1000;

// Plug & Charge and offline charging only exist in the charger's own
// configurator. Charging current, however, can be set through the cloud on some
// chargers, so that capability has two possible owners and must not be removed
// just because the CLU is off.
const CLU_ONLY_CAPABILITIES = ['defa_plug_and_charge', 'defa_charge_offline'];

// Homey's language codes are valid BCP 47 tags on their own, so they go straight
// to Intl. Only two need help: "no" is not a formatting locale (nb is), and
// English is pinned to en-GB for a day-first date. This used to be a choice
// between those two alone, which left the other eleven languages reading an
// English date once the app was translated.
const DATE_LOCALES = { no: 'nb-NO', en: 'en-GB' };

class DefaChargerDevice extends Homey.Device {
  async onInit() {
    const store = this.getStore();

    this._connectorId = this.getData().id;
    this._alias = store.alias || null;
    this._pollTimer = null;
    this._stopped = false;
    this._previous = null;
    this._meterState = this.getStoreValue('meterFloor') || null;
    this._meterFloorChecked = false;
    this._lastSessionEnergy = 0;
    this._liveConsumptionStarted = false;
    // When the lifetime meter last rose. The only independent proof that the
    // charger is delivering when the session is not registered to the user.
    this._lastMeterRiseAt = 0;
    this._consecutiveFailures = 0;
    this._polling = false;
    this._nextPollAt = 0;
    this._lastUpdateWrittenAt = 0;
    this._timeFormatter = null;
    this._dateFormatter = null;
    this._ecoRefreshedAt = 0;
    this._ecoWriteSeq = 0;
    // "Not supported" is remembered across restarts: the OOM killer restarts
    // the app often enough that it would otherwise cost one wasted cloud call
    // every time.
    this._ecoSupported = this.getStoreValue('ecoUnsupported') !== true;
    this._clu = null;
    this._cluLimits = null;
    this._cluRefreshedAt = 0;
    this._cluWriteSeq = 0;
    this._cluSnapshot = null;
    this._cluListenerRegistered = false;
    this._currentListenerRegistered = false;
    this._cloudCurrent = null;
    this._cloudCurrentRefreshedAt = 0;
    // Like eco: "not supported" is remembered across restarts, so we avoid one
    // wasted cloud call every time the app starts.
    this._cloudCurrentSupported = this.getStoreValue('cloudCurrentUnsupported') !== true;

    if (!this._alias) {
      // Without an alias neither start nor stop works. It should not be possible
      // after pairing, but a device from an older version may lack it.
      this.error('The device has no alias, so start and stop will not work');
    }

    this.registerCapabilityListeners();
    await this.syncLocalControl();
    this.log(`DEFA Power charger ready: connector ${this._connectorId}, alias ${this._alias}`);

    this.schedulePoll(0);
  }

  onDeleted() {
    this.stopPolling();
  }

  onUninit() {
    this.stopPolling();
  }

  async onSettings({ newSettings, changedKeys }) {
    if (changedKeys.some((key) => key.startsWith('poll_interval'))) {
      this.log('Poll interval changed, rescheduling the next poll');
      this.schedulePoll(1);
    }

    // newSettings, not getSetting(): the new values are not written yet when
    // this runs.
    if (changedKeys.some((key) => key.startsWith('clu_'))) {
      await this.syncLocalControl(newSettings);
    }
  }

  // --- Setup --------------------------------------------------------------

  client() {
    return this.homey.app.getClient();
  }

  idleInterval() {
    const value = Number(this.getSetting('poll_interval_idle'));
    return Number.isFinite(value) && value >= 5 ? value : DEFAULT_IDLE_INTERVAL;
  }

  chargingInterval() {
    const value = Number(this.getSetting('poll_interval_charging'));
    return Number.isFinite(value) && value >= 5 ? value : DEFAULT_CHARGING_INTERVAL;
  }

  registerCapabilityListeners() {
    this.registerCapabilityListener('evcharger_charging', (value) =>
      (value ? this.startCharging() : this.stopCharging()));

    this.registerCapabilityListener('defa_eco_mode', (value) => this.setEcoMode(Boolean(value)));
    this.registerCapabilityListener('defa_button_override', () => this.overrideSchedule());
    this.registerCapabilityListener('defa_button_reset', () => this.resetCharger('soft'));
    this.registerCapabilityListener('defa_button_refresh', () => this.refreshNow());
  }

  // --- Polling ------------------------------------------------------------

  stopPolling() {
    this._stopped = true;
    if (this._pollTimer) {
      this.homey.clearTimeout(this._pollTimer);
      this._pollTimer = null;
    }
  }

  schedulePoll(seconds) {
    if (this._stopped) return;

    const at = Date.now() + Math.max(0, seconds) * 1000;

    // An already scheduled poll that fires earlier is left in place. Without
    // this, the finally block of a running poll overwrote the 3-second timer
    // that start/stop had just scheduled, and the status lagged for up to a
    // minute.
    if (this._pollTimer && this._nextPollAt <= at) return;
    if (this._pollTimer) this.homey.clearTimeout(this._pollTimer);

    this._nextPollAt = at;
    this._pollTimer = this.homey.setTimeout(() => {
      this._pollTimer = null;
      this.poll().catch((error) => this.error('Unexpected error during polling', error));
    }, Math.max(0, seconds) * 1000);
  }

  async refreshNow() {
    await this.poll();
  }

  async poll() {
    if (this._stopped) return;

    // The refresh button and the Flow card can hit in the middle of a scheduled
    // poll. Two parallel polls read the same _previous and fire the Flow
    // triggers twice, so whoever comes last has to wait.
    if (this._polling) return;
    this._polling = true;

    let nextInterval = this.idleInterval();

    try {
      const data = await this.client().getOperationalData(this._connectorId);

      // A 200 response without a usable body is not a state, it is an error.
      // Treated as state, the charger reports "disconnected, no fault" and
      // fires Flow triggers in the middle of an ongoing charging session.
      if (!isOperationalData(data)) {
        throw new Error(`CloudCharge answered 200 without usable data (${typeof data})`);
      }

      const raw = toCapabilityValues(data);

      // Before anything downstream looks at the meter. Everything from here on,
      // including the rise detection that decides whether the charger is
      // delivering, must see one consistent number.
      await this.guardMeter(raw);

      // The lifetime meter decides when the session-based fields are empty. See
      // lib/device-transitions.js for why this is necessary.
      if (meterRose(this._previous, raw)) this._lastMeterRiseAt = Date.now();
      if (!isPluggedIn(raw)) this._lastMeterRiseAt = 0;

      const delivering = isDelivering(this._lastMeterRiseAt, Date.now(), raw);
      const values = withDeliveryEvidence(raw, delivering);

      if (delivering && !isCharging(raw)) {
        this.log(
          'The meter is rising while CloudCharge reports '
          + `${raw.defa_charging_state}: treating it as charging`,
        );
      }

      await this.applyValues(values);
      this._consecutiveFailures = 0;
      nextInterval = isCharging(values) ? this.chargingInterval() : this.idleInterval();

      if (!this.getAvailable()) await this.setAvailable();
      await this.maybeRefreshEcoMode();
      await this.refreshLocalSettings();
      await this.syncCloudCurrent();
    } catch (error) {
      nextInterval = await this.handleError(error);
    } finally {
      this._polling = false;
      this.schedulePoll(nextInterval);
    }
  }

  // CloudCharge can report a lifetime meter of 0 for a charger whose own meter
  // is fine: measured here, 0 from the cloud against 7367.79 kWh on the
  // charger's EM111. Writing that 0 would throw away the user's history and
  // skew Homey's energy statistics, so the reading is kept from falling below
  // what we already know. See lib/meter-baseline.js for why this is a floor and
  // never an offset.
  async guardMeter(raw) {
    let result = stepMeter(this._meterState, raw.meter_power);

    if (result.held) {
      // Loud on purpose. Quietly rewriting someone's meter is worse than the
      // bug it works around.
      this.log(
        `CloudCharge reported ${result.held.raw} kWh against a known `
        + `${result.held.floor} kWh: keeping the higher figure`,
      );
    }

    // A plain 0 matters as much as a drop. A Homey that was set up after the
    // cloud lost the meter has no floor to fall from, so nothing would ever
    // look wrong and the history would never be consulted.
    if (result.held || result.reported === 0) {
      const raised = await this.recoverMeterFloor();

      if (raised) {
        await this.rememberMeterState(raised);
        result = stepMeter(raised, raw.meter_power);
      }
    }

    if (result.reported !== null) raw.meter_power = result.reported;

    await this.rememberMeterState(result.state);
  }

  // The charger's own meter survives in the session history, so a Homey that
  // has been showing 0 since before it was installed can still be put right.
  // Once per start: 421 sessions is not a request for a polling loop.
  async recoverMeterFloor() {
    if (this._meterFloorChecked) return null;
    this._meterFloorChecked = true;

    try {
      const transactions = await this.client().getTransactions();
      const raised = raiseFloor(this._meterState, transactions, this._connectorId);

      if (raised) {
        this.log(`The session history puts the meter at ${raised.floor} kWh — restoring it`);
      }

      return raised;
    } catch (error) {
      // Never fatal: whatever floor we already have still beats a 0.
      this.error('Could not read the session history', error.message);
      return null;
    }
  }

  async rememberMeterState(state) {
    const before = this._meterState && this._meterState.floor;
    this._meterState = state;

    if (before === state.floor) return;

    await this.setStoreValue('meterFloor', state).catch((error) => {
      this.error('Could not store the meter floor', error.message);
    });
  }

  async applyValues(values) {
    const previous = this._previous;

    // The first reading after startup is logged, so the state is visible
    // without guesswork. Later polls are silent.
    if (!previous) {
      this.log(
        `First reading: status=${values.defa_status}, `
        + `charging=${values.defa_charging_state}, ${values.measure_power} W, `
        + `session=${values.defa_session_energy} kWh, total=${values.meter_power} kWh`,
      );
    }

    // applied is what we remember as written. If a write fails, the old value
    // is copied back, so the diff retries on the next poll instead of treating
    // the value as delivered forever.
    const applied = { ...values };
    let changed = false;

    for (const [capability, value] of Object.entries(values)) {
      // null means "the charger said nothing about this". Nothing is written
      // then, but the previous value must be carried over in applied, otherwise
      // _previous forgets the state and the next real change looks like no
      // change. Concretely: an error code that dropped out of one response meant
      // that "the error is gone" never fired when the charger later reported
      // NoError.
      if (value === null) {
        applied[capability] = previous ? previous[capability] : null;
        continue;
      }

      if (!this.hasCapability(capability)) continue;
      if (previous && previous[capability] === value) continue;

      // Raw API strings should not show in the localised UI. Diffing and Flow
      // tokens still use the raw value, so the error code stays intact for
      // diagnostics.
      const shown = capability === 'defa_error_code' ? this.errorCodeText(value) : value;

      await this.setCapabilityValue(capability, shown)
        .then(() => { changed = true; })
        .catch((error) => {
          applied[capability] = previous ? previous[capability] : null;
          this.error(`Could not set ${capability}`, error);
        });
    }

    // The timestamp is only written when something actually changed, plus every
    // quarter hour as a sign of life. Writing it on every poll was the app's
    // largest source of needless storage activity on a Homey low on memory.
    if (changed || Date.now() - this._lastUpdateWrittenAt >= 15 * 60 * 1000) {
      await this.setCapabilityValue('defa_last_update', this.timestamp())
        .then(() => { this._lastUpdateWrittenAt = Date.now(); })
        .catch(() => {});
    }

    this._lastSessionEnergy = nextSessionEnergy(this._lastSessionEnergy, previous, values);

    // Must happen regardless of the transitions: if the app restarts in the
    // middle of a charging session, there is no transition to hang the live
    // consumption on.
    await this.ensureLiveConsumption(values);

    // The triggers fire on the actual readings; applied only controls what the
    // diff skips next time.
    await this.fireTriggers(previous, values);
    this._previous = applied;
  }

  async fireTriggers(previous, values) {
    for (const event of detectTransitions(previous, values)) {
      const tokens = event.id === 'defa_charging_stopped'
        ? { session_energy: this._lastSessionEnergy }
        : event.tokens;

      await this.homey.app.triggerDeviceFlow(event.id, this, tokens);
    }
  }

  // Without this, powerConsumption stays at 0 for the whole session.
  async ensureLiveConsumption(values) {
    if (!needsLiveConsumption(this._liveConsumptionStarted, values)) {
      this._liveConsumptionStarted = nextLiveConsumptionState(
        this._liveConsumptionStarted, values, false,
      );
      return;
    }

    let succeeded = false;
    try {
      await this.client().startLiveConsumption(this._connectorId);
      succeeded = true;
      this.log('Live consumption started');
    } catch (error) {
      // Not fatal: we try again on the next poll.
      this.error('Could not start live consumption', error.message);
    }

    this._liveConsumptionStarted = nextLiveConsumptionState(
      this._liveConsumptionStarted, values, succeeded,
    );
  }

  async handleError(error) {
    this._consecutiveFailures += 1;

    // A dead token does not fix itself, so there we do not wait for the error
    // to repeat.
    if (error.isAuthError) {
      await this.setUnavailable(this.homey.__('errors.session_expired')).catch(() => {});
      this.error('CloudCharge rejected the session, log in again in the app settings', error.message);
      return Math.max(this.idleInterval(), 300);
    }

    this.error(
      `Fetching from CloudCharge failed (${this._consecutiveFailures} in a row)`,
      error.message,
    );

    if (shouldMarkUnavailable(this._consecutiveFailures)) {
      await this.setUnavailable(this.homey.__('errors.unreachable')).catch(() => {});
    }

    return backoffSeconds(this.idleInterval(), this._consecutiveFailures);
  }

  // Sets an on/off capability and fires the matching trigger if the value
  // actually changed. Used for settings that can also be changed from the DEFA
  // app or the charger: the Homey Flow should fire then too, even though the
  // change did not come from here.
  async applyToggle(capability, triggerId, value) {
    if (value === null || value === undefined) return;
    if (!this.hasCapability(capability)) return;

    const before = this.getCapabilityValue(capability);
    if (before === value) return;

    await this.setCapabilityValue(capability, value)
      .catch((error) => this.error(`Could not set ${capability}`, error.message));

    // The first reading after startup is not a change the user made.
    if (before === null || before === undefined) return;

    await this.homey.app.triggerDeviceFlow(triggerId, this, { enabled: value });
  }

  // "NoError" is an API value, not something a user should read. Real error
  // codes, however, are shown as they are: they are what support needs.
  errorCodeText(code) {
    if (!code || code === 'NoError') return this.homey.__('status.no_error');
    return code;
  }

  // The answer to the Flow condition "the charger has an error".
  //
  // Must be read from the raw value, not from the capability: the capability
  // holds the translated text from errorCodeText(), so a comparison with
  // 'NoError' never matched. The condition therefore always answered TRUE, even
  // for a fault-free charger, and every Flow built on it was permanently wrong.
  hasActiveError() {
    const raw = this._previous && this._previous.defa_error_code;
    if (typeof raw === 'string') return raw !== '' && raw !== 'NoError';

    // Before the first reading there is no _previous. The displayed text is then
    // all we have, and it is compared with the translated "no error".
    const shown = this.getCapabilityValue('defa_error_code');
    if (typeof shown !== 'string' || shown === '') return false;
    return shown !== this.homey.__('status.no_error') && shown !== 'NoError';
  }

  timestamp() {
    try {
      // The formatters are cached: Intl.DateTimeFormat is one of the more
      // expensive allocations in Node, and this runs on every change. The
      // language follows Homey, not a hardcoded Norwegian locale.
      //
      // In Norwegian: "18. aug, 20:32". Date and time are formatted separately,
      // because Intl otherwise inserts its own separator and gives
      // "18. aug., 20:32" with a full stop and a comma right after each other.
      // The full stop in the Norwegian month abbreviation is removed, since the
      // comma takes that role here.
      if (!this._dateFormatter) {
        const language = this.homey.i18n.getLanguage();
        const locale = DATE_LOCALES[language] || language || 'en-GB';
        const timeZone = this.homey.clock.getTimezone();

        this._dateFormatter = new Intl.DateTimeFormat(locale, {
          timeZone,
          day: 'numeric',
          month: 'short',
        });
        this._timeFormatter = new Intl.DateTimeFormat(locale, {
          timeZone,
          hour: '2-digit',
          minute: '2-digit',
        });
      }

      const now = new Date();
      const date = this._dateFormatter.format(now).replace(/\.$/, '');

      return `${date}, ${this._timeFormatter.format(now)}`;
    } catch (error) {
      return new Date().toISOString();
    }
  }

  // --- Control ------------------------------------------------------------

  // 403 here does not mean the session is dead: start and status still work. It
  // means CloudCharge does not count the charging session as yours, which
  // happens when Plug & Charge let it start without authorisation.
  async sendChargingCommand(action) {
    if (!this._alias) throw new Error(this.homey.__('errors.missing_alias'));

    try {
      if (action === 'start') await this.client().startCharging(this._alias);
      else await this.client().stopCharging(this._alias);
    } catch (error) {
      this.error(`${action === 'start' ? 'Start' : 'Stop'} failed`, error.status || '', error.message);

      if (error.status === 403) {
        throw new Error(this.homey.__(action === 'start'
          ? 'errors.start_forbidden'
          : 'errors.stop_forbidden'));
      }
      throw error;
    }

    this.log(`${action === 'start' ? 'Start' : 'Stop'} sent`);
    this.schedulePoll(3);
  }

  startCharging() {
    return this.sendChargingCommand('start');
  }

  stopCharging() {
    return this.sendChargingCommand('stop');
  }

  async maybeRefreshEcoMode() {
    if (!this._ecoSupported) return;
    if (Date.now() - this._ecoRefreshedAt < ECO_REFRESH_INTERVAL_MS) return;

    // Time of the attempt, not of success. Otherwise a failing call is repeated
    // on every single poll, doubling the cloud traffic exactly when the API is
    // already struggling.
    this._ecoRefreshedAt = Date.now();
    const seqAtStart = this._ecoWriteSeq;

    try {
      const configuration = await this.client().getEcoModeConfiguration(this._connectorId);

      // If the user managed to write while this read was in flight, the response
      // is stale on arrival. Same guard as _cluWriteSeq.
      if (seqAtStart !== this._ecoWriteSeq) return;

      if (configuration && typeof configuration.active === 'boolean') {
        await this.applyToggle('defa_eco_mode', 'defa_eco_mode_changed', configuration.active);
      }
    } catch (error) {
      if (error.isUnsupported) {
        this._ecoSupported = false;
        await this.setStoreValue('ecoUnsupported', true).catch(() => {});
        this.log('The charger does not support eco mode, no longer asking');
        return;
      }
      this.error('Could not read eco mode', error.message);
    }
  }

  // Eco mode is set by sending the whole configuration back with the active flag
  // changed, so we read it fresh first.
  async setEcoMode(active) {
    const client = this.client();
    const current = await client.getEcoModeConfiguration(this._connectorId);

    // The same guard the CLU writes have: we send the whole configuration back,
    // so we must have read a complete configuration first. A 200 response with
    // an empty body gave {active:true} alone and deleted the schedules; a
    // response that was not JSON was spread into indexed character keys and sent
    // as the configuration. Refusing is always more correct than writing
    // something we did not read.
    //
    // active must be a boolean: it is the field we change, and if it is missing
    // we have not read an eco configuration, just an object. Same predicate
    // maybeRefreshEcoMode() uses to trust a reading.
    if (!isOperationalData(current) || typeof current.active !== 'boolean') {
      throw new Error(this.homey.__('errors.eco_read_failed'));
    }

    const configuration = { ...current, active: Boolean(active) };

    await client.setEcoModeConfiguration(this._connectorId, configuration);

    // After a write, a read that was already in flight must not be allowed to
    // set the value back and fire "eco mode changed" on an old response.
    this._ecoWriteSeq += 1;
    this._ecoRefreshedAt = Date.now();

    await this.setCapabilityValue('defa_eco_mode', Boolean(active)).catch(() => {});
    this.log(`Eco mode set to ${active ? 'on' : 'off'}`);
  }

  async overrideSchedule() {
    await this.client().overrideSchedule(this._connectorId);
    this.log('Smart charging overridden, charging now');
    this.schedulePoll(3);
  }

  async resetCharger(type = 'soft') {
    await this.client().reset(this._connectorId, type);
    this.log(`Restart sent (${type})`);
    this.schedulePoll(15);
  }

  // --- Local current control ----------------------------------------------
  //
  // CloudCharge answers CAPABILITY_NOT_FOUND on /maxcurrent for this charger,
  // but the charger's own configurator can set "Total charging current per
  // phase". It lives on the LAN and requires a PIN, so it is optional and off by
  // default.

  async syncLocalControl(settings = this.getSettings()) {
    const enabled = settings.clu_enabled === true;
    const host = String(settings.clu_host || '').trim();
    const pin = String(settings.clu_pin || '').trim();

    // Always logged. Without this, "off" and "the settings never arrived" are
    // impossible to tell apart in the log.
    this.log(
      `Local current control: ticked=${enabled}, address=${host || '<empty>'}, `
      + `PIN=${pin ? 'set' : '<empty>'}`,
    );

    if (!enabled || !host || !pin) {
      this._clu = null;

      // defa_charge_current is not included here: if the cloud can set the
      // charging current, the slider should stay even if local control is off.
      // syncCloudCurrent() decides its fate.
      for (const capability of CLU_ONLY_CAPABILITIES) {
        if (this.hasCapability(capability)) {
          await this.removeCapability(capability)
            .catch((error) => this.error(`Could not remove ${capability}`, error));
        }
      }

      // The listeners disappear with the capabilities. Without this the flag
      // stayed true, and if the user switched local control off and on again the
      // slider was there, but without a listener, so dragging it did nothing.
      this._cluListenerRegistered = false;

      if (enabled) this.log('Local current control is on, but the address or PIN is missing');

      // Without a CLU the cloud is the only possible source of charging current.
      this._cloudCurrentRefreshedAt = 0;
      await this.syncCloudCurrent();
      return;
    }

    // If the settings point to a different charger than last time, the
    // references must be learned again, otherwise the write guard blocks
    // everything (config_changed against the wrong installation), or Plug &
    // Charge hits the wrong charge point.
    const lastHost = this.getStoreValue('cluHost');
    if (lastHost && lastHost !== host) {
      this.log(`CLU address changed (${lastHost} → ${host}), resetting the installation reference`);
      await this.unsetStoreValue('cluBaseline').catch(() => {});
      await this.unsetStoreValue('cluConnectorMax').catch(() => {});
      await this.unsetStoreValue('cluAddress').catch(() => {});
    }
    await this.setStoreValue('cluHost', host).catch(() => {});

    this._clu = new CluClient({ host, pin, log: (...args) => this.log('[clu]', ...args) });

    for (const capability of CLU_CAPABILITIES) {
      if (!this.hasCapability(capability)) {
        this.log(`Adding capability ${capability}`);
        await this.addCapability(capability)
          .catch((error) => this.error(`Could not add ${capability}`, error.message));
      }
    }

    this.log(`Capabilities now: ${this.getCapabilities().join(', ')}`);

    // The listeners are registered only once, however many times the settings
    // are changed.
    if (!this._cluListenerRegistered) {
      const listeners = {
        defa_plug_and_charge: (v) => this.setPlugAndCharge(v),
        defa_charge_offline: (v) => this.setChargeOffline(v),
      };

      // registerCapabilityListener throws if the capability does not exist on
      // the device. Without this catch, one missing capability would stop the
      // rest of the setup with no trace in the log.
      for (const [capability, listener] of Object.entries(listeners)) {
        try {
          this.registerCapabilityListener(capability, listener);
        } catch (error) {
          this.error(`Could not register a listener for ${capability}`, error.message);
        }
      }

      this._cluListenerRegistered = true;
    }

    this.registerCurrentListener();
    this.log(`Local current control active against ${host}`);
    this._cluRefreshedAt = 0;
    await this.refreshLocalSettings(true);
  }

  // Which charge point in the CLU configuration is ours. With only one the
  // answer is obvious, and then the address is stored on the first reading.
  cluAddress() {
    const stored = this.getStoreValue('cluAddress');
    return stored === undefined ? null : stored;
  }

  async refreshLocalSettings(force = false) {
    if (!this._clu || !this.hasCapability('defa_charge_current')) return;
    if (!force && Date.now() - this._cluRefreshedAt < CLU_REFRESH_INTERVAL_MS) return;

    // Time of the attempt, not of success: a dead CLU should cost one timeout
    // per quarter hour, not a 15-second stall on every poll.
    this._cluRefreshedAt = Date.now();

    // If a write completes while this read is in flight, our data is stale on
    // arrival, so it is discarded instead of overwriting the fresh value the
    // user just set.
    const seqAtStart = this._cluWriteSeq;

    try {
      const config = await this._clu.getConfig();
      if (seqAtStart !== this._cluWriteSeq) return;

      // The slider must not offer more than the installation can take. The
      // limits are kept, so a Flow card sending too high a value can say exactly
      // what this installation allows.
      // The original value of the connector field is the ceiling we never go
      // above. It may have been set by the installer based on the cable cross
      // section, so it is stored the first time we see a complete configuration
      // and used as the reference afterwards, otherwise an earlier 6 A write
      // would be read as the new ceiling and the user could never get back up.
      if (this.getStoreValue('cluConnectorMax') === undefined
        || this.getStoreValue('cluConnectorMax') === null) {
        const observert = connectorMaxFromConfig(config);
        if (observert !== null) {
          await this.setStoreValue('cluConnectorMax', observert).catch(() => {});
          this.log(`Stored connector ceiling: ${observert} A`);
        }
      }

      const limits = resolveCurrentLimits(config, this.getStoreValue('cluConnectorMax'));
      this._cluLimits = limits;
      await this.setCapabilityOptions('defa_charge_current', { min: limits.min, max: limits.max })
        .catch(() => {});

      // The reference the write guard compares against, set the first time we
      // read a complete configuration.
      if (!this.getStoreValue('cluBaseline') && config && config.distNetType) {
        await this.setStoreValue('cluBaseline', {
          distNetType: config.distNetType,
          chargePointType: config.chargePointType,
          homeFuseSize: config.homeFuseSize,
          connector1Phase: config.connector1Phase,
        }).catch(() => {});
        this.log('Stored the installation reference for the write guard');
      }

      if (this.cluAddress() === null
        && Array.isArray(config.connectors) && config.connectors.length === 1) {
        await this.setStoreValue('cluAddress', config.connectors[0].address).catch(() => {});
      }

      // Checked again here: between the read above and the writes below there
      // are several awaits, and a write that completed in the meantime would
      // otherwise be overwritten by the values we read before it.
      if (seqAtStart !== this._cluWriteSeq) return;

      const amps = currentFromConfig(config);
      const plugAndCharge = plugAndChargeFromConfig(config, this.cluAddress());
      const offline = chargeOfflineFromConfig(config);

      // Logged only when something is actually different, not 96 times a day.
      const snapshot = `current=${amps} A, Plug & Charge=${plugAndCharge}, `
        + `offline=${offline}, address=${this.cluAddress()}`;
      if (snapshot !== this._cluSnapshot) {
        this.log(`Read from the charger: ${snapshot}`);
        this._cluSnapshot = snapshot;
      }

      // Written only on change; errors are logged, otherwise "the capability is
      // missing" and "the value is null" are impossible to tell apart.
      if (amps !== null && this.getCapabilityValue('defa_charge_current') !== amps) {
        await this.setCapabilityValue('defa_charge_current', amps)
          .catch((error) => this.error('Could not set defa_charge_current', error.message));
      }

      await this.applyToggle('defa_plug_and_charge', 'defa_plug_and_charge_changed', plugAndCharge);
      await this.applyToggle('defa_charge_offline', 'defa_charge_offline_changed', offline);
    } catch (error) {
      this.error('Could not read settings from the charger', error.message);
    }
  }

  // --- Charging current through the cloud ---------------------------------
  //
  // Some chargers can set the charging current via CloudCharge. Then the user
  // needs neither an IP address nor a PIN, and the slider works right after
  // pairing. The owner's own charger answers CAPABILITY_NOT_FOUND, and falls
  // back to the CLU.

  async syncCloudCurrent() {
    // The CLU owns the charging current when it is set up: it is more direct,
    // and the user has configured it explicitly.
    if (this._clu) return;

    if (!this._cloudCurrentSupported) {
      this._cloudCurrent = null;
      if (this.hasCapability('defa_charge_current')) {
        await this.removeCapability('defa_charge_current')
          .catch((error) => this.error('Could not remove defa_charge_current', error.message));
      }
      return;
    }

    if (Date.now() - this._cloudCurrentRefreshedAt < CLU_REFRESH_INTERVAL_MS) return;

    // Time of the attempt, not of success: same reason as eco and CLU.
    this._cloudCurrentRefreshedAt = Date.now();

    let limits;
    try {
      limits = currentAlternatives(
        await this.client().getMaxCurrentAlternatives(this._connectorId),
      );
    } catch (error) {
      if (error.isUnsupported) {
        this._cloudCurrentSupported = false;
        this._cloudCurrent = null;
        await this.setStoreValue('cloudCurrentUnsupported', true).catch(() => {});
        this.log('The charger cannot set the charging current through the cloud, using local control if it is set up');
        await this.syncCloudCurrent();
        return;
      }
      this.error('Could not read the charging current alternatives', error.message);
      return;
    }

    if (!limits) {
      this.error('The charging current alternatives came back empty, skipping');
      return;
    }

    this._cloudCurrent = limits;

    if (!this.hasCapability('defa_charge_current')) {
      this.log('Adding defa_charge_current (controlled through the cloud)');
      await this.addCapability('defa_charge_current')
        .catch((error) => this.error('Could not add defa_charge_current', error.message));
    }

    await this.setCapabilityOptions('defa_charge_current', { min: limits.min, max: limits.max })
      .catch(() => {});
    this.registerCurrentListener();

    // The current value is on the charge point, not in /operationaldata.
    const chargePointId = this.getStoreValue('chargePointId');
    if (!chargePointId) return;

    try {
      const amps = currentFromChargePoint(
        await this.client().getChargePoint(chargePointId), this._connectorId,
      );

      if (amps !== null && this.getCapabilityValue('defa_charge_current') !== amps) {
        await this.setCapabilityValue('defa_charge_current', amps)
          .catch((error) => this.error('Could not set defa_charge_current', error.message));
      }
    } catch (error) {
      this.error('Could not read the current charging current from the charge point', error.message);
    }
  }

  // The listener is registered once, whichever source owns the value.
  registerCurrentListener() {
    if (this._currentListenerRegistered) return;
    try {
      this.registerCapabilityListener('defa_charge_current', (value) => this.setChargeCurrent(value));
      this._currentListenerRegistered = true;
    } catch (error) {
      this.error('Could not register a listener for defa_charge_current', error.message);
    }
  }

  async setChargeCurrentCloud(amps) {
    const limits = this._cloudCurrent;
    const requested = Math.round(Number(amps));

    if (!Number.isFinite(requested)) {
      throw new Error(this.homey.__('errors.current_not_integer'));
    }

    if (limits && (requested < limits.min || requested > limits.max)) {
      throw new Error(this.homey.__('errors.current_out_of_range', {
        min: limits.min, max: limits.max,
      }));
    }

    await this.client().setMaxCurrent(this._connectorId, requested);
    await this.setCapabilityValue('defa_charge_current', requested).catch(() => {});
    this.log(`Charging current set to ${requested} A through the cloud`);

    return { changed: true, amps: requested };
  }

  writeOptions() {
    return {
      expected: this.getStoreValue('cluBaseline') || null,
      ceiling: this.getStoreValue('cluConnectorMax'),
    };
  }

  // The errors from lib/ are language-neutral codes with details; here they get a
  // localised text the user understands. The original error is logged unchanged,
  // so support still sees the actual cause.
  localizeCluError(error, context) {
    const code = error && error.code;
    this.error(`Local control failed (${context})`, code || '', error && error.message);

    const keys = {
      out_of_range: 'errors.current_out_of_range',
      not_integer: 'errors.current_not_integer',
      incomplete_config: 'errors.clu_incomplete_config',
      config_changed: 'errors.clu_config_changed',
      ambiguous_connector: 'errors.clu_ambiguous_connector',
      connector_not_found: 'errors.clu_ambiguous_connector',
      bad_pin: 'errors.clu_bad_pin',
      no_cookie: 'errors.clu_bad_pin',
      not_a_clu: 'errors.clu_not_a_charger',
      no_host: 'errors.clu_unreachable',
      invalid_json: 'errors.clu_unreachable',
      unreachable: 'errors.clu_unreachable',
      write_uncertain: 'errors.clu_write_uncertain',
      no_pin: 'errors.clu_bad_pin',
      // Not clu_unreachable: an HTTP error means we DID reach the charger and it
      // answered. Asking the user to check the IP address would be plain wrong.
      http_error: 'errors.clu_refused',
    };

    const key = keys[code];
    if (!key) return error;

    if (code === 'out_of_range') {
      const limits = this._cluLimits || {};
      return new Error(this.homey.__(key, {
        min: limits.min === undefined ? 7 : limits.min,
        max: limits.max === undefined ? 32 : limits.max,
      }));
    }

    return new Error(this.homey.__(key));
  }

  // One entry point for both the capability and the Flow card. Which way it goes
  // depends on what this charger actually supports.
  async setChargeCurrent(amps) {
    if (this._clu) return this.setChargeCurrentLocal(amps);
    if (this._cloudCurrent) return this.setChargeCurrentCloud(amps);
    throw new Error(this.homey.__('errors.local_disabled'));
  }

  async setChargeCurrentLocal(amps) {
    if (!this._clu) throw new Error(this.homey.__('errors.local_disabled'));

    let result;
    try {
      result = await this._clu.setChargeCurrent(Math.round(Number(amps)), this.writeOptions());
    } catch (error) {
      throw this.localizeCluError(error, 'charging current');
    }

    this._cluWriteSeq += 1;
    this._cluRefreshedAt = Date.now();
    await this.setCapabilityValue('defa_charge_current', result.amps).catch(() => {});

    if (result.changed) this.log(`Charging current set to ${result.amps} A`);
    return result;
  }

  // Free charging without authorisation. Logged clearly: this is not a setting
  // you want to discover has been left on.
  async setPlugAndCharge(enabled) {
    if (!this._clu) throw new Error(this.homey.__('errors.local_disabled'));

    let result;
    try {
      result = await this._clu.setPlugAndCharge(
        this.cluAddress(), Boolean(enabled), this.writeOptions(),
      );
    } catch (error) {
      throw this.localizeCluError(error, 'Plug & Charge');
    }

    this._cluWriteSeq += 1;
    this._cluRefreshedAt = Date.now();
    await this.setCapabilityValue('defa_plug_and_charge', result.enabled).catch(() => {});

    if (result.changed) {
      this.log(`Plug & Charge set to ${result.enabled ? 'ON: charging is now free and without authorisation' : 'off'}`);
    }
    return result;
  }

  async setChargeOffline(enabled) {
    if (!this._clu) throw new Error(this.homey.__('errors.local_disabled'));

    let result;
    try {
      result = await this._clu.setChargeOffline(Boolean(enabled), this.writeOptions());
    } catch (error) {
      throw this.localizeCluError(error, 'offline charging');
    }

    this._cluWriteSeq += 1;
    this._cluRefreshedAt = Date.now();
    await this.setCapabilityValue('defa_charge_offline', result.enabled).catch(() => {});

    if (result.changed) this.log(`Offline charging set to ${result.enabled ? 'on' : 'off'}`);
    return result;
  }
}

module.exports = DefaChargerDevice;
