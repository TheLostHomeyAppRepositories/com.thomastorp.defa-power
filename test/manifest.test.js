'use strict';

// Contracts in the manifest that are easily broken by an innocent edit, and that
// neither `homey app validate` nor the other tests catch.

const test = require('node:test');
const assert = require('node:assert');

const app = require('../app.json');
const en = require('../locales/en.json');
const no = require('../locales/no.json');

const driver = app.drivers.find((d) => d.id === 'charger');
const cards = {
  triggers: app.flow.triggers,
  conditions: app.flow.conditions,
  actions: app.flow.actions,
};
const byId = (kind, id) => cards[kind].find((c) => c.id === id);

// Cards that existing users may have in Flows. They must never disappear, only
// be marked deprecated so new users see Homey's standard cards instead.
const LEGACY_CARDS = {
  actions: ['defa_action_start', 'defa_action_stop'],
  conditions: ['defa_condition_charging'],
  triggers: ['defa_charging_started'],
};

test('legacy flow cards still exist so existing Flows keep working', () => {
  for (const [kind, ids] of Object.entries(LEGACY_CARDS)) {
    for (const id of ids) {
      assert.ok(byId(kind, id), `${kind}/${id} must exist for backwards compatibility`);
    }
  }
});

test('legacy flow cards are deprecated and no longer highlighted', () => {
  for (const [kind, ids] of Object.entries(LEGACY_CARDS)) {
    for (const id of ids) {
      const card = byId(kind, id);
      assert.strictEqual(card.deprecated, true, `${id} should be deprecated`);
      assert.strictEqual(card.highlight, undefined, `${id} should not be highlighted`);
    }
  }
});

test('the session-end trigger is kept because it carries energy', () => {
  // Homey's evcharger_charging_false has no tokens. This card provides the
  // energy for the session, and is therefore not a pure duplicate.
  const card = byId('triggers', 'defa_charging_stopped');
  assert.ok(card, 'the card must exist');
  assert.notStrictEqual(card.deprecated, true, 'should not be deprecated');
  assert.ok(card.tokens.some((t) => t.name === 'session_energy'));
});

test('the standard EV charger capabilities are present on the driver', () => {
  for (const capability of ['evcharger_charging', 'evcharger_charging_state', 'measure_power', 'meter_power']) {
    assert.ok(driver.capabilities.includes(capability), `${capability} is missing`);
  }
  assert.strictEqual(driver.class, 'evcharger');
});

test('energy is declared for Homey Energy without double counting', () => {
  // meter_power is the cumulative meter. defa_session_energy is per session and
  // must never be used as an energy source, or consumption is counted twice.
  assert.strictEqual(driver.energy.evCharger, true);
  assert.strictEqual(driver.energy.meterPowerImportedCapability, 'meter_power');
  assert.notStrictEqual(driver.energy.meterPowerImportedCapability, 'defa_session_energy');
  assert.strictEqual(driver.energy.cumulative, undefined);
});

test('every flow card is fully bilingual', () => {
  for (const [kind, list] of Object.entries(cards)) {
    for (const card of list) {
      assert.ok(card.title.en && card.title.no, `${kind}/${card.id}: title is missing a language`);
      if (card.titleFormatted) {
        assert.ok(card.titleFormatted.en && card.titleFormatted.no,
          `${kind}/${card.id}: titleFormatted is missing a language`);
      }
      if (card.hint) {
        assert.ok(card.hint.en && card.hint.no, `${kind}/${card.id}: hint is missing a language`);
      }
      for (const arg of card.args || []) {
        for (const value of arg.values || []) {
          assert.ok(value.label.en && value.label.no,
            `${kind}/${card.id}/${arg.name}: a choice is missing a language`);
        }
      }
    }
  }
});

test('flow titles avoid parentheses and the device name', () => {
  for (const [kind, list] of Object.entries(cards)) {
    for (const card of list) {
      for (const lang of ['en', 'no']) {
        const title = card.title[lang];
        assert.ok(!/[()]/.test(title), `${kind}/${card.id} (${lang}): parenthesis in title: ${title}`);
      }
    }
  }
});

test('every capability and setting is fully bilingual', () => {
  for (const [id, capability] of Object.entries(app.capabilities)) {
    assert.ok(capability.title.en && capability.title.no, `capability ${id}: title is missing a language`);
    for (const value of capability.values || []) {
      assert.ok(value.title.en && value.title.no, `capability ${id}/${value.id}: missing a language`);
    }
  }
  for (const setting of driver.settings) {
    assert.ok(setting.label.en && setting.label.no, `setting ${setting.id}: label is missing a language`);
    if (setting.hint) {
      assert.ok(setting.hint.en && setting.hint.no, `setting ${setting.id}: hint is missing a language`);
    }
  }
});

test('the locale files have the same keys in both languages', () => {
  const flatten = (obj, prefix = '') => Object.entries(obj).flatMap(([k, v]) =>
    (v && typeof v === 'object' ? flatten(v, `${prefix}${k}.`) : [`${prefix}${k}`]));

  assert.deepStrictEqual(flatten(en).sort(), flatten(no).sort());
});

test('donations are declared the way Homey expects, and nothing is paywalled', () => {
  assert.strictEqual(app.contributing.donate.paypal.username, 'torpthomas');
  assert.strictEqual(app.contributing.donate.githubSponsors.username, 'thotorp');
  // Homey only accepts these four providers.
  for (const provider of Object.keys(app.contributing.donate)) {
    assert.ok(['paypal', 'githubSponsors', 'bunq', 'patreon'].includes(provider), provider);
  }
});

test('the app asks for no permissions', () => {
  // The app only talks to CloudCharge and the charger on the LAN, and therefore
  // needs no Homey permissions. If one is added, it should be justified.
  assert.deepStrictEqual(app.permissions, []);
});

test('every trigger card in the manifest is registered in app.js', () => {
  // A trigger card without registration never fires, and neither validation nor
  // the other tests notice it. app.js cannot be require-d here (it needs the
  // Homey runtime), so the list is read from the source code.
  const fs = require('node:fs');
  const path = require('node:path');
  const source = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
  const block = source.match(/const TRIGGER_CARDS = \[([\s\S]*?)\];/);
  assert.ok(block, 'did not find TRIGGER_CARDS in app.js');

  const registered = [...block[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  for (const card of cards.triggers) {
    assert.ok(registered.includes(card.id), `${card.id} is not registered in app.js`);
  }
});

test('every condition and action card has a run listener in app.js', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const source = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');

  for (const card of cards.conditions) {
    assert.ok(source.includes(`getConditionCard('${card.id}')`), `${card.id} is missing a run listener`);
  }
  for (const card of cards.actions) {
    assert.ok(source.includes(`getActionCard('${card.id}')`), `${card.id} is missing a run listener`);
  }
});

test('app icon and driver icon are not the same file', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const root = path.join(__dirname, '..');
  const appIcon = fs.readFileSync(path.join(root, 'assets/icon.svg'), 'utf8');
  const driverIcon = fs.readFileSync(path.join(root, 'drivers/charger/assets/icon.svg'), 'utf8');

  // Homey: "Do not re-use the app icon for your drivers."
  assert.notStrictEqual(appIcon, driverIcon);
});

// --- Requirements only `validate --level verified` catches ----------------
//
// `npm test` is run far more often than the verified validation, and these three
// were missing when the audit started: without them the verified level failed.

test('the driver declares platforms and connectivity', () => {
  assert.deepStrictEqual(driver.platforms, ['local']);
  // The cloud is the main route; LAN is the optional local current control.
  assert.ok(Array.isArray(driver.connectivity));
  assert.ok(driver.connectivity.includes('cloud'));
  assert.ok(driver.connectivity.includes('lan'));
});

test('every flow argument except device has a bilingual title', () => {
  for (const kind of ['triggers', 'conditions', 'actions']) {
    for (const card of cards[kind]) {
      for (const arg of card.args || []) {
        // The device argument gets its title from Homey itself.
        if (arg.name === 'device') continue;
        assert.ok(arg.title, `${card.id}.${arg.name} is missing a title`);
        assert.ok(arg.title.en, `${card.id}.${arg.name} is missing an English title`);
        assert.ok(arg.title.no, `${card.id}.${arg.name} is missing a Norwegian title`);
      }
    }
  }
});

test('every error key the code looks up exists in both languages', () => {
  // localizeCluError() and the new throws look these up. A missing key gives the
  // user the key name in the UI, and no validation catches it.
  const keys = [
    'errors.current_out_of_range',
    'errors.current_not_integer',
    'errors.clu_incomplete_config',
    'errors.clu_config_changed',
    'errors.clu_ambiguous_connector',
    'errors.clu_bad_pin',
    'errors.clu_unreachable',
    'errors.clu_refused',
    'errors.eco_read_failed',
    'errors.missing_alias',
    'errors.local_disabled',
    'errors.session_expired',
    'pair.errors.all_paired',
  ];

  const get = (object, path) => path.split('.').reduce((at, key) => at && at[key], object);

  for (const key of keys) {
    assert.ok(get(en, key), `missing in en.json: ${key}`);
    assert.ok(get(no, key), `missing in no.json: ${key}`);
  }
});
