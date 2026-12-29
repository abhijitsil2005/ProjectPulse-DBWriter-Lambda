const { extractJiraKey } = require('../src/jiraMapping');

test('finds the key in the title first, then the branch, then the body', () => {
  expect(extractJiraKey({ title: 'PAY-12 fix totals', branch: 'feature/PAY-99', body: 'PAY-7' })).toEqual({ key: 'PAY-12', source: 'title' });
  expect(extractJiraKey({ title: 'fix totals', branch: 'feature/PAY-99', body: 'PAY-7' })).toEqual({ key: 'PAY-99', source: 'branch' });
  expect(extractJiraKey({ title: 'fix totals', branch: 'main', body: 'Closes PAY-7' })).toEqual({ key: 'PAY-7', source: 'body' });
});

test('keeps only keys from the allowed Jira projects', () => {
  expect(extractJiraKey({ title: 'Upgrade UTF-8 handling for PAY-3', allowedProjectKeys: ['pay'] })).toEqual({ key: 'PAY-3', source: 'title' });
  expect(extractJiraKey({ title: 'Upgrade UTF-8 handling', allowedProjectKeys: ['PAY'] })).toBeNull();
});

test('uses a custom pattern and upper-cases what it finds', () => {
  expect(extractJiraKey({ title: 'see ops_44', pattern: '\\bops_\\d+\\b', allowedProjectKeys: [] })).toEqual({ key: 'OPS_44', source: 'title' });
});

test('only scans the first 500 characters of each field', () => {
  const body = `${'x'.repeat(600)} PAY-1`;
  expect(extractJiraKey({ body, allowedProjectKeys: ['PAY'] })).toBeNull();
});
