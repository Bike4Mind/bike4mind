import { describe, expect, it } from 'vitest';
import type { ApprovalReasonCode } from './approvalReasons';
import { ghApiMethod } from './ghApi';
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
    `gh api -X PUT -X GET ${MERGE}`,
    `gh -XPUT api ${MERGE}`,
    `gh --method=PUT api ${MERGE}`,
    `gh -X PUT api ${MERGE}`,
    `gh api -X PUT ${MERGE} --help=false`,
    'gh api -X PUT repos/acme/app/pulls/12/./merge',
    'gh api -X PUT repos/acme/app/issues/../pulls/12/merge',
    `gh api -f commit_title=x ${MERGE}`,
    `gh api -H "Accept: application/json" ${MERGE} -X PUT`,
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
    `gh api graphql -f query='mutation { mergePullRequest # note\n (input: {pullRequestId: "x"}) { x } }'`,
    `gh api graphql -f query='mutation { mergePullRequest,(input: {pullRequestId: "x"}) { x } }'`,
    `gh api https://ghe.example.com/api/graphql -f query='mutation { mergeBranch(input: {}) { x } }'`,
  ])('holds %s as a merge', command => {
    expect(floorCodes(command)).toContain('pr-merge');
  });

  it.each([
    `gh api ${MERGE}`,
    `gh api -X GET ${MERGE}`,
    `gh api --method=GET ${MERGE} -f per_page=1`,
    `gh api ${MERGE} --help`,
    'gh api repos/acme/app/pulls/12',
    'gh api repos/acme/app/releases',
    'gh -X GET api rate_limit',
    'gh --method GET api rate_limit',
    'gh api --help=false rate_limit',
    'gh api repos/acme/app/releases/1 --jq .draft',
    'gh api repos/acme/app/git/refs/heads/main',
    'gh api repos/acme/app/merges',
    `gh api graphql -f query='query { repository(owner: "a", name: "b") { pullRequest(number: 1) { merged } } }'`,
    'gh api repos/acme/app/issues/1/comments -f body="The DELETE /pulls/12/merge handler now works"',
    'gh api repos/acme/app/issues/1/comments -f body="use gh api -X PUT repos/o/r/pulls/1/merge to merge"',
    'gh api repos/acme/app/issues/1/comments -f body="see repos/o/r/releases for notes"',
    'gh pr create --title "api -X PUT repos/o/r/pulls/1/merge"',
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
    ['gh -XDELETE api repos/acme/app/git/refs/heads/x', 'remote-delete'],
    ['gh --method=DELETE api repos/acme/app/git/refs/heads/x', 'remote-delete'],
    ['gh -X DELETE api repos/acme/app/git/refs/heads/x', 'remote-delete'],
    ['gh --method DELETE api repos/acme/app/git/refs/heads/x', 'remote-delete'],
    ['gh api -X DELETE repos/acme/app --help=false', 'remote-delete'],
    ['gh api --help=0 -X DELETE repos/acme/app', 'remote-delete'],
    ['gh api -X DELETE -X GET repos/acme/app', 'remote-delete'],
    ['gh api -X PATCH repos/acme/app/git/refs/heads/main -f force=false -F force=true', 'force-push'],
    ['gh api -X PATCH repos/acme/app/releases/1 -F draft=true -F draft=false', 'publish'],
    ['gh api -X PATCH repos/acme/app/releases/1 --input release.json', 'publish'],
    ['gh api -X=DELETE repos/acme/app/git/refs/heads/topic', 'remote-delete'],
    ['gh api -iXDELETE repos/acme/app/releases/1', 'remote-delete'],
    ['gh api --method=delete repos/acme/app', 'remote-delete'],
    [`gh api graphql -f query='mutation { deleteRef(input: {refId: "x"}) { x } }'`, 'remote-delete'],
  ])('holds %s as %s', (command, code) => {
    expect(floorCodes(command)).toContain(code);
  });

  it.each([
    'gh api -X PUT "$url"',
    'gh api -X POST repos/o/r/$rest',
    'gh api -X PUT repos/o/r/pulls/12/$m',
    'gh api -X DELETE `cat url`',
    'gh api graphql -F query=@q.graphql',
    'gh api graphql --input body.json',
    'gh api graphql -f query="$Q" -f id=x',
    'gh api graphql -f id=x',
  ])('holds %s as a write it cannot read', command => {
    expect(floorCodes(command)).toContain('api-unreadable');
  });

  it.each([
    'gh api "$url"',
    'gh api graphql -X GET -F query=@q.graphql',
    'gh api -X PUT $R/pulls/1/reviews/$id/dismissals -f message=x',
    'gh api repos/o/r/pulls/$n/comments -f body=x',
    `gh api graphql -f query='mutation($id: ID!) { resolveReviewThread(input: {threadId: $id}) { x } }' -f id="$id"`,
  ])('reads %s well enough', command => {
    expect(floorCodes(command)).not.toContain('api-unreadable');
  });

  it.each(['gh api -X PUT repos/o/r/$x/merge', 'gh api -X PUT $R/merge', 'gh api $R/merges -f head=x'])(
    'holds %s as a merge by its last segment',
    command => {
      expect(floorCodes(command)).toContain('pr-merge');
    }
  );

  it.each(['<> /tmp/f', '0<> /tmp/f', '<< /tmp/f', '<<- /tmp/f', '2<<< /tmp/f', '<> repos/log'])(
    'reads past the redirect %s before the endpoint',
    redirect => {
      expect(floorCodes(`gh api -X PUT ${redirect} ${MERGE}`)).toContain('pr-merge');
    }
  );

  it.each([
    `gh api graphql -f query=' query($o: String!) { viewer { login } }' -f o=x`,
    'gh api -X PUT $EP -f message="fixed before the merge landed"',
  ])('reads a split quoted value in %s', command => {
    expect(floorCodes(command)).not.toContain('pr-merge');
    if (command.includes('graphql')) expect(floorCodes(command)).toEqual([]);
  });

  it.each<[string, ApprovalReasonCode]>([
    ['gh api -X "$m" repos/o/r', 'remote-delete'],
    ['gh api -X $m repos/o/r/git/refs/heads/main -F force=true', 'force-push'],
    ['gh api -X ${M:-DELETE} repos/o/r', 'remote-delete'],
    ["gh api -X $'DELETE' repos/o/r", 'remote-delete'],
    ['gh api --method="$m" repos/o/r/releases/1 -F draft=false', 'publish'],
  ])('reads %s as every writing method', (command, code) => {
    expect(floorCodes(command)).toContain(code);
  });

  it.each(['<> /tmp/f', '0<> /tmp/f', '<< /tmp/f', '<<- /tmp/f', '2<<< /tmp/f', '>| /tmp/f', '<&0'])(
    'keeps the reason when %s stands before the endpoint',
    redirect => {
      expect(floorCodes(`gh api -X PUT ${redirect} repos/o/r/pulls/12/merge`)).toContain('pr-merge');
      expect(floorCodes(`gh api -X PATCH ${redirect} repos/o/r/git/refs/heads/main -F force=true`)).toContain(
        'force-push'
      );
      expect(floorCodes(`gh api -X POST ${redirect} repos/o/r/releases -f tag_name=v1`)).toContain('publish');
    }
  );

  it('reads a writing method over a reading one, attached or not', () => {
    expect(ghApiMethod(shellWords('gh api -X GET --method=patch x'))).toBe('PATCH');
    expect(ghApiMethod(shellWords('gh api --method=patch -X GET x'))).toBe('PATCH');
    expect(ghApiMethod(shellWords('gh api x'))).toBeNull();
  });
});

describe('stated consent and an API merge', () => {
  const coverOf = (command: string, overrides: Partial<FloorCoverInput> = {}) =>
    floorCover({
      floor: { kind: 'ask', stops: [['pr-merge', 'merge']] },
      command,
      parts: [command],
      unfollowed: false,
      flagged: [],
      irreversible: false,
      savedRules: ['Bash(gh pr merge:*)', 'Bash(gh api:*)', `Bash(${API_MERGE})`],
      turn: { messageId: 'm1', at: '2026-12-22T00:00:00.000Z', text: 'Merge #12.' },
      place: { repo: 'acme/app', trackedPr: null, ghPicksOrigin: false },
      spent: new Set(),
      ...overrides,
    });

  it.each([
    API_MERGE,
    `gh pr merge 12 && gh api -X PUT repos/acme/app/pulls/13/merge`,
    `gh pr merge 12 && gh -XDELETE api repos/acme/app/git/refs/heads/x`,
  ])('never covers %s, by rule or instruction', command => {
    expect(consentTargets(command)).toBeNull();
    expect(coverOf(command)).toBeNull();
  });
});
