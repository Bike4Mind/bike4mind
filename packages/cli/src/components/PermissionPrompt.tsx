import React, { useState, useCallback } from 'react';
import { Box, Text, useInput } from 'ink';
import type { PermissionPromptKind } from '../tools/gateway/gatewayTypes.js';
import { escapeTerminalControlChars } from '../utils/sanitizeTerminalText.js';
import wrapAnsi from 'wrap-ansi';

export type PermissionResponse = 'allow-once' | 'allow-session' | 'allow-always' | 'deny';

/** Render a diff/preview string, color-coding each line by its prefix (see per-branch comments below). */
function renderDiffPreview(preview: string): React.ReactNode {
  const lines = escapeTerminalControlChars(preview).split('\n');

  return lines.map((line, index) => {
    // Sandbox block header
    if (line.startsWith('🛑')) {
      return (
        <Text key={index} bold color="red">
          {line}
        </Text>
      );
    }

    // Additions (green)
    if (line.startsWith('+')) {
      return (
        <Text key={index} color="green">
          {line}
        </Text>
      );
    }

    // Bullet warnings (yellow for sandbox context)
    if (line.startsWith('- ')) {
      return (
        <Text key={index} color="yellow">
          {line}
        </Text>
      );
    }

    // Removals (red)
    if (line.startsWith('-')) {
      return (
        <Text key={index} color="red">
          {line}
        </Text>
      );
    }

    // Hunk headers (cyan) - also used for error detail sections
    if (line.startsWith('@@')) {
      return (
        <Text key={index} color="cyan">
          {line}
        </Text>
      );
    }

    // Context lines (dim)
    return (
      <Text key={index} dimColor>
        {line}
      </Text>
    );
  });
}

export interface PermissionPromptProps {
  viewport?: { rows: number; columns: number };
  toolName: string;
  toolDescription?: string;
  args: unknown;
  preview?: string;
  canBeTrusted: boolean; // Whether this tool can be trusted (not prompt_always)
  /** What allow-session remembers for a shell command (PermissionPromptOptions.sessionScope). */
  sessionScope?: string[] | null;
  /** Blocked by config: only a one-off allow is possible, so no session or always option is offered. */
  isDenied?: boolean;
  /** 'sandbox-escalation' offers a retry outside the sandbox with no trust options. */
  kind?: PermissionPromptKind;
  onResponse: (response: PermissionResponse) => void;
}

// Tools whose Arguments block is suppressed in the permission prompt.
// The Preview block still renders, so the user has the human-readable
// form to approve against.
const TOOLS_WITH_HIDDEN_ARGS = new Set(['edit_local_file', 'bash_execute']);

type PromptItem = { label: string; value: PermissionResponse };

/** Name what the session option remembers, or drop it when nothing would be remembered. */
function withSessionScope(items: PromptItem[], scope: string[] | null): PromptItem[] {
  if (scope === null) return items.filter(item => item.value !== 'allow-session');
  const label = `\u2713 Allow ${scope.map(entry => `\`${entry}\``).join(', ')} commands for the session`;
  return items.map(item => (item.value === 'allow-session' ? { ...item, label } : item));
}

/**
 * Permission prompt component
 *
 * Displays when a tool needs permission before execution.
 * Waits indefinitely for user response (like Claude Code).
 */
export function PermissionPrompt({
  viewport,
  toolName,
  toolDescription,
  args,
  preview,
  canBeTrusted,
  sessionScope,
  isDenied,
  kind,
  onResponse,
}: PermissionPromptProps) {
  const isSandboxEscalation = kind === 'sandbox-escalation';
  const hideArgs = TOOLS_WITH_HIDDEN_ARGS.has(toolName);
  // Build menu items based on whether tool can be trusted
  const baseItems: PromptItem[] = isSandboxEscalation
    ? [
        { label: '\u2713 Retry once without sandbox', value: 'allow-once' },
        { label: '\u2713 Allow this command unsandboxed for the session', value: 'allow-session' },
        { label: '\u2717 Deny', value: 'deny' },
      ]
    : isDenied
      ? [
          { label: '\u2713 Allow once', value: 'allow-once' },
          { label: '\u2717 Deny', value: 'deny' },
        ]
      : canBeTrusted
        ? [
            { label: '\u2713 Allow once', value: 'allow-once' },
            { label: '\u2713 Allow for this session', value: 'allow-session' },
            { label: '\u2713 Always allow (trust this tool)', value: 'allow-always' },
            { label: '\u2717 Deny', value: 'deny' },
          ]
        : [
            { label: '\u2713 Allow once', value: 'allow-once' },
            { label: '\u2713 Allow for this session', value: 'allow-session' },
            { label: '\u2717 Deny', value: 'deny' },
          ];
  const items =
    isSandboxEscalation || sessionScope === undefined ? baseItems : withSessionScope(baseItems, sessionScope);

  const [selectedIndex, setSelectedIndex] = useState(0);
  const [responded, setResponded] = useState(false);
  const [previewOffset, setPreviewOffset] = useState(0);
  const details = viewport
    ? wrapAnsi(
        escapeTerminalControlChars(
          [
            `Tool: ${toolName}`,
            toolDescription,
            `Arguments: ${typeof args === 'string' ? args : JSON.stringify(args, null, 2)}`,
            preview ? `Preview:\n${preview}` : '',
          ]
            .filter(Boolean)
            .join('\n')
        ),
        Math.max(1, viewport.columns),
        { hard: true }
      ).split('\n')
    : [];
  const detailRows = Math.max(1, (viewport?.rows ?? 24) - items.length - 4);
  const detailStart = Math.min(previewOffset, Math.max(0, details.length - detailRows));

  const handleSelect = useCallback(() => {
    if (responded) return;
    setResponded(true);
    onResponse(items[selectedIndex].value);
  }, [responded, onResponse, items, selectedIndex]);

  const handleSelectIndex = useCallback(
    (index: number) => {
      if (responded) return;
      setResponded(true);
      onResponse(items[index].value);
    },
    [responded, onResponse, items]
  );

  // Direct useInput with isActive - more resilient to parent re-renders
  // than ink-select-input which can lose its input handler
  useInput(
    (input, key) => {
      if (responded) return;
      if (viewport && (key.pageUp || key.pageDown)) {
        setPreviewOffset(
          Math.max(0, Math.min(details.length - detailRows, detailStart + (key.pageUp ? -detailRows : detailRows)))
        );
        return;
      }

      // Number key shortcuts (1-based)
      const num = parseInt(input, 10);
      if (num >= 1 && num <= items.length) {
        handleSelectIndex(num - 1);
        return;
      }

      // y = Allow once (first option), n = Deny (last option)
      if (input.toLowerCase() === 'y') {
        handleSelectIndex(0);
        return;
      }
      if (input.toLowerCase() === 'n') {
        handleSelectIndex(items.length - 1);
        return;
      }

      if (key.upArrow) {
        setSelectedIndex(i => (i > 0 ? i - 1 : items.length - 1));
      } else if (key.downArrow) {
        setSelectedIndex(i => (i < items.length - 1 ? i + 1 : 0));
      } else if (key.return) {
        handleSelect();
      }
    },
    { isActive: !responded }
  );

  // Format arguments for display with truncation
  const MAX_ARGS_LENGTH = 500;
  const rawArgsString = typeof args === 'string' ? args : JSON.stringify(args, null, 2);
  const argsString =
    rawArgsString.length > MAX_ARGS_LENGTH
      ? rawArgsString.slice(0, MAX_ARGS_LENGTH) + `\n... (${rawArgsString.length - MAX_ARGS_LENGTH} more chars)`
      : rawArgsString;

  const isSandboxBlock = preview?.startsWith('🛑');
  const borderColor = isSandboxBlock ? 'red' : 'yellow';
  const headerColor = isSandboxBlock ? 'red' : 'yellow';
  const headerText = isSandboxBlock ? '🛑 Sandbox Blocked' : '⚠️ Permission Required';

  if (viewport) {
    return (
      <Box flexDirection="column">
        <Text bold color={headerColor} wrap="truncate">
          Permission Required: {escapeTerminalControlChars(toolName)}
        </Text>
        <Text dimColor wrap="truncate">
          PgUp/PgDn: details {detailStart + 1}-{Math.min(details.length, detailStart + detailRows)}/{details.length}
        </Text>
        {details.slice(detailStart, detailStart + detailRows).map((line, index) => (
          <Text key={index} wrap="truncate">
            {line || ' '}
          </Text>
        ))}
        {items.map((item, index) => (
          <Text key={item.value} wrap="truncate" color={index === selectedIndex ? 'cyan' : undefined}>
            {index + 1}. {item.label}
          </Text>
        ))}
        <Text dimColor wrap="truncate">
          1-{items.length}, y/n, or Up/Down + Enter: decide
        </Text>
      </Box>
    );
  }

  return (
    <Box flexDirection="column" borderStyle="bold" borderColor={borderColor} padding={1} marginY={1}>
      <Box>
        <Text bold color={headerColor}>
          {headerText}
        </Text>
      </Box>

      <Box marginTop={1}>
        <Text dimColor>Tool: </Text>
        <Text bold color="cyan">
          {escapeTerminalControlChars(toolName)}
        </Text>
      </Box>

      {toolDescription && (
        <Box>
          <Text dimColor>Action: </Text>
          <Text>{escapeTerminalControlChars(toolDescription)}</Text>
        </Box>
      )}

      {!hideArgs && (
        <Box marginTop={1} flexDirection="column">
          <Text bold>Arguments:</Text>
          <Box paddingLeft={2} flexDirection="column">
            {/* Escape at render, after truncation on purpose: escaping first could slice a
                \xHH sequence in half, and the "N more chars" count would then reflect
                escaped length, not the real arg length. */}
            <Text dimColor>{escapeTerminalControlChars(argsString)}</Text>
          </Box>
        </Box>
      )}

      {preview && (
        <Box marginTop={1} flexDirection="column">
          <Text bold>Preview:</Text>
          <Box borderStyle="single" borderColor="gray" paddingX={1} flexDirection="column">
            {renderDiffPreview(preview)}
          </Box>
        </Box>
      )}

      {isDenied && !isSandboxEscalation && (
        <Box marginTop={1}>
          <Text color="red" dimColor>
            Note: This tool is blocked by your configuration. Allowing it applies to this call only.
          </Text>
        </Box>
      )}

      {!canBeTrusted && !isDenied && !isSandboxEscalation && (
        <Box marginTop={1}>
          <Text color="red" dimColor>
            Note: This tool cannot be trusted due to its dangerous nature.
          </Text>
        </Box>
      )}

      <Box marginTop={1} flexDirection="column">
        {items.map((item, index) => (
          <Box key={item.value}>
            <Text color="cyan">{index + 1}.</Text>
            <Text color={index === selectedIndex ? 'cyan' : undefined} bold={index === selectedIndex}>
              {index === selectedIndex ? ' ❯ ' : '   '}
              {item.label}
            </Text>
          </Box>
        ))}
      </Box>

      <Box marginTop={1}>
        <Text dimColor>Press 1-{items.length}, y/n, or ↑↓ + Enter</Text>
      </Box>
    </Box>
  );
}
