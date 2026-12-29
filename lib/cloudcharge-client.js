'use strict';

const https = require('node:https');
const { URL } = require('node:url');

const {
  API_BASE_URL,
  MIN_REQUEST_INTERVAL_MS,
  REQUEST_TIMEOUT_MS,
  DEFAULT_DEV_TOKEN,
  normalizePhoneNumber,
  normalizeSmsCode,
} = require('./cloudcharge-config');

// CloudCharge answers with plain text on authentication errors and JSON
// otherwise. We translate the known strings to stable codes, so the pairing
// dialog can say something sensible without matching on English text.
const ERROR_CODES = {
  'Invalid phone number': 'invalid_phone_number',
  'Invalid login credentials.': 'invalid_code',
  'No loginAttempts found': 'no_login_attempt',
  'field "devToken" in request body did not match any existing developer key': 'invalid_dev_token',
};

class CloudChargeError extends Error {
  constructor(message, { status = 0, body = '', code = 'unknown' } = {}) {
    super(message);
    this.name = 'CloudChargeError';
    this.status = status;
    this.body = body;
    this.code = code;
  }

  // 401/403 means the token is dead. not_logged_in means there never was one:
  // both should show as "log in again", not "cannot reach the service".
  get isAuthError() {
    return this.status === 401 || this.status === 403 || this.code === 'not_logged_in';
  }

  // The charger does not support the function at all, not an error we should
  // retry. DEFA Power homeCLU answers like this on /maxcurrent.
  get isUnsupported() {
    return this.code === 'capability_not_supported';
  }
}

function classifyError(status, body) {
  const text = String(body || '').trim();
  if (ERROR_CODES[text]) return ERROR_CODES[text];

  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && parsed.error === 'CAPABILITY_NOT_FOUND') return 'capability_not_supported';
    } catch (error) {
      // Falls through to the generic codes below.
    }
  }

  if (status === 401 || status === 403) return 'unauthorized';
  if (status === 404) return 'not_found';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'server_error';
  return 'unknown';
}

function httpsRequest({ url, method, headers, body, timeout, agent }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (error) => { if (!settled) { settled = true; reject(error); } };
    const done = (value) => { if (!settled) { settled = true; resolve(value); } };

    const target = new URL(url);
    const request = https.request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || 443,
      path: `${target.pathname}${target.search}`,
      method,
      headers,
      agent,
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => done({
        status: response.statusCode,
        headers: response.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
      // If the connection drops in the middle of the response, the error arrives
      // on the response stream, not on the request. Without listeners here it is
      // an uncaughtException that takes down the whole app.
      response.on('error', fail);
      response.on('aborted', () => fail(new Error('The connection was broken in the middle of the response')));
    });

    // setTimeout is an inactivity limit on the socket: as long as the other end
    // sends one byte now and then, it never expires. _polling in device.js then
    // stayed true forever, and the charger stopped updating until the app was
    // restarted. Hence an absolute deadline as well.
    const deadline = setTimeout(() => {
      request.destroy(new Error(`Timeout against CloudCharge after ${timeout} ms`));
    }, timeout);
    if (typeof deadline.unref === 'function') deadline.unref();

    request.setTimeout(timeout, () => {
      request.destroy(new Error(`Timeout against CloudCharge after ${timeout} ms`));
    });
    request.on('error', fail);
    request.on('close', () => clearTimeout(deadline));
    if (body) request.write(body);
    request.end();
  });
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class CloudChargeClient {
  constructor({
    baseUrl = API_BASE_URL,
    minRequestInterval = MIN_REQUEST_INTERVAL_MS,
    timeout = REQUEST_TIMEOUT_MS,
    devToken = DEFAULT_DEV_TOKEN,
    agent,
    request = httpsRequest,
    sleep = defaultSleep,
    now = () => Date.now(),
    log = () => {},
  } = {}) {
    this._baseUrl = baseUrl.replace(/\/+$/, '');
    this._minRequestInterval = minRequestInterval;
    this._timeout = timeout;
    this._devToken = devToken;
    this._request = request;
    this._sleep = sleep;
    this._now = now;
    this._log = log;

    this._userId = null;
    this._token = null;

    // CloudCharge runs on several servers behind a load balancer, and an
    // INGRESSCOOKIE decides which one you hit. The loginAttempt that /prelogin
    // creates only exists on the server that handled it: if /login hits another
    // server, it answers "No loginAttempts found". So the cookies are kept and
    // the connection reused, so the whole login stays on the same server. Found
    // upstream in ha-defa-power v0.5.4.
    this._cookies = new Map();
    this._agent = agent === undefined
      ? new https.Agent({ keepAlive: true, maxSockets: 1 })
      : agent;

    // Serialises only the *start* of each call, not the whole response.
    // -Infinity means the very first call need not wait out the interval.
    this._queue = Promise.resolve();
    this._lastRequestAt = Number.NEGATIVE_INFINITY;
  }

  setSession({ userId, token }) {
    this._userId = userId || null;
    this._token = token || null;
  }

  clearSession() {
    this._userId = null;
    this._token = null;
  }

  hasSession() {
    return Boolean(this._userId && this._token);
  }

  getSession() {
    return { userId: this._userId, token: this._token };
  }

  setDevToken(devToken) {
    if (devToken) this._devToken = devToken;
  }

  // CloudCharge rate limits per token, so we keep a minimum interval between
  // calls however many devices or flows ask at the same time.
  _throttle() {
    const run = this._queue.then(async () => {
      const wait = this._minRequestInterval - (this._now() - this._lastRequestAt);
      if (wait > 0) await this._sleep(wait);
      this._lastRequestAt = this._now();
    });
    this._queue = run.catch(() => {});
    return run;
  }

  // Only name=value is kept; Path/HttpOnly/Expires are irrelevant to us, and we
  // only talk to one host name anyway.
  _storeCookies(headers) {
    const setCookie = headers && headers['set-cookie'];
    if (!setCookie) return;

    for (const raw of Array.isArray(setCookie) ? setCookie : [setCookie]) {
      const pair = String(raw).split(';')[0];
      const index = pair.indexOf('=');
      if (index <= 0) continue;
      this._cookies.set(pair.slice(0, index).trim(), pair.slice(index + 1).trim());
    }
  }

  _cookieHeader() {
    if (this._cookies.size === 0) return '';
    return [...this._cookies].map(([name, value]) => `${name}=${value}`).join('; ');
  }

  async _call(method, path, { body, auth = true } = {}) {
    if (auth && !this.hasSession()) {
      throw new CloudChargeError('Not logged in to CloudCharge', { code: 'not_logged_in' });
    }

    const headers = { Accept: 'application/json' };
    let payload;

    if (body !== undefined) {
      payload = JSON.stringify(body);
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }

    if (auth) {
      headers['x-authorization'] = this._token;
      headers['x-user'] = this._userId;
    }

    const cookie = this._cookieHeader();
    if (cookie) headers.Cookie = cookie;

    await this._throttle();

    const response = await this._request({
      url: `${this._baseUrl}${path}`,
      method,
      headers,
      body: payload,
      timeout: this._timeout,
      agent: this._agent,
    });

    this._storeCookies(response.headers);

    if (response.status < 200 || response.status >= 300) {
      const code = classifyError(response.status, response.body);
      // The body is truncated in the message: a 502 from a load balancer can be
      // 20 KB of HTML, and that should not go into every log line.
      const excerpt = String(response.body || '').trim().slice(0, 200) || '<empty>';
      throw new CloudChargeError(
        `${method} ${path} answered ${response.status}: ${excerpt}`,
        { status: response.status, body: response.body, code },
      );
    }

    const text = String(response.body || '').trim();
    if (!text) return null;

    try {
      return JSON.parse(text);
    } catch (error) {
      return text;
    }
  }

  // --- Login --------------------------------------------------------------

  async sendSmsCode(phoneNumber, devToken = this._devToken) {
    const phoneNr = normalizePhoneNumber(phoneNumber);
    await this._call('POST', '/prelogin', {
      body: { phoneNr, devToken },
      auth: false,
    });
    return { phoneNr };
  }

  async loginWithCode(phoneNumber, code, devToken = this._devToken) {
    const phoneNr = normalizePhoneNumber(phoneNumber);
    const data = await this._call('POST', '/login', {
      body: { phoneNr, password: normalizeSmsCode(code), devToken },
      auth: false,
    });

    if (!data || !data.token || !data.id) {
      throw new CloudChargeError('CloudCharge answered without a token', { code: 'no_token' });
    }

    this.setSession({ userId: data.id, token: data.token });
    return { userId: data.id, token: data.token };
  }

  async logout() {
    try {
      await this._call('POST', '/logout');
    } finally {
      this.clearSession();
    }
  }

  // --- Reading ------------------------------------------------------------

  // The two charger lists. A charge point can be in one without being in the
  // other, so pairing always asks both, see pickConnectorsFrom().
  //
  // /mychargers lists access grants: the charge point is under
  // receivingAccess[].chargePoint or givingAccess[].chargePoint.
  getMyChargers() {
    return this._call('GET', '/mychargers');
  }

  // /chargers/private lists charge points you own yourself, and wraps them in
  // `data` instead of `chargePoint`. For an owner, /mychargers can be
  // completely empty while the charger is here: confirmed with one user and
  // against the models in ha-defa-power, which originally used only this
  // endpoint.
  getPrivateChargers() {
    return this._call('GET', '/chargers/private');
  }

  // The details of one charge point, including maxProfileCurrent: the current
  // charging current. It is not in /operationaldata, so it has to be fetched
  // here. `token` is the chargePointId, not a security token.
  getChargePoint(chargePointId) {
    return this._call('POST', '/chargepoints/get', { body: { token: chargePointId } });
  }

  // Allowed charging currents for this charge point: { "16": 11.0, "20": 13.8, … }
  // where the key is amperes and the value is power in kW. Answers
  // CAPABILITY_NOT_FOUND on chargers that do not support it, and then the local
  // CLU is the only way.
  getMaxCurrentAlternatives(connectorId) {
    return this._call('GET', `/connector/${encodeURIComponent(connectorId)}/maxcurrent/alternatives`);
  }

  setMaxCurrent(connectorId, current) {
    const amps = Math.round(Number(current));
    return this._call('POST', `/connector/${encodeURIComponent(connectorId)}/maxcurrent?current=${amps}`);
  }

  // Every charging session ever recorded for the account, each one carrying the
  // meter reading at its end. Undocumented, and a POST that only reads: GET
  // answers 405. It is the only place the lifetime meter survives when
  // /operationaldata has forgotten it, so it is fetched rarely and never in the
  // polling loop. Sessions started by the charger through Plug & Charge are not
  // in the list, which is why only meterEnd is trustworthy here, not the sum.
  getTransactions() {
    return this._call('POST', '/transactions', { body: {} });
  }

  getOperationalData(connectorId) {
    return this._call('GET', `/connector/${encodeURIComponent(connectorId)}/operationaldata`);
  }

  getEcoModeConfiguration(connectorId) {
    return this._call('GET', `/connector/${encodeURIComponent(connectorId)}/ecomode/configuration`);
  }

  getActiveScheduleSettings(connectorId) {
    return this._call('GET', `/connector/${encodeURIComponent(connectorId)}/schedule/active-settings`);
  }

  // --- Control ------------------------------------------------------------

  // Wakes the meter reading so powerConsumption becomes something other than 0.
  startLiveConsumption(connectorId) {
    return this._call('POST', `/connector/${encodeURIComponent(connectorId)}/startliveconsumption`);
  }

  // Start and stop use the alias (the key in aliasMap), not the connector id.
  startCharging(alias) {
    return this._call('POST', '/charging/start', { body: { alias } });
  }

  stopCharging(alias) {
    return this._call('POST', '/charging/stop', { body: { alias } });
  }

  setEcoModeConfiguration(connectorId, configuration) {
    return this._call('PUT', `/connector/${encodeURIComponent(connectorId)}/ecomode/configuration`, {
      body: configuration,
    });
  }

  overrideSchedule(connectorId) {
    return this._call('PUT', `/connector/${encodeURIComponent(connectorId)}/schedule/override`);
  }

  reset(connectorId, type = 'soft') {
    const resetType = type === 'hard' ? 'hard' : 'soft';
    return this._call('POST', `/connector/${encodeURIComponent(connectorId)}/reset?type=${resetType}`);
  }
}

module.exports = {
  CloudChargeClient,
  CloudChargeError,
  classifyError,
  httpsRequest,
};
