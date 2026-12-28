const { parseMessage, InvalidMessageError } = require('../src/contract');
const { prMessage } = require('./helpers');

describe('parseMessage', () => {
  test('accepts a pull request message and keeps only known fields', () => {
    const msg = prMessage();
    msg.pullRequest.secret = 'x';
    msg.token = 'ghs_should_not_survive';
    const out = parseMessage(JSON.stringify(msg));
    expect(out.type).toBe('pull_request');
    expect(out.pullRequest.number).toBe(42);
    expect(out.pullRequest.secret).toBeUndefined();
    expect(out.token).toBeUndefined();
  });

  test('cuts an over-long body instead of failing', () => {
    const msg = prMessage();
    msg.pullRequest.body = 'a'.repeat(70000);
    expect(parseMessage(msg).pullRequest.body).toHaveLength(65536);
  });

  test.each([
    ['not JSON', '{nope'],
    ['wrong version', { ...prMessage(), version: 2 }],
    ['unknown type', { ...prMessage(), type: 'push' }],
    ['unknown source', { ...prMessage(), source: 'someone' }],
    ['installation id not a number', { ...prMessage(), installationId: '77' }],
    ['bad repo name', { ...prMessage(), repository: { id: 1, fullName: '../etc' } }],
    ['missing updatedAt', (() => { const m = prMessage(); m.pullRequest.updatedAt = null; return m; })()],
    ['bad state', (() => { const m = prMessage(); m.pullRequest.state = 'merged'; return m; })()],
    ['link to another site', (() => { const m = prMessage(); m.pullRequest.htmlUrl = 'https://evil.example/pull/1'; return m; })()],
    ['bad login', (() => { const m = prMessage(); m.pullRequest.author = 'a b'; return m; })()],
  ])('rejects %s', (_name, body) => {
    expect(() => parseMessage(typeof body === 'string' ? body : JSON.stringify(body))).toThrow(InvalidMessageError);
  });

  test('accepts a review and lower-cases its state', () => {
    const out = parseMessage({ ...prMessage(), review: { reviewer: 'rev2', state: 'APPROVED', submittedAt: '2026-12-03T09:00:00Z' } });
    expect(out.review).toEqual({ reviewer: 'rev2', state: 'approved', submittedAt: '2026-12-03T09:00:00Z' });
  });

  test('accepts installation and installation_repositories messages', () => {
    expect(parseMessage({ version: 1, type: 'installation', source: 'webhook', installationId: 7, action: 'deleted' }).action).toBe('deleted');
    const repos = parseMessage({
      version: 1, type: 'installation_repositories', source: 'webhook', installationId: 7,
      added: [{ id: 1, fullName: 'a/b' }], removed: [{ id: 2, fullName: 'a/c' }],
    });
    expect(repos.added).toEqual([{ id: 1, fullName: 'a/b' }]);
    expect(repos.removed).toEqual([{ id: 2, fullName: 'a/c' }]);
  });
});
