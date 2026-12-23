import { describe, expect, it } from 'vitest';
import type { ApprovalReasonCode } from './approvalReasons';
import { boundApiMerge, ghApiMethod } from './ghApi';
import { shellFloorReasons } from './hardFloor';
import { shellWords } from './shellText';
import { consentTargets, floorCover, type FloorCoverInput } from './statedConsent';

const floorCodes = (command: string): ApprovalReasonCode[] =>
  shellFloorReasons({ commands: [{ words: command }], envFiles: [], outbound: [], writes: [] }).map(([code]) => code);

const MERGE = 'repos/acme/app/pulls/12/merge';
const API_MERGE = `gh api -X PUT ${MERGE}`;

describe('gh api floor items', () => {
  it.each([
    API_MERGE,
    `gh api -XPUT ${MERGE}`,
    `gh api -X=PUT ${MERGE}`,
    `gh api -iXPUT ${MERGE}`,
    `gh api --method PUT ${MERGE}`,
    `gh api --method=PUT ${MERGE}`,
    `gh api ${MERGE} -X put`,
    `gh api -X GET -X PUT ${MERGE}`,
    `gh api -X POST ${MERGE}`,
    `gh api -X $METHOD ${MERGE}`,
    `gh api ${MERGE} -f merge_method=squash`,
    `gh api ${MERGE} -fmerge_method=squash`,
    `gh api ${MERGE} -F sha=abc`,
    `gh api ${MERGE} --field merge_method=squash`,
    `gh api ${MERGE} --field=merge_method=squash`,
    `gh api ${MERGE} --raw-field merge_method=squash`,
    `gh api ${MERGE} --raw-field=merge_method=squash`,
    `gh api ${MERGE} --input body.json`,
    `gh api ${MERGE} --input=-`,
    `gh api -X PUT /${MERGE}`,
    `gh api -X PUT https://api.github.com/${MERGE}`,
    `gh api -X PUT https://ghe.example.com/api/v3/${MERGE}`,
    `gh api -X PUT "${MERGE}?merge_method=squash"`,
    'gh api -X PUT repos/{owner}/{repo}/pulls/12/merge',
    'gh api -X PUT repos/$REPO/pulls/$n/merge',
    'gh api -X PUT repositories/1/pulls/12/merge',
    'gh api -X PUT repos/acme/app/pulls/12/%6Derge',
    `gh api -H "Accept: application/vnd.github+json" -X PUT ${MERGE}`,
    'gh api repos/acme/app/merges -f base=main -f head=topic',
    `gh api graphql -f query='mutation { mergePullRequest(input: {pullRequestId: "x"}) { clientMutationId } }'`,
    `gh api graphql -f query='mutation { enablePullRequestAutoMerge(input: {pullRequestId: "x"}) { clientMutationId } }'`,
    `gh api graphql -f query='mutation { enqueuePullRequest(input: {pullRequestId: "x"}) { clientMutationId } }'`,
    `gh api graphql -f query='mutation { mergeBranch(input: {base: "main", head: "x"}) { clientMutationId } }'`,
    `sh -c 'gh api -X PUT ${MERGE}'`,
    `env gh api -X PUT ${MERGE}`,
  ])('holds %s as a merge', command => {
    expect(floorCodes(command)).toContain('pr-merge');
  });

  it.each([
    `gh api ${MERGE}`,
    `gh api -X GET ${MERGE}`,
    `gh api -X PUT -X GET ${MERGE}`,
    `gh api --method=GET ${MERGE} -f per_page=1`,
    `gh api ${MERGE} --help`,
    'gh api repos/acme/app/pulls/12',
    'gh api repos/acme/app/releases',
    'gh api repos/acme/app/releases/1 --jq .draft',
    'gh api repos/acme/app/git/refs/heads/main',
    'gh api repos/acme/app/merges',
    `gh api graphql -f query='query { repository(owner: "a", name: "b") { pullRequest(number: 1) { merged } } }'`,
    `gh api graphql -f query='mutation { addComment(input: {body: "mergePullRequest is next"}) { clientMutationId } }'`,
    'gh api -X PATCH repos/acme/app/git/refs/heads/my-topic -F force=true',
    'gh api -X PATCH repos/acme/app/git/refs/heads/main -F force=false',
    'gh api -X PATCH repos/acme/app/releases/1 -f body=notes',
    'gh api -X PATCH repos/acme/app/pulls/12 -f title=x',
    'gh api repos/acme/app/releases/generate-notes -f tag_name=v1',
  ])('holds nothing for %s', command => {
    expect(floorCodes(command)).toEqual([]);
  });

  it.each<[string, ApprovalReasonCode]>([
    ['gh api -X PATCH repos/acme/app/git/refs/heads/main -F force=true', 'force-push'],
    ['gh api --method=PATCH repos/acme/app/git/refs/heads/{branch} -f force=true', 'force-push'],
    ['gh api -X PATCH repos/acme/app/git/refs/tags/v1 -F force=true', 'force-push'],
    ['gh api -X PATCH repos/acme/app/git/refs/heads/main --input body.json', 'force-push'],
    [`gh api graphql -f query='mutation { updateRef(input: {refId: "x", force: true}) { x } }'`, 'force-push'],
    ['gh api repos/acme/app/releases -f tag_name=v1', 'publish'],
    ['gh api -X POST https://uploads.github.com/repos/acme/app/releases/1/assets --input a.zip', 'publish'],
    ['gh api -X PATCH repos/acme/app/releases/1 -F draft=false', 'publish'],
    ['gh api -X DELETE repos/acme/app', 'remote-delete'],
    ['gh api -X=DELETE repos/acme/app/git/refs/heads/topic', 'remote-delete'],
    ['gh api -iXDELETE repos/acme/app/releases/1', 'remote-delete'],
    ['gh api --method=delete repos/acme/app', 'remote-delete'],
    [`gh api graphql -f query='mutation { deleteRef(input: {refId: "x"}) { x } }'`, 'remote-delete'],
  ])('holds %s as %s', (command, code) => {
    expect(floorCodes(command)).toContain(code);
  });

  it('reads the last method, attached or not', () => {
    expect(ghApiMethod(shellWords('gh api -X GET --method=patch x'))).toBe('PATCH');
    expect(ghApiMethod(shellWords('gh api x'))).toBeNull();
  });
});

describe('stated consent for an API merge', () => {
  const coverOf = (command: string, overrides: Partial<FloorCoverInput> = {}) =>
    floorCover({
      floor: { kind: 'ask', stops: [['pr-merge', 'merge']] },
      command,
      parts: [command],
      unfollowed: false,
      flagged: [],
      irreversible: false,
      savedRules: null,
      turn: { messageId: 'm1', at: '2026-12-22T00:00:00.000Z', text: 'Merge #12.' },
      place: { repo: 'acme/app', trackedPr: null, ghPicksOrigin: false },
      spent: new Set(),
      ...overrides,
    });

  it('binds the repo and number of a literal PUT', () => {
    expect(consentTargets(`${API_MERGE} -f merge_method=squash --jq .sha`)).toMatchObject([
      { code: 'pr-merge', number: '12', repo: 'acme/app' },
    ]);
    expect(coverOf(API_MERGE)).toMatchObject({ by: 'instructed' });
  });

  it.each([
    'gh api -X PUT repos/{owner}/{repo}/pulls/12/merge',
    `gh api -X PUT https://api.github.com/${MERGE}`,
    'gh api -X PUT repos/acme/other/pulls/12/merge',
    'gh api -X PUT repos/acme/app/pulls/13/merge',
    `gh api ${MERGE} -f merge_method=squash`,
    `${API_MERGE} --input body.json`,
    `${API_MERGE} -F commit_message=@notes.txt`,
    `${API_MERGE} -H "X: y"`,
    `${API_MERGE} --hostname ghe.example.com`,
    `${API_MERGE} -f other=1`,
    `${API_MERGE} && gh pr view 12`,
    `GH_HOST=ghe.example.com ${API_MERGE}`,
  ])('leaves %s on the card', command => {
    expect(coverOf(command)).toBeNull();
  });

  it('has the number check the instruction, not the path alone', () => {
    expect(boundApiMerge(shellWords(API_MERGE))).toEqual({ repo: 'acme/app', number: '12' });
    expect(coverOf(API_MERGE, { turn: { messageId: 'm1', at: '', text: 'Merge #13.' } })).toBeNull();
  });

  it.each(['Bash(gh pr merge:*)', `Bash(${API_MERGE})`, `Bash(${API_MERGE}:*)`])('is covered by %s', rule => {
    expect(coverOf(API_MERGE, { turn: null, savedRules: [rule] })).toMatchObject({ by: 'saved-rule', rule });
  });

  it.each(['Bash(gh api:*)', 'Bash(gh pr merge 12:*)', 'Bash(gh pr merge)', `Bash(gh api ${MERGE}:*)`])(
    'is not covered by %s',
    rule => {
      expect(coverOf(API_MERGE, { turn: null, savedRules: [rule] })).toBeNull();
    }
  );
});
