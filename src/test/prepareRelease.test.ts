import { describe, expect, it } from 'vitest';

// @ts-expect-error plain JavaScript build script without type declarations
import { addChangelogSection, bumpLevel, changelogSection, nextVersion } from '../../scripts/prepare-release.mjs';

describe('release version', () => {
  it.each([
    [['fix: a'], 'patch'],
    [['update readme wording'], 'patch'],
    [['fix: a', 'feat(ui): b'], 'minor'],
    [['feat: a', 'fix!: b'], 'major'],
    [['feat: a\n\nBREAKING CHANGE: settings renamed'], 'major'],
  ])('reads %j as %s', (messages, level) => {
    expect(bumpLevel(messages)).toBe(level);
  });

  it('raises the right part of the version', () => {
    expect(nextVersion('2.3.9', 'patch')).toBe('2.3.10');
    expect(nextVersion('2.3.9', 'minor')).toBe('2.4.0');
    expect(nextVersion('2.3.9', 'major')).toBe('3.0.0');
  });

  it('adds a changelog section and reads it back', () => {
    const updated = addChangelogSection('# Changelog\n\nIntro.\n\n## 2.0.0\n\n- old\n', '2.0.1', ['fix: one\n\nbody', 'two']);
    expect(changelogSection(updated, '2.0.1')).toBe('- fix: one\n- two');
    expect(changelogSection(updated, '2.0.0')).toBe('- old');
    expect(changelogSection(updated, '9.9.9')).toBe('');
  });
});
