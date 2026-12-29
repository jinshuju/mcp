// The steps of .gitea/workflows/spec-sync.yml that write to the repository. The base branch is the job's
// GITHUB_REF_NAME, and GITEA_TOKEN the job token: nothing here relies on the events it raises, which start no workflow.
//
//   node scripts/spec-sync.mjs commit        after `npm run spec:update`: commits the sync and pushes it to
//                                            chore/sync-candidate for the checks. When it can go out with nobody
//                                            watching, the deploy's version bump is a second commit on top, so the
//                                            checks run on exactly what is deployed. Takes TITLE and REMOVALS from
//                                            sync-summary.mjs; outputs `sync` (the sync commit), `sha` (the commit to
//                                            check) and `unattended`, or nothing when openapi.yaml is unchanged
//   node scripts/spec-sync.mjs land          on `sha`, once it passed: fast-forwards the base branch to it
//   node scripts/spec-sync.mjs pull-request  on `sync`, when it did not land: opens the pull request for a person, or
//                                            refreshes the open one. Takes TITLE and BODY from sync-summary.mjs, and
//                                            UNATTENDED and CHECKS (the result of the checks)
import { appendFileSync } from 'node:fs';
import { commit, git, gitea, required } from './gitea.mjs';
import { nextDeploy, waitingForDeploy, writeVersion } from './version.mjs';

const CANDIDATE_BRANCH = 'chore/sync-candidate';
const SYNC_BRANCH = 'chore/sync-openapi';
const base = required('GITHUB_REF_NAME');
const g = gitea();

function commitSync() {
  if (!git(['status', '--porcelain']).trim()) {
    console.log('openapi.yaml is unchanged; nothing to sync.');
    return;
  }
  const waiting = waitingForDeploy();
  const removals = process.env.REMOVALS ?? '';
  const sync = commit(required('TITLE'));
  let sha = sync;
  // A deploy takes everything on the base branch with it, so anything else waiting for one is a person's call.
  const unattended = !waiting && !removals;
  if (unattended) {
    const { version, title } = nextDeploy();
    writeVersion(version);
    sha = commit(title);
    console.log(`Goes out as ${version} once the checks pass.`);
  } else {
    if (waiting) console.log(`Left for a person: ${base} has commits waiting for a deploy.\n${waiting}`);
    if (removals) console.log(`Left for a person: the sync removes ${removals}.`);
  }
  g.push(`${sha}:refs/heads/${CANDIDATE_BRANCH}`, { force: true });
  appendFileSync(required('GITHUB_OUTPUT'), `sync=${sync}\nsha=${sha}\nunattended=${unattended}\n`);
}

async function land() {
  const sha = git(['rev-parse', 'HEAD']).trim();
  // Not forced: when the base branch has moved on since the checks, Gitea refuses and nothing untested lands.
  g.push(`${sha}:refs/heads/${base}`);
  console.log(`Fast-forwarded ${base} to ${sha.slice(0, 7)}`);
  // It has landed, so a failure from here on must not keep the deploy from following.
  try {
    g.push(`:refs/heads/${CANDIDATE_BRANCH}`);
    // Left open by an earlier sync, whose changes this one includes.
    const closed = await g.closePullRequest({ branch: SYNC_BRANCH, base });
    if (closed) console.log(closed);
  } catch (error) {
    console.warn('Could not clean up after the sync:', error);
  }
}

async function pullRequest() {
  const run = `${required('GITHUB_SERVER_URL')}/${g.repo}/actions/runs/${required('GITHUB_RUN_ID')}`;
  const checks = required('CHECKS');
  const passed = checks === 'success';
  const waiting = waitingForDeploy('HEAD^');
  const notes = [`This pull request runs no CI of its own. Its checks ran in ${run}: **${checks}**.`];
  if (waiting)
    notes.push(`**Not merged automatically**, because ${base} has commits waiting for a deploy:\n\n${waiting}`);
  if (passed && process.env.UNATTENDED === 'true') {
    notes.push(`**Not merged automatically**: that failed, most likely because ${base} has moved on since the checks.`);
  }
  console.log(
    await g.upsertPullRequest({
      branch: SYNC_BRANCH,
      base,
      title: required('TITLE'),
      body: `${notes.join('\n\n')}\n\n${process.env.BODY ?? ''}`,
      labels: ['openapi-sync', 'skip-code-review']
    })
  );
}

const mode = process.argv[2];
if (mode === 'commit') commitSync();
else if (mode === 'land') await land();
else if (mode === 'pull-request') await pullRequest();
else throw new Error('Usage: node scripts/spec-sync.mjs commit|land|pull-request');
