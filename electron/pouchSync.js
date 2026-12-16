// pouchSync.js

const PouchDB = require("pouchdb");
const { ipcMain, app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
PouchDB.plugin(require("pouchdb-find"));

const registerControlService = require('./services/registerControlService');
const { setRegisterWriteRunner } = require('./services/registerWriteGuard');
const { verifyPasscode } = require('../lib/passcode');

let localDB;
let remoteDB;
let remoteDBUrl = '';
let remoteDBReadyPromise = null;
let currentStoreNo = null;
let syncHandler;
let syncStatus = {
  state: 'idle',
  isSyncing: false,
  storeNo: null,
  direction: null,
  lastChangeAt: null,
  lastSuccessAt: null,
  error: null,
};

function getCouchDbUrl() {
  const configuredUrl = process.env.ADEEGO_COUCHDB_URL || process.env.COUCHDB_URL || '';
  return configuredUrl.trim().replace(/\/+$/, '');
}

function registerControlId(storeNo) {
  return `${storeNo}:register-control`;
}

async function getRemoteDb() {
  const url = getCouchDbUrl();
  if (!url) throw new Error('Central sync is required to open or close a shift.');
  if (!remoteDB || remoteDBUrl !== url) {
    remoteDB = new PouchDB(url, { skip_setup: true, ajax: { timeout: 15000 } });
    remoteDBUrl = url;
    remoteDBReadyPromise = remoteDB.info().catch((error) => {
      remoteDB = null;
      remoteDBUrl = '';
      remoteDBReadyPromise = null;
      throw error;
    });
  }
  await remoteDBReadyPromise;
  return remoteDB;
}

async function acquireRegisterShift(storeNo, actor, requestedSessionId = null) {
  const remote = await getRemoteDb();
  const id = registerControlId(storeNo);
  const now = new Date().toISOString();
  const sessionId = requestedSessionId || `${storeNo}:register-session:${crypto.randomUUID()}`;
  let current = await remote.get(id).catch((error) => error?.status === 404 ? null : Promise.reject(error));
  if (['open', 'pending_approval', 'closing'].includes(current?.status)) {
    return { success: false, error: `A shift is already open for ${current.cashier?.name || 'another cashier'}.`, control: current };
  }
  const next = {
    ...(current || {}), _id: id, type: 'register-control', state: 'Active', storeNo,
    status: 'open', sessionId, cashier: actor || null, openedAt: now, closedAt: null, updatedAt: now,
  };
  try {
    const response = await remote.put(next);
    return { success: true, sessionId, control: { ...next, _rev: response.rev } };
  } catch (error) {
    if (error?.status === 409) return { success: false, error: 'Another cashier opened this shift first. Refresh and wait for it to close.' };
    throw error;
  }
}

async function getRegisterShiftControl(storeNo) {
  const remote = await getRemoteDb();
  return remote.get(registerControlId(storeNo)).catch((error) => {
    if (error?.status === 404 || error?.name === 'not_found') return null;
    throw error;
  });
}

async function syncRegisterSessionFromCentral(db, sessionId) {
  if (!db || !sessionId) return { success: false, found: false };
  const remote = await getRemoteDb();
  const remoteSession = await remote.get(sessionId).catch((error) => {
    if (error?.status === 404 || error?.name === 'not_found') return null;
    throw error;
  });
  if (!remoteSession) return { success: true, found: false };

  await db.replicate.from(remote, { doc_ids: [sessionId] });
  return { success: true, found: true };
}

async function releaseRegisterShift(storeNo, sessionId, closingBalances) {
  const remote = await getRemoteDb();
  const id = registerControlId(storeNo);
  const current = await remote.get(id);
  if (!['open', 'pending_approval', 'closing'].includes(current.status) || current.sessionId !== sessionId) {
    throw new Error('The central shift lock changed. Refresh before continuing.');
  }
  const now = new Date().toISOString();
  await remote.put({ ...current, status: 'closed', closingBalances, closedAt: now, updatedAt: now });
  return { success: true };
}

async function assertRegisterShiftLock(storeNo, sessionId, actorId) {
  const remote = await getRemoteDb();
  const current = await remote.get(registerControlId(storeNo));
  if (current.status !== 'open' || current.sessionId !== sessionId) throw new Error('This is not the centrally active shift. Refresh before continuing.');
  if (actorId && current.cashier?.id && current.cashier.id !== actorId) throw new Error('This shift belongs to another cashier.');
  return { success: true, control: current };
}

async function takeOverRegisterShift(storeNo, sessionId, actor, reason) {
  const remote = await getRemoteDb();
  const current = await remote.get(registerControlId(storeNo));
  if (current.status !== 'open' || current.sessionId !== sessionId || current.operationLock?.recoveryRequired) throw new Error('This shift is no longer active or is awaiting recovery.');
  const now = new Date().toISOString();
  const takeover = { from: current.cashier || null, to: actor, reason, at: now };
  await remote.put({ ...current, cashier: actor, takeoverHistory: [...(current.takeoverHistory || []), takeover], updatedAt: now });
  return { success: true, takeover };
}


async function recoverRegisterShift(db, storeNo) {
  return registerControlService.recoverRegisterControl(db, await getRemoteDb(), storeNo);
}

async function runRegisterOperation(db, options, operation) {
  return registerControlService.runRegisterOperation(db, await getRemoteDb(), options, operation);
}

async function syncRegisterStoreFromCentral(db, storeNo) {
  const prefix = `${storeNo}:`;
  const result = await db.replicate.from(await getRemoteDb(), {
    selector: { _id: { $gte: prefix, $lt: `${prefix}\ufff0`, $ne: registerControlId(storeNo) } },
  });
  if (result.errors?.length || result.doc_write_failures) throw new Error('Unable to sync the register review queue.');
  return result;
}

function normalizeCredentialPhone(value) {
  const digits = String(value || '').replace(/\D/g, '');
  if (digits.startsWith('254') && digits.length === 12) return `0${digits.slice(3)}`;
  return digits;
}

async function verifyRetainedStaffCredential(storeNo, phoneNumber, passcode) {
  const remote = await getRemoteDb();
  const requestedStoreNo = String(storeNo || '').trim();
  const requestedPhone = normalizeCredentialPhone(phoneNumber);
  const requestedPasscode = String(passcode || '');
  if (!requestedStoreNo || !requestedPhone || !requestedPasscode) return { success: false };

  const result = await remote.find({ selector: { type: 'staff', state: 'Active', storeNo: requestedStoreNo }, limit: 10000 });
  const candidates = result.docs.filter((staff) => (
    normalizeCredentialPhone(staff.phone ?? staff.phoneNumber) === requestedPhone
    && (staff.passcode === undefined || staff.passcode === null)
  ));
  for (const staff of candidates) {
    const metadata = await remote.get(staff._id, { revs_info: true, conflicts: true });
    const revisions = [
      ...(metadata._revs_info || []).filter((entry) => entry.status === 'available').map((entry) => entry.rev),
      ...(metadata._conflicts || []),
    ];
    for (const revision of [...new Set(revisions)]) {
      const historical = await remote.get(staff._id, { rev: revision }).catch(() => null);
      if (historical?.passcode !== undefined && historical?.passcode !== null
        && verifyPasscode(requestedPasscode, historical.passcode).valid) {
        return { success: true, staffId: staff._id };
      }
    }
  }
  return { success: false };
}

function getSyncStatus() {
  return { ...syncStatus };
}

function publishSyncStatus(patch = {}) {
  syncStatus = {
    ...syncStatus,
    ...patch,
    storeNo: currentStoreNo,
  };

  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) {
      window.webContents.send('sync-status-changed', getSyncStatus());
    }
  }
}

function getChangedDocs(info = {}) {
  return Array.isArray(info.change?.docs) ? info.change.docs : [];
}

function openPouchDB() {
  const dbPath = path.join(app.getPath('userData'), 'database', 'adeegopos');
  
  // Ensure the database directory exists
  const dbDir = path.dirname(dbPath);
  if (!fs.existsSync(dbDir)) {
    fs.mkdirSync(dbDir, { recursive: true });
    console.log('Created database directory:', dbDir);
  }
  
  localDB = new PouchDB(dbPath, { auto_compaction: true });
  setRegisterWriteRunner(localDB, (options, operation) => runRegisterOperation(localDB, options, operation));
  setupStoreNoListener();
  return localDB;
}

function setupIndexes() {
  const desiredIndexes = [
    { ddoc: 'store-products', name: 'store-products-index', fields: ['storeNo', 'type', 'state', 'name'] },
    { ddoc: 'sales-history', name: 'sales-history-index', fields: ['storeNo', 'type', 'state', 'createdAt'] },
    { ddoc: 'unpaid-sales', name: 'unpaid-sales-index', fields: ['storeNo', 'type', 'state', 'paid', 'createdAt'] },
    { ddoc: 'register-sessions', name: 'register-sessions-index', fields: ['storeNo', 'type', 'state', 'status'] },
    { ddoc: 'register-sales', name: 'register-sales-index', fields: ['storeNo', 'type', 'state', 'registerSessionId'] },
    { ddoc: 'customer-sales-original', name: 'customer-sales-original-index', fields: ['storeNo', 'type', 'state', 'customerId', 'createdAt'] },
    { ddoc: 'customer-sales-current', name: 'customer-sales-current-index', fields: ['storeNo', 'type', 'state', 'currentCustomerId', 'createdAt'] },
    { ddoc: 'customer-transactions-from', name: 'customer-transactions-from-index', fields: ['storeNo', 'type', 'state', 'from', 'createdAt'] },
    { ddoc: 'customer-transactions-to', name: 'customer-transactions-to-index', fields: ['storeNo', 'type', 'state', 'to', 'createdAt'] },
    { ddoc: 'customer-ledger', name: 'customer-ledger-index', fields: ['storeNo', 'type', 'state', 'entityType', 'entityId', 'bucket', 'createdAt'] },
  ];

  // Single getIndexes() scan instead of 7 parallel calls; also cleans up exact duplicate design docs
  const obsoleteDdocs = new Set(['_design/transaction-history', '_design/shift-sales']);

  return localDB.getIndexes().then(async (result) => {
    const existing = result.indexes || [];
    const existingByName = new Set(existing.map((idx) => idx.name));
    const existingFieldSignatures = new Set(
      existing
        .map((idx) => (idx.def?.fields || []).map((f) => (typeof f === 'string' ? f : Object.keys(f)[0])).join('|'))
        .filter(Boolean)
    );

    const missing = desiredIndexes.filter((spec) => {
      if (existingByName.has(spec.name)) return false;
      // If an unnamed legacy index already matches the exact fields and isn't explicitly referenced by name, reuse it
      if (spec.ddoc === 'store-products' && existingFieldSignatures.has(spec.fields.join('|'))) return false;
      return true;
    });

    if (missing.length > 0) {
      await Promise.all(missing.map((spec) =>
        localDB.createIndex({
          index: { fields: spec.fields },
          ddoc: spec.ddoc,
          name: spec.name,
        }).catch((error) => {
          console.error(`Error creating index ${spec.name}:`, error);
        })
      ));
    }

    // Remove exact-duplicate legacy design docs so PouchDB stops maintaining duplicate LevelDB views
    const duplicatesToRemove = existing.filter((idx) => obsoleteDdocs.has(idx.ddoc));
    for (const dup of duplicatesToRemove) {
      await localDB.deleteIndex(dup).catch(() => null);
    }

    console.log(`Indexes ready (${missing.length} created, ${duplicatesToRemove.length} duplicate(s) cleaned)`);
  }).catch((error) => {
    console.error('Error setting up indexes:', error);
  });
}

function setupSync() {
  if (!currentStoreNo) {
    console.log("No storeNo provided, sync not started");
    publishSyncStatus({ state: 'idle', isSyncing: false, error: null });
    return;
  }

  if (syncHandler) {
    syncHandler.cancel();
    syncHandler = null;
  }

  const couchDbUrl = getCouchDbUrl();
  if (!couchDbUrl) {
    const error = 'ADEEGO_COUCHDB_URL is not configured; remote synchronization is disabled.';
    console.error(error);
    publishSyncStatus({ state: 'error', isSyncing: false, error });
    return;
  }

  const storePrefix = `${currentStoreNo}:`;
  publishSyncStatus({
    state: 'connecting',
    isSyncing: true,
    direction: null,
    error: null,
  });

  syncHandler = localDB.sync(couchDbUrl, {
    live: true,
    retry: true,
    selector: {
      _id: {
        $gte: storePrefix,
        $lt: `${storePrefix}\ufff0`,
        $ne: registerControlId(currentStoreNo),
      },
    },
  })
    .on('active', () => {
      publishSyncStatus({ state: 'active', isSyncing: true, error: null, salesChanged: false });
    })
    .on('paused', (error) => {
      if (error) {
        publishSyncStatus({
          state: 'error',
          isSyncing: false,
          error: error.message || String(error),
        });
        return;
      }

      publishSyncStatus({
        state: 'up-to-date',
        isSyncing: false,
        lastSuccessAt: new Date().toISOString(),
        error: null,
        salesChanged: false,
      });
    })
    .on('change', (info) => {
      const changedDocs = getChangedDocs(info);
      const pulledSalesChanged = info.direction === 'pull'
        && changedDocs.some((doc) => doc.type === 'sale');

      console.log(`Sync ${info.direction || 'change'}: ${changedDocs.length} document(s)`);
      publishSyncStatus({
        state: 'active',
        isSyncing: true,
        direction: info.direction || null,
        lastChangeAt: new Date().toISOString(),
        lastSuccessAt: new Date().toISOString(),
        error: null,
        salesChanged: pulledSalesChanged,
        docsChanged: changedDocs.length,
      });
    })
    .on('denied', (error) => {
      console.error('Sync denied:', error);
      publishSyncStatus({
        state: 'denied',
        isSyncing: false,
        error: error?.message || error?.reason || String(error),
      });
    })
    .on('error', (error) => {
      console.error('Sync error:', error);
      publishSyncStatus({
        state: 'error',
        isSyncing: false,
        error: error.message || String(error),
      });
    });
}

function setupStoreNoListener() {
  ipcMain.on("send-storeNo", async (event, newStoreNo) => {
    if (currentStoreNo !== newStoreNo) {
      console.log("Received new storeNo:", newStoreNo);
      currentStoreNo = newStoreNo;

      try {
        // Setup indexes
        setupIndexes();
        console.log("Indexes set up successfully");

        // Setup new sync with new storeNo
        setupSync();

        console.log("Database updated with new storeNo");
        event.reply("storeNo-update-status", { success: true });
      } catch (error) {
        console.error("Error updating storeNo in database:", error);
        event.reply("storeNo-update-status", { success: false, error: error.message });
      }
    } else {
      console.log("Received same storeNo, no update needed");
      event.reply("storeNo-update-status", { success: true, noChange: true });
    }
  });
}

module.exports = {
  recoverRegisterShift,
  runRegisterOperation,
  syncRegisterStoreFromCentral,
  acquireRegisterShift,
  assertRegisterShiftLock,
  getRegisterShiftControl,
  releaseRegisterShift,
  syncRegisterSessionFromCentral,
  takeOverRegisterShift,
  verifyRetainedStaffCredential,
  openPouchDB,
  getCurrentStoreNo: () => currentStoreNo,
  getSyncStatus,
};
