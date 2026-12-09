import React from 'react';
import ReactMarkdown from 'react-markdown';
import rehypeSanitize from 'rehype-sanitize';
import remarkGfm from 'remark-gfm';
import ChatChartBlock from './ChatChartBlock';
import { highlightReactChildren } from './tcmHighlight';

interface ChatMarkdownRendererProps {
  content: string;
}

function safeUrl(url: string | undefined): string {
  if (!url) return '';
  const value = url.trim();
  if (value.startsWith('/') || value.startsWith('#')) return value;
  try {
    const parsed = new URL(value);
    if (['http:', 'https:', 'mailto:'].includes(parsed.protocol)) return value;
  } catch {
    return '';
  }
  return '';
}

export default function ChatMarkdownRenderer({ content }: ChatMarkdownRendererProps) {
  return (
    <div className="chatcore-markdown" data-testid="chatcore-markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[rehypeSanitize]}
        skipHtml
        urlTransform={safeUrl}
        components={{
          a: ({ href, children }) => {
            const safeHref = safeUrl(href);
            if (!safeHref) return <span>{children}</span>;
            return (
              <a href={safeHref} target="_blank" rel="noreferrer">
                {children}
              </a>
            );
          },
          p: ({ children }) => <p>{highlightReactChildren(children, 'p')}</p>,
          li: ({ children }) => <li>{highlightReactChildren(children, 'li')}</li>,
          blockquote: ({ children }) => <blockquote>{highlightReactChildren(children, 'bq')}</blockquote>,
          th: ({ children }) => <th>{highlightReactChildren(children, 'th')}</th>,
          td: ({ children }) => <td>{highlightReactChildren(children, 'td')}</td>,
          img: ({ alt }) => <span className="chatcore-markdown-image-block">{alt || '外部图片已隐藏'}</span>,
          table: ({ children }) => (
            <div className="chatcore-markdown-table-wrap">
              <table>{children}</table>
            </div>
          ),
          pre: ({ children }) => {
            const child = React.Children.toArray(children)[0];
            if (React.isValidElement<{ className?: string; children?: React.ReactNode }>(child)
              && child.props.className === 'language-tcm-chart') {
              return <ChatChartBlock raw={String(child.props.children ?? '').replace(/\n$/, '')} />;
            }
            return <pre>{children}</pre>;
          },
          code: ({ className, children }) => <code className={className}>{children}</code>,
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}
