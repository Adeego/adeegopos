const { AsyncLocalStorage } = require('async_hooks');

const runners = new WeakMap();
const context = new AsyncLocalStorage();

function setRegisterWriteRunner(db, runner) { runners.set(db, runner); }
function hasRegisterWriteRunner(db) { return runners.has(db); }
function getActiveRegisterContext(db) {
  const store = context.getStore();
  if (!store) return null;
  if (store === db) return { db, sessionId: null };
  if (store.db === db) return store;
  return null;
}
function getActiveRegisterSessionId(db) {
  return getActiveRegisterContext(db)?.sessionId || null;
}
function withRegisterWriteContext(db, operation, meta = {}) {
  const existing = getActiveRegisterContext(db);
  return context.run({ db, sessionId: meta.sessionId || existing?.sessionId || null }, operation);
}
async function runRegisterWrite(db, storeNo, operation) {
  const runner = runners.get(db);
  if (!runner || getActiveRegisterContext(db)) return operation();
  return runner({ storeNo, statuses: ['open'] }, () => withRegisterWriteContext(db, operation));
}
async function runAccountRegisterWrite(db, storeNo, accountIds, operation) {
  if (!runners.has(db) || getActiveRegisterContext(db)) return operation();
  for (const id of accountIds.filter(Boolean)) {
    const account = await db.get(id);
    if (account.accountType === 'Cashier') return runRegisterWrite(db, storeNo, operation);
  }
  return operation();
}

module.exports = {
  setRegisterWriteRunner,
  hasRegisterWriteRunner,
  getActiveRegisterSessionId,
  withRegisterWriteContext,
  runRegisterWrite,
  runAccountRegisterWrite,
};
