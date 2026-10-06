import { describe, expect, it } from 'vitest';
import { baseBranchChoices } from './base-choices.ts';

describe('baseBranchChoices', () => {
  it('leads with the default branch, then the other locals alphabetically', () => {
    expect(
      baseBranchChoices({
        local: ['zeta', 'main', 'alpha'],
        remote: [],
        defaultBranch: 'main',
      }),
    ).toEqual(['main', 'alpha', 'zeta']);
  });

  it('appends remote branches that have no local counterpart', () => {
    expect(
      baseBranchChoices({
        local: ['main'],
        remote: [
          { display: 'origin/spike', bare: 'spike' },
          { display: 'origin/feature/x', bare: 'feature/x' },
        ],
        defaultBranch: 'main',
      }),
    ).toEqual(['main', 'origin/feature/x', 'origin/spike']);
  });

  it('drops a remote branch already checked out locally, keeping the local name', () => {
    expect(
      baseBranchChoices({
        local: ['main', 'spike'],
        remote: [
          { display: 'origin/main', bare: 'main' },
          { display: 'origin/spike', bare: 'spike' },
        ],
        defaultBranch: 'main',
      }),
    ).toEqual(['main', 'spike']);
  });

  it('keeps same-named branches from different remotes apart', () => {
    expect(
      baseBranchChoices({
        local: ['main'],
        remote: [
          { display: 'upstream/spike', bare: 'spike' },
          { display: 'origin/spike', bare: 'spike' },
        ],
        defaultBranch: 'main',
      }),
    ).toEqual(['main', 'origin/spike', 'upstream/spike']);
  });

  it('still offers the default branch when no ref matched it', () => {
    expect(baseBranchChoices({ local: [], remote: [], defaultBranch: 'main' })).toEqual(['main']);
  });

  it('never lists the default branch twice', () => {
    expect(
      baseBranchChoices({ local: ['main'], remote: [], defaultBranch: 'main' }),
    ).toEqual(['main']);
  });
});
