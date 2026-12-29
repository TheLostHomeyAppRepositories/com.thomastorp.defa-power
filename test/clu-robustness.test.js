'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { CluClient } = require('../lib/clu-client');

const BASE_CONFIG = {
  connectors: [{ address: 1, maxCurrent: '32', evccType: 'Gen2', isFree: true, priority: true }],
  distNetType: 'IT',
  chargePointType: 'Single-phase only',
  homeFuseSize: '63A',
  connector1Phase: 'L1-L2',
  homeCluSensor: 'None',
  maxTotalChargeCurrent: '32',
  chargeOffline: false,
};

// A stub that behaves like the charger: writes actually change the state that
// later reads return. That is what makes the race visible.
function statefulClu({ sessionValidator } = {}) {
  let state = JSON.parse(JSON.stringify(BASE_CONFIG));
  let authCount = 0;
  let session = 0;
  const calls = [];

  const client = new CluClient({
    host: '192.168.10.60',
    pin: '123456',
    request: async (request) => {
      calls.push(request);
      const key = `${request.method} ${request.path}`;

      if (key === 'POST /auth-user') {
        authCount += 1;
        session += 1;
        return {
          status: 200,
          headers: { 'set-cookie': [`session=s${session}; Path=/`] },
          body: JSON.stringify({ success: true, user: { name: 'T', company: 'G' } }),
        };
      }
      if (key === 'GET /get-homeCLU') {
        return { status: 200, headers: {}, body: JSON.stringify(state) };
      }
      if (key === 'GET /get-status') {
        return { status: 200, headers: {}, body: JSON.stringify([{ id: 'CLUType', value: 'homeCLU' }, { id: 'name', value: 'T' }, { id: 'company', value: 'G' }]) };
      }
      if (key === 'POST /set-homeCLU') {
        if (sessionValidator && !sessionValidator(request.headers.Cookie, session)) {
          return { status: 403, headers: {}, body: '' };
        }
        state = JSON.parse(request.body).settings;
        return { status: 200, headers: {}, body: '' };
      }
      return { status: 404, headers: {}, body: 'not found' };
    },
  });

  return {
    client,
    calls,
    getState: () => state,
    getAuthCount: () => authCount,
    // Simulates a reboot of the charger: all issued cookies become invalid,
    // without the client knowing anything.
    reboot: () => { session += 1; },
  };
}

test('concurrent writes are serialized so neither reverts the other', async () => {
  const { client, getState } = statefulClu();

  // Without a queue both read the same base configuration: whoever writes last
  // silently reverts the other's change.
  await Promise.all([
    client.setChargeCurrent(10),
    client.setPlugAndCharge(1, false),
  ]);

  const state = getState();
  assert.strictEqual(state.maxTotalChargeCurrent, 10, 'the current change must survive');
  assert.strictEqual(state.connectors[0].isFree, false, 'the Plug & Charge change must survive');
});

test('three concurrent writes all land', async () => {
  const { client, getState } = statefulClu();

  await Promise.all([
    client.setChargeCurrent(16),
    client.setPlugAndCharge(1, false),
    client.setChargeOffline(true),
  ]);

  const state = getState();
  assert.strictEqual(state.maxTotalChargeCurrent, 16);
  assert.strictEqual(state.connectors[0].isFree, false);
  assert.strictEqual(state.chargeOffline, true);
});

test('a failed write does not wedge the queue', async () => {
  const { client, getState } = statefulClu();

  await assert.rejects(() => client.setChargeCurrent(99)); // outside the limits
  const result = await client.setChargeCurrent(12);        // the next in the queue must go

  assert.strictEqual(result.changed, true);
  assert.strictEqual(getState().maxTotalChargeCurrent, 12);
});

test('an expired session cookie is renewed and the write retried once', async () => {
  // Only the newest session is accepted, like a Flask server where old cookies
  // die on reboot.
  const { client, getState, getAuthCount, reboot } = statefulClu({
    sessionValidator: (cookie, current) => cookie === `session=s${current}`,
  });

  // The first write authenticates (s1) and succeeds.
  await client.setChargeCurrent(10);
  assert.strictEqual(getAuthCount(), 1);

  // The charger reboots: s1 is dead, and the client has no idea.
  reboot();

  // The next write gets 403 on the old cookie, logs in again and completes,
  // without the caller noticing anything. Before this fix all writes failed
  // permanently until the app was restarted.
  const result = await client.setChargeCurrent(14);
  assert.strictEqual(result.changed, true);
  assert.strictEqual(getState().maxTotalChargeCurrent, 14);
  assert.strictEqual(getAuthCount(), 2, 'exactly one re-authentication');
});

test('the installer identity is cached after the first write', async () => {
  const { client, calls } = statefulClu();

  await client.setChargeCurrent(10);
  await client.setChargeCurrent(14);
  await client.setPlugAndCharge(1, false);

  // getStatus is only needed for the identity, and it does not change: one
  // lookup should be enough for all three writes.
  const statusCalls = calls.filter((call) => call.path === '/get-status').length;
  assert.ok(statusCalls <= 1, `expected at most 1 /get-status, got ${statusCalls}`);
});

test('a truncated JSON response becomes a classified error, not a SyntaxError', async () => {
  const client = new CluClient({
    host: '192.168.10.60',
    pin: '123456',
    request: async () => ({ status: 200, headers: {}, body: '{"connectors":[{"addr' }),
  });

  await assert.rejects(
    () => client.getConfig(),
    (error) => error.name === 'CluError' && error.code === 'invalid_json',
  );
});

test('a login without a session cookie fails loudly instead of sending Cookie: null', async () => {
  const client = new CluClient({
    host: '192.168.10.60',
    pin: '123456',
    request: async (request) => {
      // The identity probe runs before the login, so it needs a real answer:
      // this test is about the missing cookie, not about the probe.
      if (request.path === '/get-status') {
        return { status: 200, headers: {}, body: JSON.stringify([{ id: 'CLUType', value: 'homeCLU' }]) };
      }

      return {
        status: 200,
        headers: {}, // no set-cookie
        body: JSON.stringify({ success: true, user: { name: 'T', company: 'G' } }),
      };
    },
  });

  await assert.rejects(
    () => client.authenticate(),
    (error) => error.code === 'no_cookie',
  );
});

test('a wrong PIN still surfaces as bad_pin, not an infinite retry', async () => {
  let attempts = 0;
  const client = new CluClient({
    host: '192.168.10.60',
    pin: '000000',
    request: async (request) => {
      if (request.path === '/auth-user') {
        attempts += 1;
        return { status: 200, headers: {}, body: JSON.stringify({ success: false }) };
      }
      // The reads are unauthenticated and go fine: only the write needs a login,
      // and there bad_pin should stop everything.
      if (request.path === '/get-homeCLU') {
        return { status: 200, headers: {}, body: JSON.stringify(BASE_CONFIG) };
      }
      if (request.path === '/get-status') {
        return { status: 200, headers: {}, body: JSON.stringify([{ id: 'CLUType', value: 'homeCLU' }, { id: 'name', value: 'T' }]) };
      }
      return { status: 403, headers: {}, body: '' };
    },
  });

  await assert.rejects(
    () => client.setChargeCurrent(10),
    (error) => error.code === 'bad_pin',
  );
  assert.strictEqual(attempts, 1, 'no retry loop on a wrong PIN');
});
