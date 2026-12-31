// Agiteq ProjectPulse GitHub and Jira sync processor.
//
// Triggered by SQS (the live queue and the backfill queue). Each record is
// one message in the format src/contract.js checks. The processor is the
// only part of the GitHub sync that writes to the ProjectPulse database, and
// it runs inside the database's VPC with no internet access.
//
// Failures are reported per message (ReportBatchItemFailures), so one bad
// message doesn't retry the other nine. A message that fails its retries
// moves to the queue's dead-letter queue for a look and a replay.
const { parseMessage, InvalidMessageError } = require('./contract');
const { withTransaction, setContext } = require('./db');
const { findInstallation, findRepo } = require('./tenant');
const { writePullRequest } = require('./prWriter');
const { handleInstallationMessage } = require('./installations');
const { handleJiraMessage } = require('./jira');
const { JIRA_TYPES } = require('./contract');
const logger = require('./logger');

async function handlePullRequestMessage(message, { transaction = withTransaction } = {}) {
  // One transaction; the row-level security context narrows as we learn
  // more: none, then the company, then the company and the project.
  return transaction({}, async client => {
    // 1. Which company: from the linked installation only.
    const { tenant, reason } = await findInstallation(client, message.installationId);
    if (!tenant) return { outcome: 'ignored', reason };

    // 2. Which project: the repo connected under that company.
    await setContext(client, { company_id: tenant.companyId });
    const found = await findRepo(client, message.installationId, message.repository.id);
    if (!found.repo) return { outcome: 'ignored', reason: found.reason };
    const { repo } = found;

    // 3. Write under the company's and the project's context.
    await setContext(client, { project_id: repo.projectId });
    const result = await writePullRequest(client, { repo, message });
    if (result.skipped) return { outcome: 'skipped', reason: result.skipped };
    const out = { outcome: result.inserted ? 'inserted' : 'updated', rows: result.written.length };
    if (result.jira) out.jiraKey = result.jira.key;
    return out;
  });
}

async function processRecord(record, deps = {}) {
  const message = parseMessage(record.body);
  const meta = {
    messageId: record.messageId,
    type: message.type,
    source: message.source,
    deliveryId: message.deliveryId,
    installationId: message.installationId,
  };
  let result;
  if (message.type === 'pull_request') result = await handlePullRequestMessage(message, deps);
  else if (JIRA_TYPES.has(message.type)) result = await handleJiraMessage(message, deps);
  else result = await handleInstallationMessage(message, deps);
  logger.info('message_processed', { ...meta, ...result });
  return result;
}

exports.handler = async (event, _context, deps = {}) => {
  const batchItemFailures = [];
  for (const record of event.Records || []) {
    try {
      await processRecord(record, deps);
    } catch (err) {
      // An invalid message fails too: after its retries it lands in the
      // dead-letter queue, where it can be looked at, instead of vanishing.
      const level = err instanceof InvalidMessageError ? 'warn' : 'error';
      logger[level]('message_failed', {
        messageId: record.messageId,
        error: err instanceof InvalidMessageError ? err.reason : err.message,
        code: err.code,
      });
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }
  }
  return { batchItemFailures };
};

exports.processRecord = processRecord;
exports.handlePullRequestMessage = handlePullRequestMessage;
