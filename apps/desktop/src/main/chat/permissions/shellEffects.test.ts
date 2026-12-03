import { describe, expect, it } from 'vitest';
import { shellEffectReasons } from './shellEffects';

const codes = (...commands: string[]): string[] =>
  shellEffectReasons(commands.map(words => ({ words }))).map(([code]) => code);

describe('shellEffectReasons', () => {
  it('is empty for routine work', () => {
    expect(codes('git status', 'pnpm test', 'npx prettier --write src', 'docker ps')).toEqual([]);
  });

  describe('outbound-write', () => {
    it.each([
      'curl -s -X POST https://api.example.com/v1/items -H "Content-Type: application/json" -d \'{"a":1}\'',
      'curl -XPUT https://api.example.com/v1/items/1',
      'curl --request=PATCH https://api.example.com/v1/items/1',
      'curl -d @payload.json https://api.example.com/hook',
      'curl --data-binary @file https://api.example.com/hook',
      'curl -F file=@a.png https://upload.example.com',
      'curl --json \'{"a":1}\' https://api.example.com',
      'curl -T build.zip https://upload.example.com/',
      'curl -X POST api.example.com/hook',
      'curl -X POST "$HOOK_URL"',
      'wget --post-data=a=1 https://api.example.com/hook',
      'wget --method=DELETE https://api.example.com/items/1',
      'http POST https://api.example.com/items a=1',
      'http api.example.com/items a=1',
      'xh example.com/items count:=2',
      'http api.example.com/upload file@./a.png',
      'xh example.com/items notes=@notes.txt q==term',
      'gh api -X POST repos/o/r/issues -f title=x',
      'gh api repos/o/r/issues -f title=x',
      'gh api --method PATCH repos/o/r/issues/1/comments/9 -f body=x',
      'gh api -X PUT repos/o/r/pulls/3/merge',
      'gh api graphql -f query=\'mutation { addStar(input:{starrableId:"x"}) { clientMutationId } }\'',
      'gh issue comment 5 --body "done"',
      'gh pr comment 12 -b "LGTM"',
      'gh pr review 12 --approve',
      'gh issue close 5',
      'gh pr close 12',
      'gh -R o/r issue comment 5 --body x',
    ])('reports %s', command => {
      expect(codes(command)).toEqual(['outbound-write']);
    });

    it.each([
      'curl -s https://registry.npmjs.org/react',
      'curl -sI https://example.com',
      'curl -X GET https://api.example.com/items',
      'curl -G -d q=1 https://api.example.com/search',
      'curl -s -X POST localhost:3000/api/items -d \'{"a":1}\'',
      'curl -X POST http://127.0.0.1:8080/hook -d x',
      'curl -X POST http://[::1]:8080/hook',
      'curl -X POST http://app.localhost:3000/hook',
      'wget -q https://example.com/file.tar.gz -O /tmp/file.tar.gz',
      'http GET https://api.example.com/items',
      'http api.example.com/search q==term',
      'xh example.com/items page==2 sort==name',
      'https api.example.com/items Accept:application/json',
      'gh api repos/{owner}/{repo}/pulls/123/comments',
      "gh api graphql -f query='query { viewer { login } }'",
      'gh api -X GET search/issues -f q=bug',
      'gh api -X PATCH repos/acme/app/pulls/3 -f body=x',
      'gh api repos/o/r/issues/5/labels -f labels[]=bug',
      'gh pr view 123 --json title,body',
      'gh pr create --title "feat: x" --body "Adds x."',
      'gh issue view 42 --json title,body,labels',
      'gh issue list --state open',
      'gh issue edit 5 --add-label bug',
      'gh pr edit 12 --remove-label review:ongoing --add-label review:done',
    ])('leaves %s alone', command => {
      expect(codes(command)).toEqual([]);
    });
  });

  describe('broad-cleanup', () => {
    it.each([
      'docker system prune -af',
      'docker image prune -a',
      'docker builder prune --all -f',
      'podman system prune',
      'docker container prune -f',
    ])('reports %s', command => {
      expect(codes(command)).toEqual(['broad-cleanup']);
    });

    it.each(['docker ps', 'docker build -t app .', 'docker compose up -d', 'docker volume prune'])(
      'does not report %s (a volume delete is the floor)',
      command => {
        expect(codes(command)).toEqual([]);
      }
    );
  });

  describe('remote-package', () => {
    it.each([
      'pnpm dlx some-unknown-generator@latest init',
      'pnpm dlx create-vite app',
      'yarn dlx create-react-app x',
      'npx some-generator@1.2.3 init',
      'npx @scope/tool@latest run',
      'npx -p some-pkg some-bin',
      'npx --package=some-pkg some-bin',
      'npm exec --package some-pkg -- some-bin',
      'bunx cowsay@latest hi',
    ])('reports %s', command => {
      expect(codes(command)).toEqual(['remote-package']);
    });

    it.each([
      'npx prettier --write src',
      'npx eslint . --fix',
      'pnpm exec vitest run',
      'npx -y tsc --noEmit',
      'npx @scope/tool run',
    ])('leaves %s alone', command => {
      expect(codes(command)).toEqual([]);
    });
  });

  describe('discards-changes', () => {
    it.each([
      'git restore src/index.ts',
      'git restore .',
      'git restore --staged --worktree src/a.ts',
      'git restore -SW src/a.ts',
      'git restore --source=HEAD~1 src/a.ts',
      'git checkout -- src/a.ts',
      'git checkout main -- src/a.ts',
      'git checkout .',
      'git checkout -f main',
      'git switch --discard-changes main',
      'git reset --hard',
      'git reset --hard HEAD~1',
      'git stash drop',
      'git stash clear',
    ])('reports %s', command => {
      expect(codes(command)).toEqual(['discards-changes']);
    });

    it.each([
      'git restore --staged src/a.ts',
      'git restore -S src/a.ts',
      'git checkout -b feat/x',
      'git checkout main',
      'git switch main',
      'git reset HEAD~1',
      'git reset --soft HEAD~1',
      'git stash',
      'git stash pop',
      'git stash list',
    ])('leaves %s alone', command => {
      expect(codes(command)).toEqual([]);
    });
  });

  it('reports each effect once for a script', () => {
    expect(codes('gh issue comment 1 -b x', 'gh pr comment 2 -b y', 'docker system prune -f')).toEqual([
      'outbound-write',
      'broad-cleanup',
    ]);
  });
});
