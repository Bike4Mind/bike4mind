import { useMemo, type ReactNode } from 'react';
import { classifyLink, parseMarkdown, type MarkdownInline } from '@bike4mind/common/status';

interface Policy {
  linkHosts: readonly string[];
  supportEmail?: string | null;
}

function renderInline(nodes: MarkdownInline[], policy: Policy): ReactNode[] {
  return nodes.map((node, index) => {
    switch (node.type) {
      case 'text':
        return node.value;
      case 'break':
        return <br key={index} />;
      case 'code':
        return <code key={index}>{node.value}</code>;
      case 'strong':
        return <strong key={index}>{renderInline(node.children, policy)}</strong>;
      case 'em':
        return <em key={index}>{renderInline(node.children, policy)}</em>;
      case 'link': {
        // The parser already applied the policy; checking again keeps the renderer safe on its own.
        const decision = classifyLink(node.href, policy);
        if (!decision.allowed) return <span key={index}>{renderInline(node.children, policy)}</span>;
        return (
          <span key={index}>
            <a href={decision.href} rel="noopener noreferrer nofollow" target="_blank">
              {renderInline(node.children, policy)}
            </a>
            <span className="su-host"> ({decision.host})</span>
          </span>
        );
      }
    }
  });
}

/** Incident text as React elements: never HTML, and links only for hosts the page allows. */
export function Markdown({ source, linkHosts, supportEmail }: { source: string } & Policy) {
  const blocks = useMemo(() => parseMarkdown(source, { linkHosts, supportEmail }), [source, linkHosts, supportEmail]);
  const policy = { linkHosts, supportEmail };
  return (
    <div className="su-markdown">
      {blocks.map((block, index) => {
        if (block.type === 'paragraph') return <p key={index}>{renderInline(block.children, policy)}</p>;
        const items = block.items.map((item, i) => <li key={i}>{renderInline(item, policy)}</li>);
        return block.ordered ? (
          <ol key={index} start={block.start}>
            {items}
          </ol>
        ) : (
          <ul key={index}>{items}</ul>
        );
      })}
    </div>
  );
}
