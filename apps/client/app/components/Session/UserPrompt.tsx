import { UserPromptProps } from './types/UserPromptTypes';
import { ReplyMarkdownImage } from './ReplyMarkdownImage';
import CodeBlockHeader from './CodeBlockHeader';
import HighlightedCode from '@client/app/components/common/HighlightedCode';
import { Box, IconButton, Typography, Tooltip } from '@mui/joy';
import ReactMarkdown, { ExtraProps } from 'react-markdown';
import ErrorBoundary from '../common/ErrorBoundary';
import ImageContainer from './ImageContainer';
import { GetFileIcon } from '@client/app/utils/fabFileUtils';
import { FC, memo, useState, useEffect, useMemo, useRef, ComponentProps } from 'react';
import { useMessageEditMode } from '@client/app/hooks/useMessageEditMode';
import EditOutlinedIcon from '@mui/icons-material/EditOutlined';
import KeyboardArrowDown from '@mui/icons-material/KeyboardArrowDown';
import KeyboardArrowUp from '@mui/icons-material/KeyboardArrowUp';
import { useContentTruncation } from '@client/app/hooks/useContentTruncation';
import useSessionLayout, { openFileInChatViewer } from '@client/app/hooks/useSessionLayout';
import remarkBreaks from 'remark-breaks';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import { promoteInlineLatexDollars } from '@client/app/utils/remarkPlugins';
import { isListingOnly } from '@client/app/utils/listingOnlyFile';
import { Components } from 'react-markdown';
import type { PluggableList } from 'unified';
import { extractSnippetMeta } from '@bike4mind/common';
import EditModeContent from './EditModeContent';
import { ExpandCollapseButton } from './ExpandCollapseButton';
import { chatActionButtonSx } from './chatActionButtonSx';

const isCodeContent = (content: string): { isCode: boolean; language: string } => {
  try {
    const trimmedContent = content.trim();

    // If message has markdown code block syntax, let ReactMarkdown handle it
    if (trimmedContent.includes('```')) {
      return { isCode: false, language: 'text' };
    }

    // Check for common markdown formatting (but allow backticks for template literals)
    const hasOtherMarkdownFormatting = /^\#{1,6}\s|^\*\*|^-\s|^\d+\.\s|^\*\s/m.test(trimmedContent);
    if (hasOtherMarkdownFormatting) {
      return { isCode: false, language: 'text' };
    }

    // Language pattern detection for pure code (no markdown)
    // Patterns check both at start (^) and after newlines (\n) for indented code
    const languagePatterns = {
      rust: [
        /(?:^|\n)\s*fn\s+\w+/,
        /(?:^|\n)\s*pub\s+fn/,
        /(?:^|\n)\s*use\s+/,
        /(?:^|\n)\s*impl\s+/,
        /(?:^|\n)\s*struct\s+/,
      ],
      typescript: [
        /(?:^|\n)\s*import\s+.*from/,
        /(?:^|\n)\s*export\s+/,
        /(?:^|\n)\s*interface\s+/,
        /(?:^|\n)\s*type\s+\w+\s*=/,
      ],
      javascript: [
        /(?:^|\n)\s*function\s+\w+/,
        /(?:^|\n)\s*const\s+\w+/,
        /(?:^|\n)\s*let\s+\w+/,
        /(?:^|\n)\s*var\s+\w+/,
        /(?:^|\n)\s*class\s+\w+/,
        /(?:^|\n)\s*return\s+/,
        /console\.log\(/,
      ],
      python: [
        /(?:^|\n)\s*def\s+\w+/,
        /(?:^|\n)\s*class\s+\w+/,
        /(?:^|\n)\s*import\s+/,
        /(?:^|\n)\s*from\s+.*import/,
        /(?:^|\n)\s*return\s+/,
      ],
      jsx: [/(?:^|\n)\s*<\w+/, /<\/\w+>/, /(?:^|\n)\s*import\s+React/],
      html: [/(?:^|\n)\s*<!DOCTYPE/, /(?:^|\n)\s*<html/, /(?:^|\n)\s*<script/, /(?:^|\n)\s*<\/\w+>/],
      sql: [
        /(?:^|\n)\s*SELECT\s+/i,
        /(?:^|\n)\s*INSERT\s+/i,
        /(?:^|\n)\s*UPDATE\s+/i,
        /(?:^|\n)\s*DELETE\s+/i,
        /\s+FROM\s+/i,
      ],
    };

    // Consider it code if it has 2+ pattern matches OR has typical code structure
    for (const [language, patterns] of Object.entries(languagePatterns)) {
      const matchCount = patterns.filter(pattern => pattern.test(trimmedContent)).length;
      if (matchCount >= 2) {
        return { isCode: true, language };
      }
    }

    // Additional heuristic: content looks like code (indentation + semicolons/braces)
    const lines = trimmedContent.split('\n');
    if (lines.length >= 3) {
      const hasIndentation = lines.filter(line => /^\s{2,}/.test(line)).length >= 2;
      const hasCodePunctuation = /[{};()]/.test(trimmedContent);
      const hasFunctionKeywords = /\b(function|const|let|var|return|if|else|for|while)\b/.test(trimmedContent);

      if (hasIndentation && hasCodePunctuation && hasFunctionKeywords) {
        return { isCode: true, language: 'javascript' };
      }
    }

    return { isCode: false, language: 'text' };
  } catch (error) {
    console.error('Error in isCodeContent:', error);
    // Fallback to safe default - let ReactMarkdown handle it
    return { isCode: false, language: 'text' };
  }
};

const PromptParagraph = ({ node, children, ...props }: ComponentProps<'p'> & ExtraProps) => {
  if (!children) return null;
  // Check if this is the last paragraph in the parent
  const isLast =
    node &&
    (node as any).parent &&
    Array.isArray((node as any).parent.children) &&
    (node as any).parent.children[(node as any).parent.children.length - 1] === node;

  return (
    <Typography
      component="p"
      level="body-md"
      gutterBottom={false}
      sx={{ display: 'block', color: 'text.primary', mb: isLast ? '0 !important' : '8px !important' }}
    >
      {children}
    </Typography>
  );
};

const promptMarkdownComponents: Omit<Components, 'img'> = {
  p: PromptParagraph,
  code: ({ node, className, children, ...props }) => {
    const match = /language-(\w+)/.exec(className || '');
    const language = match ? match[1] : 'text';
    const inline =
      node?.position?.start.line === node?.position?.end.line &&
      node?.position?.start.column !== node?.position?.end.column;

    // An empty fence has no children at all.
    const text = String(children ?? '');

    return !inline ? (
      <CodeBlockHeader code={text} language={language}>
        <HighlightedCode code={text.replace(/\n$/, '')} language={language} />
      </CodeBlockHeader>
    ) : (
      <Box
        component="code"
        sx={{
          padding: '3px 6px',
          backgroundColor: 'neutral.700',
          borderRadius: '.235rem',
          color: 'neutral.50',
          textWrap: 'balance',
        }}
      >
        {children}
      </Box>
    );
  },
};

const remarkPlugins: PluggableList = [remarkBreaks, [remarkMath, { singleDollarTextMath: false }]];

/**
 * Renders markdown or code content. The components map is memoized so a streaming re-render of
 * the parent does not remount the markdown subtree; a remounted image would be fetched again
 * and would lose the viewer's approval in ReplyMarkdownImage.
 */
const PromptContent: FC<{
  content: string;
  onSendMessage?: UserPromptProps['onSendMessage'];
}> = memo(({ content, onSendMessage }) => {
  const { isCode, language } = isCodeContent(content);
  const markdown = useMemo(() => (isCode ? '' : promoteInlineLatexDollars(content)), [isCode, content]);

  // Read through a ref so a parent passing a fresh callback does not change the img renderer's identity.
  const onSendMessageRef = useRef(onSendMessage);
  useEffect(() => {
    onSendMessageRef.current = onSendMessage;
  }, [onSendMessage]);
  const markdownComponents = useMemo<Components>(
    () => ({
      ...promptMarkdownComponents,
      img: ({ src, alt }) => (
        <ReplyMarkdownImage
          src={typeof src === 'string' ? src : ''}
          alt={alt}
          onSendMessage={(...args) => onSendMessageRef.current?.(...args) ?? Promise.resolve()}
        />
      ),
    }),
    []
  );
  const rehypePlugins = useMemo<PluggableList>(() => [rehypeKatex], []);

  return isCode ? (
    <CodeBlockHeader code={content} language={language}>
      <HighlightedCode code={content} language={language} />
    </CodeBlockHeader>
  ) : (
    <ReactMarkdown remarkPlugins={remarkPlugins} rehypePlugins={rehypePlugins} components={markdownComponents}>
      {markdown}
    </ReactMarkdown>
  );
});
PromptContent.displayName = 'PromptContent';

/**
 * Wrapper component that handles content truncation with the styled container.
 * Uses JS-based markdown truncation to avoid rendering hidden DOM nodes.
 */
const TruncatablePromptContent: FC<{
  content: string;
  isEnabled?: boolean;
  onSendMessage?: UserPromptProps['onSendMessage'];
}> = ({ content, isEnabled = true, onSendMessage }) => {
  const { needsTruncation, isExpanded, toggleExpanded, displayContent } = useContentTruncation({
    content,
    isEnabled,
  });

  return (
    <Box sx={{ position: 'relative', flex: 1 }}>
      <Typography
        className="prompt-content"
        variant="soft"
        level="body-md"
        component="div"
        // The bubble is fill + hairline, as in the mockup: with a defined edge the
        // fill only has to sit slightly off the page, so the existing panel token
        // carries it and no new colour enters the palette. `border.soft` is the
        // palette's own lightest stroke and lands within a point of the reply
        // treatment's --b4m-md-line (markdown/observatory.css), so bubble and
        // reply read as one system without a second hand-written rgba.
        sx={theme => ({
          margin: 0,
          // More horizontal than vertical: line-height already gives the text
          // vertical relief, so equal padding reads tighter at the sides.
          padding: '12px 16px',
          backgroundColor: theme.palette.mode === 'light' ? '#F4F7F9' : 'background.panel',
          border: '1px solid',
          borderColor: 'border.soft',
          borderRadius: '8px',
          color: 'text.primary',
          overflowX: 'auto',
          position: 'relative',
          '& p:last-child': { mb: '0 !important' },
        })}
      >
        <PromptContent content={displayContent} onSendMessage={onSendMessage} />
      </Typography>

      <ExpandCollapseButton needsTruncation={needsTruncation} isExpanded={isExpanded} onToggle={toggleExpanded} />
    </Box>
  );
};

const EditButton: FC<{
  onEdit: () => void;
}> = ({ onEdit }) => {
  return (
    <Tooltip title="Edit Prompt">
      <IconButton
        className="edit-button"
        size="sm"
        onClick={onEdit}
        variant="plain"
        color="neutral"
        sx={chatActionButtonSx}
      >
        <EditOutlinedIcon />
      </IconButton>
    </Tooltip>
  );
};

const UserPrompt: FC<UserPromptProps> = ({
  prompt,
  messageFiles = [],
  omittedFileCount = 0,
  onEdit,
  onSendMessage,
  messageId,
}) => {
  const [isEditMode, setIsEditMode] = useState(false);
  const [expandedSnippets, setExpandedSnippets] = useState<Record<string, boolean>>({});

  const imageFiles = messageFiles.filter(f => f.mimeType?.startsWith('image/'));
  const allImages = imageFiles.map(f => f.fileUrl || f.presignedUrl || '');
  const allAlts = imageFiles.map(f => f.fileName);

  // Subscribe to the edit mode store for external edit triggers (e.g., dropdown menu "Edit" action).
  // Under virtualization, off-screen messages are unmounted - DOM queries would return null.
  const editingMessageId = useMessageEditMode(s => s.editingMessageId);
  const editTarget = useMessageEditMode(s => s.editTarget);
  const clearEdit = useMessageEditMode(s => s.clearEdit);
  // A docked chat renders no file viewer to open into.
  const canOpenFiles = useSessionLayout(s => s.layout !== 'dockRight' && s.layout !== 'dockBottom');

  useEffect(() => {
    if (messageId && editingMessageId === messageId && editTarget === 'prompt') {
      setIsEditMode(true);
      clearEdit();
    }
  }, [editingMessageId, editTarget, messageId, clearEdit]);

  const { sections } = extractSnippetMeta(prompt);

  if (sections.length > 0) {
    return (
      <Box
        className="user-prompt-block"
        sx={{
          display: 'flex',
          flexDirection: 'column',
          width: '100%',
          gap: 2,
          // Edit belongs to the prompt, so the prompt is its hover target: reading the
          // reply below should not summon an affordance for the message above it. Gated on
          // a real pointer, since on touch there is no hover to reveal it with.
          '@media (hover: hover)': {
            '& .prompt-actions': { opacity: 0, transition: 'opacity 150ms ease' },
            '&:hover .prompt-actions, &:focus-within .prompt-actions': { opacity: 1 },
          },
        }}
      >
        <Box
          sx={{
            display: 'flex',
            flexDirection: 'column',
            gap: 2,
            alignItems: 'flex-end',
            borderRadius: '8px',
          }}
        >
          {sections.map((section, index) =>
            section.type === 'snippet' ? (
              <SnippetSection
                key={section.meta.id}
                section={section}
                isExpanded={expandedSnippets[section.meta.id]}
                onToggle={() => {
                  setExpandedSnippets(prev => ({
                    ...prev,
                    [section.meta.id]: !prev[section.meta.id],
                  }));
                }}
                isEditMode={isEditMode}
                onSendMessage={onSendMessage}
              />
            ) : (
              <Box
                key={index}
                sx={{
                  // 78% from the mockup: the bubble hugs its content and stops
                  // well short of the column, so a long prompt never reads as
                  // wide as the reply under it.
                  maxWidth: isEditMode ? '100%' : '78%',
                  minWidth: isEditMode ? '100%' : undefined,
                  alignSelf: 'end',
                  borderRadius: '8px',
                }}
              >
                {!isEditMode ? (
                  <TruncatablePromptContent content={section.content} onSendMessage={onSendMessage} />
                ) : (
                  <EditModeContent
                    content={prompt}
                    onCancel={() => {
                      setIsEditMode(false);
                    }}
                    onEdit={newPrompt => {
                      if (onEdit) {
                        setIsEditMode(false);
                        onEdit(newPrompt);
                      }
                    }}
                  />
                )}
              </Box>
            )
          )}
          {/* Display all files (images and documents) */}
          {messageFiles.length > 0 && (
            <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1, mt: 1 }}>
              {/* Images */}
              {imageFiles.length > 0 && (
                <Box sx={{ display: 'flex', gap: '.5rem', flexWrap: 'wrap' }}>
                  <ErrorBoundary fallback={<p>Image failed to load.</p>}>
                    {imageFiles.map((file, index) => {
                      const imageUrl = file.fileUrl || file.presignedUrl || '';
                      return (
                        <ImageContainer
                          key={file.id}
                          // The id lets an image edit read the file by id, which a listing-only file refuses.
                          id={isListingOnly(file) ? undefined : file.id}
                          src={imageUrl}
                          alt={file.fileName}
                          imageAlts={allAlts}
                          index={index}
                          totalImages={allImages.length}
                          images={allImages}
                          onSendMessage={onSendMessage}
                          onNavigate={() => {}}
                          variant="thumbnail"
                          moderationStatus={file.moderationStatus}
                        />
                      );
                    })}
                  </ErrorBoundary>
                </Box>
              )}
              {/* Documents */}
              {messageFiles.filter(f => !f.mimeType?.startsWith('image/')).length > 0 && (
                <Box sx={{ display: 'flex', gap: '.5rem', flexWrap: 'wrap' }}>
                  {messageFiles
                    .filter(f => !f.mimeType?.startsWith('image/'))
                    .map(file => (
                      <Box
                        key={file.id}
                        data-testid="user-prompt-file-chip"
                        {...(canOpenFiles && {
                          component: 'button' as const,
                          type: 'button' as const,
                          title: file.fileName,
                          'aria-label': `Open ${file.fileName}`,
                          onClick: () => openFileInChatViewer(file, null),
                        })}
                        sx={{
                          font: 'inherit',
                          ...(canOpenFiles && {
                            cursor: 'pointer',
                            '&:hover': { backgroundColor: 'background.level2' },
                          }),
                          display: 'flex',
                          alignItems: 'center',
                          gap: 0.5,
                          p: 0.75,
                          borderRadius: '6px',
                          border: theme => `1px solid ${theme.palette.neutral.outlinedBorder}`,
                          backgroundColor: theme => theme.palette.background.level1,
                          maxWidth: '220px',
                        }}
                      >
                        <GetFileIcon file={file} size={20} />
                        <Typography
                          level="body-xs"
                          noWrap
                          sx={{
                            color: 'text.secondary',
                            maxWidth: '180px',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                          }}
                        >
                          {file.fileName}
                        </Typography>
                      </Box>
                    ))}
                </Box>
              )}
            </Box>
          )}
          {omittedFileCount > 0 && (
            <Typography
              level="body-xs"
              data-testid="user-prompt-omitted-files"
              sx={{
                color: 'text.tertiary',
                textAlign: 'right',
                maxWidth: '100%',
                // Tucked under the chips it belongs with, not a full section gap below them.
                mt: messageFiles.length > 0 ? -1 : 0,
              }}
            >
              {omittedFileCount === 1
                ? "1 attachment isn't shared with you"
                : `${omittedFileCount} attachments aren't shared with you`}
            </Typography>
          )}
          {/* Wrapper, not the button: MessageContent reveals .prompt-actions on message hover,
              and the button's own resting opacity has to compose with that. */}
          {!!onEdit && !isEditMode && (
            <Box className="prompt-actions">
              <EditButton
                onEdit={() => {
                  setIsEditMode(true);
                }}
              />
            </Box>
          )}
        </Box>
      </Box>
    );
  }

  return (
    <Box
      className="user-prompt"
      sx={{
        display: 'flex',
        flexDirection: 'column',
        width: '100%',
        gap: '0.5em',
      }}
    >
      <Box
        sx={theme => ({
          width: '100%',
          borderRadius: '8px',
          backgroundColor: theme.palette.mode === 'light' ? '#F4F7F9' : 'background.panel',
          position: 'relative',
        })}
      >
        {!isEditMode ? (
          <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 2 }}>
            <TruncatablePromptContent content={prompt} onSendMessage={onSendMessage} />

            {/* Edit button */}
            {!!onEdit && (
              <EditButton
                onEdit={() => {
                  setIsEditMode(true);
                }}
              />
            )}
          </Box>
        ) : (
          <EditModeContent
            content={prompt}
            onCancel={() => {
              setIsEditMode(false);
            }}
            onEdit={newPrompt => {
              if (onEdit) {
                setIsEditMode(false);
                onEdit(newPrompt);
              }
            }}
          />
        )}
      </Box>
    </Box>
  );
};

/**
 * Component for rendering snippet sections with their own expand/collapse state
 */
const SnippetSection: FC<{
  section: { content: string; meta: { id: string } };
  isExpanded: boolean;
  onToggle: () => void;
  isEditMode: boolean;
  onSendMessage?: UserPromptProps['onSendMessage'];
}> = ({ section, isExpanded, onToggle, isEditMode, onSendMessage }) => {
  const {
    needsTruncation,
    isExpanded: isTruncationExpanded,
    toggleExpanded,
    displayContent,
  } = useContentTruncation({
    content: section.content,
    isEnabled: !isExpanded, // Only truncate when not manually expanded
  });

  // If manually expanded via snippet toggle, show full content
  const contentToShow = isExpanded ? section.content : displayContent;

  return (
    <Box
      sx={{
        display: 'flex',
        alignItems: 'flex-start',
        justifyContent: 'flex-end',
        width: '100%',
        gap: 1,
      }}
    >
      <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1, pt: 1 }}>
        <IconButton size="sm" data-testid={`snippet-toggle-${section.meta.id}`} onClick={onToggle}>
          {isExpanded ? <KeyboardArrowUp /> : <KeyboardArrowDown />}
        </IconButton>
      </Box>

      {!isEditMode && (
        <Box sx={{ position: 'relative', flex: 1 }}>
          <Typography
            className="prompt-content"
            variant="soft"
            level="body-md"
            component="div"
            sx={theme => ({
              margin: 0,
              padding: 2,
              backgroundColor: theme.palette.mode === 'light' ? '#F4F7F9' : 'background.panel',
              borderRadius: '8px',
              color: 'text.primary',
              overflowX: 'auto',
              position: 'relative',
              '& p:last-child': { mb: '0 !important' },
            })}
          >
            <PromptContent content={contentToShow} onSendMessage={onSendMessage} />
          </Typography>

          {/* Only show expand button if not already manually expanded and truncation is needed */}
          {!isExpanded && (
            <ExpandCollapseButton
              needsTruncation={needsTruncation}
              isExpanded={isTruncationExpanded}
              onToggle={toggleExpanded}
            />
          )}
        </Box>
      )}
    </Box>
  );
};

export default UserPrompt;
