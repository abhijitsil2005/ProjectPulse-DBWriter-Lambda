// A fake pg client: records every query and answers from `responder`.
function fakeClient(responder = () => ({ rows: [], rowCount: 0 })) {
  const calls = [];
  return {
    calls,
    async query(text, values) {
      const sql = String(text).replace(/\s+/g, ' ').trim();
      calls.push({ sql, values });
      const out = await responder(sql, values);
      return out || { rows: [], rowCount: 0 };
    },
  };
}

// Runs fn with the fake client, recording the context it was given, the
// way db.withTransaction would.
function fakeTransaction(client) {
  const contexts = [];
  const transaction = async (context, fn) => {
    contexts.push(context);
    return fn(client);
  };
  return { transaction, contexts };
}

function prMessage(overrides = {}) {
  return {
    version: 1,
    type: 'pull_request',
    source: 'webhook',
    deliveryId: 'd-1',
    installationId: 77,
    repository: { id: 555, fullName: 'acme-org/web' },
    pullRequest: {
      id: 9001,
      number: 42,
      title: 'Add login',
      body: 'Adds login',
      state: 'open',
      draft: false,
      merged: false,
      createdAt: '2026-12-01T10:00:00Z',
      updatedAt: '2026-12-02T10:00:00Z',
      mergedAt: null,
      closedAt: null,
      headRef: 'feature/login',
      baseRef: 'main',
      headSha: 'abc123',
      htmlUrl: 'https://github.com/acme-org/web/pull/42',
      author: 'dev1',
      labels: ['feature'],
      requestedReviewers: ['rev1'],
    },
    ...overrides,
  };
}

module.exports = { fakeClient, fakeTransaction, prMessage };
