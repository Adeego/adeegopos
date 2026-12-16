const DEFAULT_PAGE_SIZE = 500;
const DEFAULT_LOCAL_PAGE_SIZE = 100000;
const DEFAULT_REMOTE_PAGE_SIZE = 2000;

function isRemoteDb(db) {
  return db?.adapter === 'http' || db?.adapter === 'https';
}

function isUsableBookmark(bookmark) {
  return Boolean(bookmark && bookmark !== 'nil');
}

async function findAll(db, query = {}, pageSize) {
  const effectivePageSize = pageSize || (isRemoteDb(db) ? DEFAULT_REMOTE_PAGE_SIZE : DEFAULT_LOCAL_PAGE_SIZE);
  const initialSkip = query.skip || 0;
  const initialBookmark = isUsableBookmark(query.bookmark) ? query.bookmark : undefined;
  const baseQuery = { ...query };
  delete baseQuery.limit;
  delete baseQuery.skip;
  delete baseQuery.bookmark;
  const docs = [];
  let bookmark = initialBookmark;
  let skip = initialSkip;
  let lastResult = {};

  do {
    const pageQuery = {
      ...baseQuery,
      limit: effectivePageSize,
    };

    if (bookmark) {
      pageQuery.bookmark = bookmark;
    } else if (skip > 0) {
      pageQuery.skip = skip;
    }

    lastResult = await db.find(pageQuery);

    const page = lastResult.docs || [];
    docs.push(...page);

    if (page.length < effectivePageSize) {
      break;
    }

    const nextBookmark = isUsableBookmark(lastResult.bookmark) ? lastResult.bookmark : undefined;
    if (nextBookmark && nextBookmark !== bookmark) {
      bookmark = nextBookmark;
    } else {
      bookmark = undefined;
      skip = initialSkip + docs.length;
    }
  } while (true);

  return { ...lastResult, docs };
}

module.exports = {
  DEFAULT_PAGE_SIZE,
  DEFAULT_LOCAL_PAGE_SIZE,
  DEFAULT_REMOTE_PAGE_SIZE,
  findAll,
};
