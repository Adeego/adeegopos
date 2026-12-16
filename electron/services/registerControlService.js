const crypto = require('crypto');
const { withRegisterWriteContext } = require('./registerWriteGuard');

const activeTokens = new Set();
const RECOVERY_DELAY_MS = 120000;

const controlId = (storeNo) => `${storeNo}:register-control`;
const deviceId = (db) => crypto.createHash('sha256').update(String(db.name)).digest('hex');
const blocked = (status) => ['pending_approval', 'closing'].includes(status);

async function readControl(remote, storeNo) {
  return remote.get(controlId(storeNo)).catch((error) => {
    if (error.status === 404) return null;
    throw error;
  });
}

function replicationOptions(storeNo) {
  // Register control is written only through remote CAS, never through replication.
  const prefix = `${storeNo}:`;
  return {
    batch_size: 200,
    batches_limit: 10,
    selector: { _id: { $gte: prefix, $lt: `${prefix}\ufff0`, $ne: controlId(storeNo) } },
  };
}

async function replicate(db, remote, storeNo, direction) {
  const result = await db.replicate[direction](remote, replicationOptions(storeNo));
  if (result.errors?.length || result.doc_write_failures) throw new Error('Register sync failed. Retry on this device before opening another shift.');
}

async function mirrorSessionStatus(db, current) {
  if (!current.sessionId) return current;
  const session = await db.get(current.sessionId, { conflicts: true }).catch((error) => {
    if (error.status === 404) return null;
    throw error;
  });
  if (!session) return current;
  if (session._conflicts?.length) throw new Error('Register session has a sync conflict. Resolve it before continuing.');
  return {
    ...current, status: session.status, updatedAt: new Date().toISOString(),
    closingBalances: session.status === 'closed' ? session.countedBalances : current.closingBalances,
    closedAt: session.status === 'closed' ? session.closedAt : null,
  };
}

async function recoverRegisterControl(db, remote, storeNo) {
  let control = await readControl(remote, storeNo);
  const lock = control?.operationLock;
  if (!lock || lock.device !== deviceId(db) || activeTokens.has(lock.token)
    || (!lock.recoveryRequired && Date.now() - new Date(lock.startedAt).getTime() <= RECOVERY_DELAY_MS)) return control;
  activeTokens.add(lock.token);
  try {
    // Publish the original device's partial writes before another device can proceed.
    await replicate(db, remote, storeNo, 'to');
    await replicate(db, remote, storeNo, 'from');
    control = await mirrorSessionStatus(db, await readControl(remote, storeNo));
    if (control.operationLock?.token !== lock.token) throw new Error('Register recovery lock changed. Refresh before continuing.');
    const cleared = await remote.put({ ...control, operationLock: null });
    return { ...control, _rev: cleared.rev, operationLock: null };
  } finally { activeTokens.delete(lock.token); }
}

// A central CAS lease serializes register writes and closing/review across devices.
// An abandoned write can be recovered only by its originating local database.
async function runRegisterOperation(db, remote, { storeNo, sessionId, actorId, requireOwner = false, statuses = ['open'] }, operation) {
  let control = await recoverRegisterControl(db, remote, storeNo);
  const device = deviceId(db);
  if (control?.operationLock) throw new Error('The register is busy or needs recovery on the device that started the operation. Refresh and retry there.');
  if (!control) {
    const created = { _id: controlId(storeNo), type: 'register-control', state: 'Active', storeNo, status: 'closed' };
    const saved = await remote.put(created);
    control = { ...created, _rev: saved.rev };
  }
  if (!statuses.includes(control.status)) throw new Error(blocked(control.status) ? 'This shift is awaiting manager review or closing recovery. Register activity and the next shift are blocked.' : 'This is not an open central shift. Refresh before continuing.');
  if (sessionId && control.sessionId !== sessionId) throw new Error('The centrally active shift changed. Refresh before continuing.');
  if (requireOwner && control.cashier?.id !== actorId) throw new Error('This shift belongs to another cashier.');
  const token = crypto.randomUUID();
  const lock = { token, device, startedAt: new Date().toISOString() };
  const claimed = await remote.put({ ...control, operationLock: lock });
  control = { ...control, _rev: claimed.rev, operationLock: lock };
  activeTokens.add(token);
  let invoked = false;
  try {
    await replicate(db, remote, storeNo, 'from');
    // Never replace a submitted session with an arbitrary replication conflict winner.
    if (control.sessionId) {
      const session = await db.get(control.sessionId, { conflicts: true }).catch((error) => error.status === 404 ? null : Promise.reject(error));
      if (session?._conflicts?.length) throw new Error('Register session has a sync conflict. Resolve it before continuing.');
    }
    invoked = true;
    const result = await withRegisterWriteContext(db, operation, { sessionId: control.sessionId });
    await replicate(db, remote, storeNo, 'to');
    const next = await mirrorSessionStatus(db, control);
    try {
      await remote.put({ ...next, operationLock: null });
    } catch (putError) {
      if (putError?.status === 409) {
        throw new Error('Register operation lock changed. Retry on this device.');
      }
      throw putError;
    }
    return result;
  } catch (error) {
    // Keep the lock if writes may have happened. A same-device retry first syncs and recovers them.
    const current = await readControl(remote, storeNo).catch(() => null);
    if (current?.operationLock?.token === token) {
      await remote.put({ ...current, operationLock: invoked ? { ...lock, recoveryRequired: true } : null }).catch(() => null);
    }
    throw error;
  } finally {
    activeTokens.delete(token);
  }
}

module.exports = { blocked, readControl, recoverRegisterControl, runRegisterOperation };
