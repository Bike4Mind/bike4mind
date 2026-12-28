import type { ToolDefinition } from './types';

export const SET_SESSION_PULL_REQUEST_TOOL_NAME = 'set_session_pull_request';

/**
 * Correcting which pull request the session's PR bar and sidebar icon follow, as the user's `/pr`
 * does. Every check is PrMonitor's own (see bindForAgent and dismiss), so the agent cannot bind
 * anything the user's path would refuse.
 *
 * Not gated: it changes what this app shows, which the user can undo from the bar, and the one
 * GitHub read it causes is the same read a detected PR causes unasked. It also picks which PR
 * "merge it" names (statedConsent.ts), so a PR bound after the user's message never counts there
 * (ChatService.chatPlace compares `boundAt` with the message's time).
 */
export const setSessionPullRequest: ToolDefinition = {
  schema: {
    name: SET_SESSION_PULL_REQUEST_TOOL_NAME,
    description: [
      "Assign a pull request to this session's PR widget and sidebar icon, or close the widget.",
      '',
      'Use it ONLY when the user asks to change, set or clear the PR for this session, or confirms a',
      'correction you offered ("that is the wrong PR, use #123", "the PR for this session is <url>").',
      'Pass role: "reviewer" if the user wants the session to review a PR or display the PR review widget.',
      'Pass role: "author" if the user requests the author PR status widget. Omit role only for an unspecified PR link.',
      'Never call it on your own after creating or pushing to a PR: the app detects that by itself.',
      '',
      'A PR set here stays until the user or you change it, or it is merged or closed; a PR detected',
      'later from `gh pr create` or `git push` output does not replace it. It is refused while',
      'auto-merge is armed on a different PR; tell the user to turn auto-merge off first.',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        pull_request: {
          type: 'string',
          description:
            'A GitHub PR URL (https://github.com/<owner>/<repo>/pull/<n>), <owner>/<repo>#<n>, or #<n> (or <n>) for ' +
            'a PR in the same repository as the one bound now.',
        },
        role: {
          type: 'string',
          enum: ['author', 'reviewer'],
          description: 'Which widget to show for this PR. Requires pull_request.',
        },
        clear: {
          type: 'boolean',
          description:
            "true to close the session's PR bar instead, as the user's close button does; the sidebar drops " +
            "the PR's icon too. Leave pull_request out.",
        },
      },
    },
  },

  async run(input, context) {
    const pullRequests = context.pullRequests;
    if (!pullRequests) throw new Error('The PR bar can only be changed in a turn the user typed.');
    const target = typeof input.pull_request === 'string' ? input.pull_request.trim() : '';
    const clear = input.clear === true;
    const role = input.role;
    if (role !== undefined && role !== 'author' && role !== 'reviewer') {
      throw new Error('Pass author or reviewer for role.');
    }
    if (clear && role !== undefined) throw new Error('Pass role only with pull_request.');
    if (clear && target) throw new Error('Pass either pull_request or clear, not both.');

    if (clear) {
      const result = await pullRequests.clear();
      if (!result.ok) throw new Error(result.error);
      context.report?.label("Cleared the session's PR");
      return "Cleared the session's pull request; the PR bar is closed.";
    }

    if (!target) throw new Error('Pass pull_request, or clear: true.');
    const result = await pullRequests.bind(target, role);
    if (!result.ok) throw new Error(result.error);
    const { owner, repo, number, url } = result.pr;
    if (role === 'reviewer') {
      context.report?.label(`Assigned ${owner}/${repo}#${number} for review`);
      return `The session is now tracking its review of ${owner}/${repo}#${number} (${url}).`;
    }
    context.report?.label(`Set the session's PR to ${owner}/${repo}#${number}`);
    return `The session's pull request is now ${owner}/${repo}#${number} (${url}).`;
  },
};
