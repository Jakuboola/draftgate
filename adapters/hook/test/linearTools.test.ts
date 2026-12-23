/**
 * Every shape of call Linear's one-tool-per-action connector takes (`UpdateIssue`, `PostComment`),
 * through the real hook and the real CLI, against the default map alone. The `auto-approve` surface
 * stands in for the window, so an answer says which of three things happened: the call was
 * `reviewed`, it carried no message and went through (`allowed`), or the gate asked.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HOOK = fileURLToPath(new URL('../src/main.ts', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'draftgate-linear-tools-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const noncePath = join(root, 'nonce');
const nonce = randomUUID();
writeFileSync(noncePath, nonce);
for (const d of ['home', 'cc', 'dg']) mkdirSync(join(root, d));

interface Answer {
  permissionDecision: string;
  permissionDecisionReason?: string;
  additionalContext?: string;
  updatedInput?: Record<string, unknown>;
}

function hook(tool: string, toolInput: Record<string, unknown>): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const child = spawn('bun', [HOOK], {
      env: {
        ...process.env,
        HOME: join(root, 'home'),
        CLAUDE_CONFIG_DIR: join(root, 'cc'),
        DRAFTGATE_HOME: join(root, 'dg'),
        DRAFTGATE_AUDIT_LOG: join(root, 'audit.jsonl'),
        DRAFTGATE_HOOK_SURFACE: 'auto-approve',
        DRAFTGATE_HOOK_SURFACE_NONCE: nonce,
        DRAFTGATE_HOOK_SURFACE_NONCE_FILE: noncePath,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 30_000,
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', reject);
    child.on('close', () => {
      try {
        resolve(JSON.parse(out).hookSpecificOutput);
      } catch {
        reject(new Error(`no answer from the hook: ${out}${err}`));
      }
    });
    child.stdin.end(JSON.stringify({ tool_name: tool, tool_input: toolInput, cwd: root }));
  });
}

type Outcome = 'reviewed' | 'allowed' | 'ask';

function outcomeOf(a: Answer): Outcome {
  if (a.permissionDecision === 'ask') return 'ask';
  expect(a.permissionDecision).toBe('allow');
  if (a.additionalContext?.includes('"auto-approve" surface')) return 'reviewed';
  // The no-message hatch and no other: the schema-drift one says the schema changed.
  expect(a.permissionDecisionReason).toContain('nothing to review');
  return 'allowed';
}

const ID = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const issue = { id: ID };
const DIFF = '@@\n The rollout\n-is on Tuesday.\n+is on Thursday.';

const CASES: [tool: string, name: string, input: Record<string, unknown>, expected: Outcome][] = [
  // An update with no text: every routing field the schema has, in the shapes that hold a space.
  ['UpdateIssue', 'a state', { issue, state: { name: 'Done' } }, 'allowed'],
  ['UpdateIssue', 'a state whose name has a space', { issue, state: { name: 'In Progress' } }, 'allowed'],
  ['UpdateIssue', 'a priority whose name has a space', { issue, priority: { type: 'No priority' } }, 'allowed'],
  [
    'UpdateIssue', 'a label whose name has a space',
    { issue, labels: [{ type: 'add', labels: [{ name: 'good first issue' }] }] }, 'allowed',
  ],
  ['UpdateIssue', 'a cleared assignee', { issue, assignee: null }, 'allowed'],
  [
    'UpdateIssue', 'every other routing field',
    {
      issue, team: { key: 'HELP' }, delegate: { id: ID }, project: { id: ID }, estimate: { size: 'XL' },
      cycle: { type: 'next' }, milestone: null, parent: { id: ID }, dueDate: { date: '2030-01-02' },
      issueRelations: [{ isBlocking: ID }], template: { id: ID }, releases: [{ type: 'add', ids: [ID] }],
      subscribers: [{ type: 'add', ids: [ID] }], sharedWith: [{ type: 'remove', ids: [ID] }],
      links: [{ url: 'https://example.com', title: 'The rollout plan' }], shouldSyncSlackThread: false,
      shouldUnsyncSlackThread: false, slaBreachDate: { dateTime: '2030-01-02 09:00' }, slaType: 'all',
      snoozedUntil: { next: 'monday' },
    },
    'allowed',
  ],
  // Text, wherever the schema puts it.
  ['UpdateIssue', 'a title', { issue, title: 'Rollout plan' }, 'reviewed'],
  ['UpdateIssue', 'a one-word title', { issue, title: 'Rollout' }, 'reviewed'],
  ['UpdateIssue', 'a title beside a state', { issue, title: 'Rollout', state: { name: 'In Progress' } }, 'reviewed'],
  ['UpdateIssue', 'a whole description', { issue, description: 'Ship on **Monday**.' }, 'reviewed'],
  ['UpdateIssue', 'a one-word description', { issue, description: 'Done' }, 'reviewed'],
  ['UpdateIssue', 'a diff', { issue, description: [{ type: 'patch', value: DIFF }] }, 'reviewed'],
  ['UpdateIssue', 'a whole text as an edit', { issue, description: [{ type: 'replace', value: 'New.' }] }, 'reviewed'],
  [
    'UpdateIssue', 'a title, a state and two edits',
    {
      issue, title: 'Rollout', state: { name: 'In Progress' },
      description: [{ type: 'replace', value: 'New.' }, { type: 'patch', value: DIFF }],
    },
    'reviewed',
  ],
  // What no reviewer could be shown asks, `bodyOptional` or not.
  ['UpdateIssue', 'an edit of an unknown kind', { issue, description: [{ type: 'append', value: 'x' }] }, 'ask'],
  ['UpdateIssue', 'an edit with an unknown key', { issue, description: [{ type: 'replace', value: 'x', at: 1 }] }, 'ask'],
  ['UpdateIssue', 'an empty list of edits', { issue, description: [] }, 'ask'],
  ['UpdateIssue', 'a description that is neither', { issue, description: { value: 'x' } }, 'ask'],
  ['UpdateIssue', 'a null description alone', { issue, description: null }, 'ask'],
  ['UpdateIssue', 'text nested in a field nobody named', { issue, note: { text: 'please read this' } }, 'ask'],

  ['CreateIssue', 'a title alone', { title: 'Rollout', team: { key: 'HELP' }, state: { name: 'In Progress' } }, 'reviewed'],
  ['CreateIssue', 'a title and a null description', { title: 'Rollout', description: null }, 'reviewed'],
  ['CreateIssue', 'a title and a description', { title: 'Rollout', description: 'Ship it.' }, 'reviewed'],

  ['PostComment', 'on an issue', { body: 'Shipped.', target: { type: 'Issue', id: ID } }, 'reviewed'],
  [
    'PostComment', 'anchored to text',
    { body: 'Shipped.', target: { type: 'Document', id: ID, anchor: { text: 'the rollout plan' } } }, 'reviewed',
  ],
  ['EditComment', 'a body', { comment: { id: ID }, body: 'Shipped.' }, 'reviewed'],
  ['EditPullRequestComment', 'a body', { comment: { id: ID }, body: 'Shipped.' }, 'reviewed'],

  ['CreateProjectUpdate', 'a body', { projectId: ID, health: 'onTrack', body: 'On track.' }, 'reviewed'],
  ['UpdateProjectUpdate', 'a body', { id: ID, body: 'On track.' }, 'reviewed'],
  ['UpdateProjectUpdate', 'a health alone', { id: ID, health: 'atRisk' }, 'allowed'],
  ['CreateInitiativeUpdate', 'a body', { initiativeId: ID, body: 'On track.' }, 'reviewed'],
  ['UpdateInitiativeUpdate', 'a body', { id: ID, body: 'On track.' }, 'reviewed'],
  ['UpdateInitiativeUpdate', 'a health alone', { id: ID, health: 'atRisk' }, 'allowed'],

  ['CreateCustomerRequest', 'a body', { attachedTo: { type: 'Issue', id: ID }, body: 'They need SSO.' }, 'reviewed'],
  ['CreateCustomerRequest', 'no body', { attachedTo: { type: 'Issue', id: ID }, customer: { id: ID } }, 'allowed'],
  ['UpdateCustomerRequest', 'a body', { id: ID, body: 'They need SSO.' }, 'reviewed'],
  ['UpdateCustomerRequest', 'a priority alone', { id: ID, priority: 1 }, 'allowed'],
];

describe("Linear's one-tool-per-action connector, on the default map", () => {
  for (const [tool, name, input, expected] of CASES) {
    test.concurrent(
      `${tool}, ${name}: ${expected}`,
      async () => {
        const answer = await hook(`mcp__claude_ai_Linear__${tool}`, input);
        expect(outcomeOf(answer)).toBe(expected);
        // An approval with nothing edited sends the call exactly as the agent wrote it.
        if (expected !== 'ask') expect(answer.updatedInput ?? input).toEqual(input);
      },
      60_000
    );
  }

  test('the same tool under a server nobody named still asks on a call with no message', async () => {
    const answer = await hook('mcp__some-linear__UpdateIssue', { issue, state: { name: 'Done' } });
    expect(outcomeOf(answer)).toBe('ask');
  }, 60_000);
});
