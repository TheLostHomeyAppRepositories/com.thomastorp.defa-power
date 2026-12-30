'use strict';

const test = require('node:test');
const assert = require('node:assert');

const {
  emptyMeterState,
  stepMeter,
  baselineFromTransactions,
  raiseFloor,
} = require('../lib/meter-baseline');

// Example values: the charger reads 4218.36 kWh on its own EM111 meter while
// CloudCharge answers 0, and the highest meterEnd in the session history is
// 4218.3.

test('a normal climbing meter passes through untouched', () => {
  let state = emptyMeterState();
  let result;

  for (const raw of [100, 100, 104.5, 110]) {
    result = stepMeter(state, raw);
    state = result.state;
    assert.strictEqual(result.reported, raw);
    assert.strictEqual(result.held, null);
  }
});

test('a cloud that forgets the meter does not drag the total down', () => {
  let state = { floor: 4218.3 };

  const result = stepMeter(state, 0);
  state = result.state;

  assert.strictEqual(result.reported, 4218.3, 'the user keeps their total');
  assert.deepStrictEqual(result.held, { raw: 0, floor: 4218.3 });
  assert.strictEqual(state.floor, 4218.3, 'the floor does not move');
});

test('the floor never adds to a reading, so the total cannot double', () => {
  // This is the whole reason the guard is a floor and not an offset. The cloud
  // forgets the meter, then remembers it. An offset would report 8437 forever.
  let state = { floor: 4218.3 };

  state = stepMeter(state, 0).state;
  state = stepMeter(state, 0).state;

  const recovered = stepMeter(state, 4218.36);

  assert.strictEqual(recovered.reported, 4218.36, 'the real reading wins the moment it returns');
  assert.strictEqual(recovered.held, null);
  assert.strictEqual(recovered.state.floor, 4218.36);
});

test('silence from the charger decides nothing', () => {
  const state = { floor: 4218.3 };

  for (const nothing of [null, undefined, NaN, 'abc']) {
    const result = stepMeter(state, nothing);
    assert.strictEqual(result.reported, null);
    assert.strictEqual(result.state.floor, 4218.3, 'a missing reading must not lower the floor');
  }
});

test('a meter that keeps climbing past the floor is followed again', () => {
  let state = { floor: 4218.3 };

  state = stepMeter(state, 0).state;
  state = stepMeter(state, 7400).state;
  const next = stepMeter(state, 7410);

  assert.strictEqual(next.reported, 7410);
  assert.strictEqual(next.state.floor, 7410);
});

test('the highest meterEnd is the baseline, not the sum of the sessions', () => {
  // Summing would undercount: Plug & Charge sessions never appear in this list.
  // Example: the sessions sum to 3905 while the meter stands at 4218.3.
  const transactions = [
    { meterStart: 4191.2, meterEnd: 4218.3 },
    { meterStart: 100, meterEnd: 127.4 },
    { meterStart: 4150, meterEnd: 4191.2 },
  ];

  assert.strictEqual(baselineFromTransactions(transactions), 4218.3);
});

test('rubbish in the history is ignored rather than trusted', () => {
  assert.strictEqual(baselineFromTransactions(null), null);
  assert.strictEqual(baselineFromTransactions([]), null);
  assert.strictEqual(baselineFromTransactions([{}, { meterEnd: null }]), null);
  assert.strictEqual(baselineFromTransactions([{ meterEnd: 'abc' }, { meterEnd: 5 }]), 5);
  assert.strictEqual(baselineFromTransactions([{ meterEnd: Infinity }, { meterEnd: 5 }]), 5);
});

test('history can raise a floor but never lower one', () => {
  assert.deepStrictEqual(raiseFloor({ floor: 0 }, [{ meterEnd: 4218.3 }]), { floor: 4218.3 });
  assert.strictEqual(raiseFloor({ floor: 9000 }, [{ meterEnd: 4218.3 }]), null);
  assert.strictEqual(raiseFloor({ floor: 4218.3 }, [{ meterEnd: 4218.3 }]), null);
  assert.strictEqual(raiseFloor({ floor: 0 }, []), null);
});

test('the recovered floor restores exactly what was lost', () => {
  // The whole chain, as it will run on a Homey that has been showing 0 for
  // weeks: the history lifts the floor, and the next poll stops reporting 0.
  let state = emptyMeterState();

  state = stepMeter(state, 0).state;
  assert.strictEqual(state.floor, 0);

  const raised = raiseFloor(state, [{ meterEnd: 4218.3 }, { meterEnd: 127.4 }]);
  state = raised;

  const result = stepMeter(state, 0);
  assert.strictEqual(result.reported, 4218.3);
});

// --- More than one charger on the account ----------------------------------
//
// The history covers the whole account. connectorUuid is the field that carries
// the id a device is paired on; connectorId and chargePointId are other numbers
// entirely.

test('another charger on the account never becomes this one\'s floor', () => {
  const transactions = [
    { connectorUuid: 'mine', meterEnd: 1200 },
    { connectorUuid: 'the-other-one', meterEnd: 90000 },
    { connectorUuid: 'mine', meterEnd: 1500 },
  ];

  assert.strictEqual(baselineFromTransactions(transactions, 'mine'), 1500);
  assert.strictEqual(baselineFromTransactions(transactions, 'the-other-one'), 90000);
});

test('a history with no sessions for this charger lifts nothing', () => {
  const transactions = [{ connectorUuid: 'somebody-else', meterEnd: 90000 }];

  assert.strictEqual(baselineFromTransactions(transactions, 'mine'), null);
  assert.strictEqual(raiseFloor({ floor: 0 }, transactions, 'mine'), null);
});

test('an unfamiliar response shape is left alone rather than guessed at', () => {
  // No connectorUuid anywhere: the ids cannot be checked, so the account's
  // highest meter must not be adopted on trust.
  const transactions = [{ meterEnd: 90000 }, { meterEnd: 1200 }];

  assert.strictEqual(baselineFromTransactions(transactions, 'mine'), null);
  assert.strictEqual(baselineFromTransactions(transactions), 90000, 'unfiltered still works');
});
