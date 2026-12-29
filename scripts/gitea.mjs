// What the workflow scripts share about Gitea: the job's token, server and repository, its API, pushing with the
// token, and rebuilding a branch from the checkout to open or refresh its pull request (the spec-sync, release and
// deploy pull requests), or merging or closing it.
import { execFileSync } from 'node:child_process';

/** Runs git and returns its output; stderr goes to the job log. */
export const git = (args, options = {}) =>
  execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], ...options });

export function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

/** The job's view of Gitea, from GITEA_TOKEN, GITHUB_SERVER_URL and GITHUB_REPOSITORY. */
export function gitea() {
  const token = required('GITEA_TOKEN');
  const server = required('GITHUB_SERVER_URL').replace(/\/$/, '');
  const repo = required('GITHUB_REPOSITORY');
  const remote = `${server}/${repo}.git`;
  // The token travels in a header, as builtin:checkout sends it, and stays off the command line. builtin:checkout leaves
  // the job token's header in the git config, scoped to the server, and git prefers that to an unscoped one: hence the
  // scope of this repository, and the empty value first, which drops the headers collected so far.
  const authEnv = {
    ...process.env,
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: `http.${remote}.extraHeader`,
    GIT_CONFIG_VALUE_0: '',
    GIT_CONFIG_KEY_1: `http.${remote}.extraHeader`,
    GIT_CONFIG_VALUE_1: `Authorization: Basic ${Buffer.from(`token:${token}`).toString('base64')}`
  };

  /** Calls the API; a GET that finds nothing resolves to undefined, and so does an answer without a body. */
  async function api(method, path, data) {
    const res = await fetch(`${server}/api/v1${path}`, {
      method,
      headers: { Authorization: `token ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      ...(data === undefined ? {} : { body: JSON.stringify(data) })
    });
    if (res.status === 404 && method === 'GET') return undefined;
    if (!res.ok) throw new Error(`${method} ${path} answered ${res.status}: ${await res.text()}`);
    const text = await res.text();
    return text ? JSON.parse(text) : undefined;
  }

  const push = (refspec, { force = false } = {}) =>
    git(['push', ...(force ? ['--force'] : []), remote, refspec], { env: authEnv });
  const fetchRef = (refspec) => git(['fetch', '--no-tags', remote, refspec], { env: authEnv });

  /** The label's id, creating the label when the repository lacks it; pull requests take labels by id. */
  async function labelId(name) {
    const labels = (await api('GET', `/repos/${repo}/labels?limit=100`)) ?? [];
    const label =
      labels.find((l) => l.name === name) ?? (await api('POST', `/repos/${repo}/labels`, { name, color: '#0e8a16' }));
    return label.id;
  }

  /**
   * The open pull request from this repository's `head` into `base`. Not GET /pulls/{base}/{head}: that also answers
   * with one already merged, which was then refreshed instead of a new one being opened.
   */
  async function openPullRequest(base, head) {
    for (let page = 1; ; page++) {
      const pulls = (await api('GET', `/repos/${repo}/pulls?state=open&page=${page}`)) ?? [];
      const pr = pulls.find((p) => p.base.ref === base && p.head.ref === head && p.head.repo_id === p.base.repo_id);
      if (pr || pulls.length === 0) return pr;
    }
  }

  /**
   * Commits the working tree on `branch`, rebuilt from HEAD so it carries exactly this diff, force-pushes it and opens
   * the pull request against `base`, or refreshes the title and body of the one already open for the branch.
   */
  async function upsertPullRequest({ branch, base, title, body, labels = [] }) {
    git(['config', 'user.name', 'gitea-actions[bot]']);
    git(['config', 'user.email', `gitea-actions[bot]@noreply.${new URL(server).host}`]);
    git(['checkout', '--quiet', '-B', branch]);
    git(['add', '--all']);
    git(['commit', '--quiet', '--message', title]);
    push(`HEAD:refs/heads/${branch}`, { force: true });
    const open = await openPullRequest(base, branch);
    if (open) {
      await api('PATCH', `/repos/${repo}/pulls/${open.number}`, { title, body });
      return `Updated ${open.html_url}`;
    }
    const ids = [];
    for (const name of labels) ids.push(await labelId(name));
    const pr = await api('POST', `/repos/${repo}/pulls`, { head: branch, base, title, body, labels: ids });
    return `Opened ${pr.html_url}`;
  }

  /** Merges the pull request, only while `sha` is its head and the base branch can fast-forward to it. */
  const mergePullRequest = (number, sha) =>
    api('POST', `/repos/${repo}/pulls/${number}/merge`, {
      do: 'fast-forward-only',
      head_commit_id: sha,
      delete_branch_after_merge: true
    });

  /** Closes the pull request open from `branch` into `base`, when there is one. */
  async function closePullRequest({ branch, base }) {
    const open = await openPullRequest(base, branch);
    if (!open) return undefined;
    await api('PATCH', `/repos/${repo}/pulls/${open.number}`, { state: 'closed' });
    return `Closed ${open.html_url}`;
  }

  return { repo, api, push, fetchRef, openPullRequest, upsertPullRequest, mergePullRequest, closePullRequest };
}
