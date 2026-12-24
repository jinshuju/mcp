// Merges the pull requests a spec sync goes through with nobody watching. The last two jobs of .gitea/workflows/ci.yml
// run it, each once every job it needs has passed:
//   node scripts/auto-merge.mjs sync     the spec-sync pull request, after its tests
//   node scripts/auto-merge.mjs deploy   the deploy pull request, after main's tests and evals; only when every commit
//                                        waiting for a deploy is a spec sync, otherwise a person merges it
//
// HEAD must be the commit that was tested. Both merges are fast-forward only and name the head they expect, so when
// main or the pull request has moved on since, Gitea refuses and nothing untested lands.
//
// GITEA_TOKEN is the bot's, not the job token: Gitea starts no workflow for what its own actions user does, so a merge
// with the job token would run neither CI nor deploy.yml.
import { git, gitea } from './gitea.mjs';

const BASE = 'main';
const VERSION_FILE = 'src/version.ts';
const g = gitea();
const lines = (args) => git(args).split('\n').filter(Boolean);
const head = git(['rev-parse', 'HEAD']).trim();

/** Whether open-sync-pr.mjs made the commit and it carries nothing but the spec and what is generated from it. */
function isSync(sha) {
  const author = git(['show', '--no-patch', '--format=%an', sha]).trim();
  const files = lines(['diff-tree', '-r', '--no-commit-id', '--name-only', sha]);
  return (
    author === 'gitea-actions[bot]' && files.every((f) => f === 'spec/openapi.yaml' || f.startsWith('src/generated/'))
  );
}

async function merge(branch, sha) {
  const pr = await g.openPullRequest(BASE, branch);
  if (!pr) throw new Error(`No pull request is open from ${branch} into ${BASE}`);
  try {
    await g.mergePullRequest(pr.number, sha);
  } catch (cause) {
    // Gitea says 409 when the head is another commit, but only an empty 500 when main cannot fast-forward to it.
    throw new Error(`${pr.html_url} is not merged; most likely it or ${BASE} has moved on since the tests`, { cause });
  }
  console.log(`Merged ${pr.html_url} at ${sha.slice(0, 7)}`);
}

async function deploy() {
  const since = git(['log', '--first-parent', '-1', '--format=%H', '--', VERSION_FILE]).trim();
  const waiting = lines(['rev-list', `${since}..HEAD`]);
  if (!waiting.length) {
    console.log('Nothing is waiting for a deploy.');
    return;
  }
  const others = waiting.filter((sha) => !isSync(sha));
  if (others.length) {
    console.log('Left for a person to deploy: these commits are not spec syncs.');
    for (const sha of others) console.log(git(['show', '--no-patch', '--format=* %h %an: %s', sha]).trim());
    return;
  }
  // The deploy pull request has no CI of its own, so it has to be the tested commit plus the version.
  const branch = 'chore/deploy';
  g.fetchRef(`refs/heads/${branch}`);
  const sha = git(['rev-parse', 'FETCH_HEAD']).trim();
  const files = lines(['diff', '--name-only', head, sha]);
  if (git(['rev-parse', `${sha}^`]).trim() !== head || files.join() !== VERSION_FILE) {
    throw new Error(`${branch} is not ${head.slice(0, 7)} plus a new version: main has moved on since these tests`);
  }
  await merge(branch, sha);
}

const mode = process.argv[2];
if (mode === 'sync') await merge('chore/sync-openapi', head);
else if (mode === 'deploy') await deploy();
else throw new Error('Usage: node scripts/auto-merge.mjs sync|deploy');
