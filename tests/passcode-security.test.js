const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const PouchDB = require('pouchdb');
PouchDB.plugin(require('pouchdb-find'));

const staffService = require('../electron/services/staffService');
const { hashPasscode, isHashedPasscode, verifyPasscode } = require('../lib/passcode');

let seq = 0;
function dbName() {
  seq += 1;
  return path.join('/tmp', `adeegopos-security-test-${process.pid}-${Date.now()}-${seq}`);
}

test('passcode hashing produces PBKDF2 digests and verifies legacy plaintext for upgrade', () => {
  const digest = hashPasscode('2468');
  assert.equal(isHashedPasscode(digest), true);
  assert.equal(digest.includes('2468'), false);

  assert.deepEqual(verifyPasscode('2468', digest), { valid: true, needsUpgrade: false });
  assert.deepEqual(verifyPasscode('9999', digest), { valid: false, needsUpgrade: false });
  assert.deepEqual(verifyPasscode('1234', '1234'), { valid: true, needsUpgrade: true });
});

test('createStaff hashes passcodes and strips passcode from returned staff records', async () => {
  const db = new PouchDB(dbName());
  try {
    const created = await staffService.createStaff(db, {
      _id: 'S1:owner-1',
      firstName: 'Store',
      lastName: 'Owner',
      phone: '0711000222',
      passcode: '7788',
      isOwner: true,
      role: 'Admin',
      roles: ['admin'],
      storeNo: 'S1',
      salary: 0,
      balance: 0,
    });
    assert.equal(created.success, true, created.error);
    assert.equal('passcode' in created.staff, false);

    const rawDoc = await db.get('S1:owner-1');
    assert.equal(isHashedPasscode(rawDoc.passcode), true);
    assert.equal(verifyPasscode('7788', rawDoc.passcode).valid, true);

    const listed = await staffService.getAllStaff(db, 'S1');
    assert.equal(listed.success, true);
    assert.equal('passcode' in listed.staff[0], false);

    const signedIn = await staffService.signInStaff(db, '0711000222', '7788', 'S1');
    assert.equal(signedIn.success, true, signedIn.error);
    assert.equal('passcode' in signedIn.staff, false);
  } finally {
    await db.destroy();
  }
});

test('signInStaff transparently upgrades legacy plaintext passcodes on login', async () => {
  const db = new PouchDB(dbName());
  try {
    await db.put({
      _id: 'S1:legacy-cashier',
      type: 'staff',
      state: 'Active',
      storeNo: 'S1',
      firstName: 'Legacy',
      lastName: 'Cashier',
      phone: '0722333444',
      passcode: '5566',
      role: 'Admin',
      createdAt: '2024-01-01T00:00:00.000Z',
    });

    const first = await staffService.signInStaff(db, '0722333444', '5566', 'S1');
    assert.equal(first.success, true, first.error);
    assert.equal('passcode' in first.staff, false);

    const upgraded = await db.get('S1:legacy-cashier');
    assert.equal(isHashedPasscode(upgraded.passcode), true);
    assert.equal(verifyPasscode('5566', upgraded.passcode).valid, true);

    const second = await staffService.signInStaff(db, '0722333444', '5566', 'S1');
    assert.equal(second.success, true, second.error);
  } finally {
    await db.destroy();
  }
});

test('Electron preload does not expose arbitrary raw ipcRenderer on/send passthroughs', () => {
  const preloadSource = fs.readFileSync(path.join(__dirname, '..', 'electron', 'preload.js'), 'utf8');
  assert.equal(/^\s*on\s*:\s*\(channel/m.test(preloadSource), false);
  assert.equal(/^\s*send\s*:\s*\(channel/m.test(preloadSource), false);
  assert.equal(preloadSource.includes('setStoreNo:'), true);
});

test('Electron main enforces contextIsolation, sandbox, and safe Windows icacls invocation', () => {
  const mainSource = fs.readFileSync(path.join(__dirname, '..', 'electron', 'main.js'), 'utf8');
  assert.equal(mainSource.includes('contextIsolation: true'), true);
  assert.equal(mainSource.includes('nodeIntegration: false'), true);
  assert.equal(mainSource.includes('sandbox: true'), true);
  assert.equal(/execFile(?:Sync)?\('icacls'/.test(mainSource), true);
  assert.equal(mainSource.includes('execSync(`icacls'), false);
  assert.equal(mainSource.includes('exec(`icacls'), false);
});
