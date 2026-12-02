import { useMemo, useState } from 'react';
import Box from '@mui/joy/Box';
import Dropdown from '@mui/joy/Dropdown';
import Link from '@mui/joy/Link';
import Menu from '@mui/joy/Menu';
import MenuButton from '@mui/joy/MenuButton';
import Typography from '@mui/joy/Typography';
import type { ChatMessage, ChatToolCall } from '@shared/chat';
import { ruleListsOf, type PermissionMutationResult } from '@shared/permissions';
import { formatLastSeen } from '../host/hostPresentation';
import { CheckIcon } from './icons';
import { summarizeInput, toolRowLabel } from './toolRows';

export type JudgeAllow = { call: ChatToolCall; reason: string; decidedAt: string; rules: readonly string[] };

const SHELL_TOOLS: ReadonlySet<string> = new Set(['bash_execute', 'bash_background']);

/** Every call the approval judge let through in these messages, newest first. */
export function judgeAllows(messages: readonly ChatMessage[]): JudgeAllow[] {
  const allows: JudgeAllow[] = [];
  for (const message of messages) {
    for (const call of message.toolCalls ?? []) {
      const approval = call.approval;
      if (approval?.outcome !== 'allowed' || approval.decidedBy.kind !== 'judge') continue;
      allows.push({
        call,
        reason: approval.decidedBy.reason,
        decidedAt: approval.decidedAt,
        rules: approval.decidedBy.rules ?? [],
      });
    }
  }
  return allows.sort((left, right) => Date.parse(right.decidedAt) - Date.parse(left.decidedAt));
}

/** A shell command as typed; anything else as its transcript row reads. */
function callLine(call: ChatToolCall): string {
  const argument = summarizeInput(call);
  return SHELL_TOOLS.has(call.name) && argument ? `$ ${argument}` : toolRowLabel(call);
}

let saving: Promise<unknown> = Promise.resolve();

/**
 * Adds `rules` to the user's ask list. `setRules` replaces a scope's lists whole, so the current
 * ones are read first, and saves run one at a time so two quick clicks cannot overwrite each
 * other. An ask rule outranks any allow, so the call asks from now on. Edits this device's rule
 * store, which is why the menu is shown only for chats on this device.
 */
export function saveAskRules(rules: readonly string[]): Promise<PermissionMutationResult> {
  const result = saving.then(() => writeAskRules(rules));
  saving = result.catch(() => undefined);
  return result;
}

async function writeAskRules(rules: readonly string[]): Promise<PermissionMutationResult> {
  const state = await window.b4m.permissions.getState();
  const lists = ruleListsOf(state.user);
  for (const rule of rules) if (!lists.ask.includes(rule)) lists.ask.push(rule);
  return window.b4m.permissions.setRules({ kind: 'user' }, lists);
}

type SaveState = { status: 'idle' } | { status: 'saving' } | { status: 'done' } | { status: 'error'; message: string };

function AllowRow({ allow, now }: { allow: JudgeAllow; now: number }) {
  const [save, setSave] = useState<SaveState>({ status: 'idle' });
  const line = callLine(allow.call);

  const askNextTime = async () => {
    setSave({ status: 'saving' });
    try {
      const result = await saveAskRules(allow.rules);
      setSave(result.ok ? { status: 'done' } : { status: 'error', message: result.error });
    } catch (error) {
      setSave({ status: 'error', message: error instanceof Error ? error.message : String(error) });
    }
  };

  return (
    <Box
      sx={{
        px: 1.5,
        py: 0.875,
        borderTop: '1px solid',
        borderColor: 'divider',
        display: 'grid',
        gridTemplateColumns: 'minmax(0, 1fr) auto',
        columnGap: 1,
        rowGap: 0.25,
      }}
      data-testid="chat-approved-for-you-item"
    >
      <Typography level="body-xs" fontFamily="monospace" noWrap title={line} textColor="text.primary">
        {line}
      </Typography>
      <Typography level="body-xs" textColor="text.tertiary" sx={{ textAlign: 'right' }}>
        {formatLastSeen(Date.parse(allow.decidedAt), now)}
      </Typography>
      <Typography level="body-xs" textColor="text.secondary" sx={{ gridColumn: '1 / -1', whiteSpace: 'normal' }}>
        {allow.reason}
      </Typography>
      {allow.rules.length > 0 && (
        <Box sx={{ gridColumn: '1 / -1' }}>
          {save.status === 'done' ? (
            <Typography level="body-xs" textColor="text.tertiary" data-testid="chat-approved-for-you-saved">
              Will ask next time
            </Typography>
          ) : (
            <Link
              component="button"
              level="body-xs"
              fontWeight="lg"
              disabled={save.status === 'saving'}
              title={allow.rules.join('\n')}
              onClick={() => void askNextTime()}
              data-testid="chat-approved-for-you-ask-next-time"
            >
              Ask next time
            </Link>
          )}
          {save.status === 'error' && (
            <Typography
              level="body-xs"
              textColor="danger.plainColor"
              sx={{ whiteSpace: 'normal' }}
              data-testid="chat-approved-for-you-error"
            >
              {`Could not save the rule: ${save.message}`}
            </Typography>
          )}
        </Box>
      )}
    </Box>
  );
}

/**
 * The calls the approval judge allowed in this chat, so an allow nobody clicked can be reviewed
 * and, where it was wrong, turned into an ask. Renders nothing until the judge has allowed one.
 */
export function ApprovedForYouMenu({ messages }: { messages: readonly ChatMessage[] }) {
  const allows = useMemo(() => judgeAllows(messages), [messages]);
  const [now, setNow] = useState(() => Date.now());
  if (allows.length === 0) return null;

  return (
    <Dropdown onOpenChange={(_event, open) => open && setNow(Date.now())}>
      <MenuButton
        size="sm"
        variant="soft"
        color="primary"
        sx={{ borderRadius: 'xl', gap: 0.75, fontWeight: 'lg', flexShrink: 0, minHeight: 0, py: 0.25 }}
        slotProps={{ root: { 'data-testid': 'chat-approved-for-you-pill' } }}
      >
        <CheckIcon />
        <Typography level="body-xs" noWrap textColor="inherit" fontWeight="lg">
          {`Approved for you \u00b7 ${allows.length}`}
        </Typography>
      </MenuButton>
      <Menu size="sm" placement="bottom-end" sx={{ width: 440, maxWidth: 'calc(100vw - 32px)', py: 1 }}>
        <Box sx={{ px: 1.5, pb: 1 }}>
          <Typography level="title-sm">Approved for you in this chat</Typography>
          <Typography level="body-xs" textColor="text.tertiary" sx={{ whiteSpace: 'normal' }}>
            The AI check allowed these without asking. Review them; anything here can be set to ask next time.
          </Typography>
        </Box>
        <Box sx={{ maxHeight: 360, overflowY: 'auto' }}>
          {allows.map(allow => (
            <AllowRow key={allow.call.id} allow={allow} now={now} />
          ))}
        </Box>
      </Menu>
    </Dropdown>
  );
}
