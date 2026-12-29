'use strict';

const http = require('node:http');

const {
  applyCurrent,
  applyPlugAndCharge,
  applyChargeOffline,
  plugAndChargeFromConfig,
  currentFromConfig,
  assertUsable,
  assertMatchesExpected,
} = require('./clu-current');

const DEFAULT_PORT = 80;
const DEFAULT_TIMEOUT_MS = 15000;

class CluError extends Error {
  constructor(message, { status = 0, body = '', code = 'unknown' } = {}) {
    super(message);
    this.name = 'CluError';
    this.status = status;
    this.body = body;
    this.code = code;
  }

  get isAuthError() {
    return this.code === 'bad_pin' || this.status === 401 || this.status === 403;
  }
}

function httpRequest({ host, port, path, method, headers, body, timeout }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (error) => { if (!settled) { settled = true; reject(error); } };
    const done = (value) => { if (!settled) { settled = true; resolve(value); } };

    const request = http.request({ host, port, path, method, headers }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => done({
        status: response.statusCode,
        headers: response.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
      // Errors in the middle of the response arrive on the response stream, not
      // on the request: without listeners, a Wi-Fi blip against the charger
      // crashes the whole app.
      response.on('error', fail);
      response.on('aborted', () => fail(new Error('The connection was broken in the middle of the response')));
    });

    // An absolute deadline in addition to the inactivity limit, see the same
    // place in cloudcharge-client.js. A CLU that trickles out a response must
    // not be able to hold a write open forever.
    const deadline = setTimeout(() => {
      request.destroy(new Error(`Timeout against CLU after ${timeout} ms`));
    }, timeout);
    if (typeof deadline.unref === 'function') deadline.unref();

    request.setTimeout(timeout, () => {
      request.destroy(new Error(`Timeout against CLU after ${timeout} ms`));
    });
    request.on('error', fail);
    request.on('close', () => clearTimeout(deadline));
    if (body) request.write(body);
    request.end();
  });
}

// Talks to the commissioning tool on the charger itself. It is not a runtime
// API (it is where the installer sets up the installation), so writes are kept
// deliberately rare and always read-modify-write.
class CluClient {
  constructor({
    host,
    port = DEFAULT_PORT,
    pin = '',
    timeout = DEFAULT_TIMEOUT_MS,
    request = httpRequest,
    log = () => {},
  } = {}) {
    this._host = host;
    this._port = port;
    this._pin = pin;
    this._timeout = timeout;
    this._request = request;
    this._log = log;
    this._cookie = null;

    // Set once the address has answered as a CLU, so the identity is checked
    // once per client and not before every login.
    this._identityConfirmed = false;

    // The installer identity (name/company) does not change between writes:
    // cached after the first lookup, saving one HTTP call per write.
    this._identity = null;

    // Writes are serialised: two simultaneous read-modify-writes would read the
    // same base configuration, and the last would silently revert the first.
    this._writeQueue = Promise.resolve();
  }

  setPin(pin) {
    if (pin !== this._pin) this._cookie = null;
    this._pin = pin;
  }

  setHost(host, port = DEFAULT_PORT) {
    if (host !== this._host || port !== this._port) {
      this._cookie = null;
      this._identity = null; // another charger, another installer
    }
    this._host = host;
    this._port = port;
  }

  async _call(method, path, { body, auth = false, retried = false } = {}) {
    if (!this._host) throw new CluError('No address set for the CLU', { code: 'no_host' });

    const headers = { Accept: 'application/json' };
    let payload;

    if (body !== undefined) {
      payload = JSON.stringify(body);
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }

    if (auth) {
      if (!this._cookie) await this.authenticate();
      headers.Cookie = this._cookie;
    }

    // Timeouts, ECONNRESET, DNS errors and drops in the middle of the response
    // come out as bare Error objects without a code. Without this wrapper,
    // localizeCluError() found no code to look up, and the user got the raw,
    // untranslated message straight in the UI, even with Homey in English. It
    // is also why errors.clu_unreachable was never used.
    let response;
    try {
      response = await this._request({
        host: this._host,
        port: this._port,
        path,
        method,
        headers,
        body: payload,
        timeout: this._timeout,
      });
    } catch (error) {
      if (error instanceof CluError) throw error;
      throw new CluError(`${method} ${path} did not get through: ${error && error.message}`, {
        code: 'unreachable',
      });
    }

    if (response.status < 200 || response.status >= 300) {
      // Expired session cookie, e.g. after the charger has rebooted. Log in
      // again and try once more; a wrong PIN still throws bad_pin from
      // authenticate() on the next attempt.
      if (auth && !retried && (response.status === 401 || response.status === 403)) {
        this._log('CLU: the session expired, logging in again');
        this._cookie = null;
        return this._call(method, path, { body, auth, retried: true });
      }

      throw new CluError(
        `${method} ${path} answered ${response.status}: ${String(response.body || '').trim().slice(0, 200) || '<empty>'}`,
        { status: response.status, body: response.body, code: 'http_error' },
      );
    }

    // /get-status answers with an array, the rest with objects: both must be
    // parsed. A truncated response (Wi-Fi blip, CLU reset in the middle of
    // sending) should become a classified error, not a bare SyntaxError.
    const text = String(response.body || '').trim();
    let data = text || null;

    if (text.startsWith('{') || text.startsWith('[')) {
      try {
        data = JSON.parse(text);
      } catch (error) {
        throw new CluError(
          `${method} ${path} answered with invalid JSON: ${text.slice(0, 200)}`,
          { status: response.status, body: text.slice(0, 200), code: 'invalid_json' },
        );
      }
    }

    return { data, headers: response.headers };
  }

  // The PIN travels in cleartext over HTTP, so the address has to prove it is a
  // charger before it gets to see it. Only a clear answer that proves otherwise
  // blocks: /get-status is unauthenticated on the CLU and identifies itself with
  // CLUType. Anything ambiguous, a timeout, a refused connection, a truncated
  // response, must behave exactly as it did before this check existed, or a slow
  // charger would lose local control it has today.
  async assertIsCharger() {
    if (this._identityConfirmed) return;

    let status;

    try {
      status = await this.getStatus();
    } catch (error) {
      const code = error && error.code;
      const status401or403 = error && (error.status === 401 || error.status === 403);

      // Something is guarding this address, so something is there to guard. On
      // every other failure we learned nothing, and learning nothing must never
      // be the reason we refuse.
      if (code === 'http_error' && status401or403) this._identityConfirmed = true;
      return;
    }

    // getStatus() turns anything that is not an array into {}, so an HTML page
    // or a stray JSON object lands here too. We got a 2xx and it did not look
    // like a charger: that is proof, not uncertainty.
    if (status && Object.prototype.hasOwnProperty.call(status, 'CLUType')) {
      this._identityConfirmed = true;

      // The same response already carries the installer name and company, which
      // a write would otherwise fetch with a second /get-status. Keeping it here
      // makes the probe free: one call becomes one call, not two.
      if (!this._identity) {
        this._identity = { name: status.name || '', company: status.company || '' };
      }

      return;
    }

    throw new CluError('The address did not answer as a DEFA charger', { code: 'not_a_clu' });
  }

  async authenticate() {
    if (!this._pin) throw new CluError('No PIN set for the CLU', { code: 'no_pin' });

    await this.assertIsCharger();

    const { data, headers } = await this._call('POST', '/auth-user', {
      body: { password: String(this._pin) },
    });

    if (!data || data.success !== true) {
      throw new CluError('The CLU rejected the PIN code', { code: 'bad_pin' });
    }

    const setCookie = headers['set-cookie'];
    if (setCookie && setCookie.length) {
      // We only need name=value, not the Path/HttpOnly attributes.
      this._cookie = setCookie.map((value) => String(value).split(';')[0]).join('; ');
    }

    // Without a cookie the next authed call would send "Cookie: null" and fail
    // cryptically, so say it outright instead.
    if (!this._cookie) {
      throw new CluError('The CLU accepted the PIN but gave no session cookie', { code: 'no_cookie' });
    }

    if (data.user) {
      this._identity = {
        name: data.user.name || '',
        company: data.user.company || '',
      };
    }

    this._log('CLU: logged in');
    return data.user || null;
  }

  async getStatus() {
    const { data } = await this._call('GET', '/get-status');
    if (!Array.isArray(data)) return {};

    return data.reduce((status, item) => {
      if (item && item.id) status[item.id] = item.value;
      return status;
    }, {});
  }

  async getConfig() {
    const { data } = await this._call('GET', '/get-homeCLU');
    return data;
  }

  async getVersion() {
    const { data } = await this._call('GET', '/get-version');
    return data && data.version ? String(data.version).trim() : null;
  }

  // Shared read-modify-write for all settings. The caller changes only its own
  // field; everything else is sent back exactly as it was read. The write is
  // aborted if the installation parameters are not as expected, and skipped if
  // nothing actually changes.
  //
  // Writes are queued: the whole read-modify-write cycle must finish before the
  // next one may read, otherwise the second silently reverts what the first
  // changed.
  _writeConfig(options) {
    const run = this._writeQueue.then(() => this._writeConfigNow(options));
    this._writeQueue = run.catch(() => {});
    return run;
  }

  async _writeConfigNow({ mutate, isUnchanged, label, expected = null, user = null }) {
    // Up front, not just before the login: there is no reason to run a whole
    // read-modify-write cycle against an address that is not a charger. It also
    // fills _identity from the probe's own /get-status, so the identity lookup
    // further down does not become a second call.
    await this.assertIsCharger();

    const config = await this.getConfig();

    // Usability is checked before the comparison with the reference. If the
    // response was empty or incomplete, assertMatchesExpected read from a null
    // config and threw a bare TypeError instead of the localised "incomplete
    // configuration" error the user should see.
    assertUsable(config);
    assertMatchesExpected(config, expected);

    const next = mutate(config);

    if (isUnchanged(config, next)) {
      this._log(`CLU: ${label} is already set, not writing`);
      return { changed: false, config: next };
    }

    const identity = user || this._identity || await this.getStatus().then((status) => ({
      name: status.name || '',
      company: status.company || '',
    }));
    this._identity = identity;

    // The write is not repeated on timeout. If the request got through and the
    // response was lost, the charger may have carried out the change, and then
    // a new write is worse than none. The user must be told that the outcome is
    // unknown, not "cannot reach the charger", which would be plain wrong.
    try {
      await this._call('POST', '/set-homeCLU', {
        auth: true,
        body: {
          settings: next,
          user: {
            name: identity.name || '',
            company: identity.company || '',
            password: String(this._pin),
            rePassword: String(this._pin),
          },
        },
      });
    } catch (error) {
      if (error instanceof CluError && error.code === 'unreachable') {
        throw new CluError(`${label}: no response, the outcome is unknown`, {
          code: 'write_uncertain',
        });
      }
      throw error;
    }

    this._log(`CLU: ${label} written`);
    return { changed: true, config: next };
  }

  // `ceiling` is the original value of the connector field, which we never go
  // above. The comparison must be on the EFFECTIVE current: below 7 A the
  // connector field changes while the total field stands still, and a comparison
  // on the total field alone would report "already set" and skip the write.
  async setChargeCurrent(amps, options = {}) {
    const { ceiling, ...rest } = options;

    const result = await this._writeConfig({
      ...rest,
      mutate: (config) => applyCurrent(config, amps, ceiling),
      isUnchanged: (before, after) => currentFromConfig(before) === currentFromConfig(after),
      label: `charging current ${amps} A`,
    });

    return { changed: result.changed, amps: currentFromConfig(result.config) };
  }

  // Free charging without authorisation, per charge point.
  async setPlugAndCharge(address, enabled, options = {}) {
    const result = await this._writeConfig({
      ...options,
      mutate: (config) => applyPlugAndCharge(config, address, enabled),
      isUnchanged: (before, after) =>
        plugAndChargeFromConfig(before, address) === plugAndChargeFromConfig(after, address),
      label: `Plug & Charge ${enabled ? 'on' : 'off'}`,
    });

    return { changed: result.changed, enabled: plugAndChargeFromConfig(result.config, address) };
  }

  // Turns Plug & Charge on automatically if the internet drops.
  async setChargeOffline(enabled, options = {}) {
    const result = await this._writeConfig({
      ...options,
      mutate: (config) => applyChargeOffline(config, enabled),
      isUnchanged: (before, after) => Boolean(before.chargeOffline) === Boolean(after.chargeOffline),
      label: `offline charging ${enabled ? 'on' : 'off'}`,
    });

    return { changed: result.changed, enabled: Boolean(result.config.chargeOffline) };
  }
}

module.exports = {
  CluClient,
  CluError,
  httpRequest,
  DEFAULT_PORT,
};
