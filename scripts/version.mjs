// The version in src/version.ts, which names what is deployed, and what a branch has beyond its last deploy. Shared by
// release.mjs and spec-sync.mjs.
import { readFileSync, writeFileSync } from 'node:fs';
import { git } from './gitea.mjs';

export const VERSION_FILE = 'src/version.ts';
// The string on the line marked `// x-release-version`.
const VERSION_IN_FILE = /'([^']*)'(?=.*\/\/ x-release-version)/;

export const deployedVersion = () => readFileSync(VERSION_FILE, 'utf8').match(VERSION_IN_FILE)[1];

export const writeVersion = (version) =>
  writeFileSync(VERSION_FILE, readFileSync(VERSION_FILE, 'utf8').replace(VERSION_IN_FILE, `'${version}'`));

/** The version the next deploy gets, one patch further, and the title of its commit. */
export function nextDeploy() {
  const [major, minor, patch] = deployedVersion().split('.').map(Number);
  const version = `${major}.${minor}.${patch + 1}`;
  return { version, title: `chore(main): deploy ${version}` };
}

/** The commits up to `ref` since the version last changed, as a list with one line each; empty when `ref` is deployed. */
export function waitingForDeploy(ref = 'HEAD') {
  // Along the first parent: a merge commit is where main saw the file change, whichever side wrote it.
  const since = git(['log', '--first-parent', '-1', '--format=%H', ref, '--', VERSION_FILE]).trim();
  return git(['log', '--no-merges', '--format=* %s (%h)', `${since}..${ref}`]).trim();
}
