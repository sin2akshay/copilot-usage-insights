// Decides the next release. Run by .github/workflows/release-vsix.yml on every push to main.
//
// - If package.json has a version with no tag yet, that version is released as it is.
// - Otherwise the version is raised from the commit messages since the last tag:
//   "feat!:" or "BREAKING CHANGE" -> major, "feat:" -> minor, anything else -> patch.
// - If there are no commits since the tag, nothing is released.
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function bumpLevel(messages) {
  if (messages.some(m => /^\w+(\([^)]*\))?!:/.test(m) || /^BREAKING[ -]CHANGE:/m.test(m))) { return 'major'; }
  if (messages.some(m => /^feat(\([^)]*\))?:/.test(m))) { return 'minor'; }
  return 'patch';
}

export function nextVersion(version, level) {
  const [major, minor, patch] = version.split('.').map(Number);
  if (level === 'major') { return `${major + 1}.0.0`; }
  if (level === 'minor') { return `${major}.${minor + 1}.0`; }
  return `${major}.${minor}.${patch + 1}`;
}

/** The text under "## <version>", without the heading. Empty when there is no such section. */
export function changelogSection(changelog, version) {
  const lines = changelog.split(/\r?\n/);
  const start = lines.findIndex(line => line.trim() === `## ${version}`);
  if (start === -1) { return ''; }
  const end = lines.findIndex((line, index) => index > start && line.startsWith('## '));
  return lines.slice(start + 1, end === -1 ? undefined : end).join('\n').trim();
}

export function addChangelogSection(changelog, version, messages) {
  const items = messages.map(m => `- ${m.split('\n')[0].trim()}`).join('\n');
  const section = `## ${version}\n\n${items}\n\n`;
  const first = changelog.search(/^## /m);
  return first === -1 ? `${changelog.trimEnd()}\n\n${section}` : changelog.slice(0, first) + section + changelog.slice(first);
}

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8' }).trim();
}

function setOutput(name, value) {
  console.log(`${name}=${value}`);
  if (process.env.GITHUB_OUTPUT) { appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`); }
}

function main() {
  let { version } = JSON.parse(readFileSync('package.json', 'utf8'));
  let changelog = readFileSync('CHANGELOG.md', 'utf8');
  let bumped = false;

  if (git('tag', '--list', `v${version}`)) {
    const messages = git('log', '--no-merges', '--format=%B%x00', `v${version}..HEAD`)
      .split('\0').map(m => m.trim()).filter(Boolean);
    if (messages.length === 0) {
      setOutput('release', 'false');
      return;
    }

    version = nextVersion(version, bumpLevel(messages));
    if (git('tag', '--list', `v${version}`)) { throw new Error(`Tag v${version} already exists`); }
    execFileSync('npm', ['version', version, '--no-git-tag-version'], { stdio: 'inherit' });
    if (!changelogSection(changelog, version)) {
      changelog = addChangelogSection(changelog, version, messages);
      writeFileSync('CHANGELOG.md', changelog);
    }
    bumped = true;
  }

  writeFileSync('release-notes.md', `${changelogSection(changelog, version) || `Release ${version}`}\n`);
  setOutput('release', 'true');
  setOutput('bumped', String(bumped));
  setOutput('version', version);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) { main(); }
