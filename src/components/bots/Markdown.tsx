import { memo, useMemo, type MouseEvent, type ReactNode } from "react";

import { isLocalUrl, openPreview } from "../../core/preview-store";
import { parseMarkdown, type MdBlock, type MdInline } from "./markdown-parse";

/** A page on this machine (the game's dev server a bot just started) opens
 * in the viewer dock, beside the chat, instead of the system browser. */
function onLinkClick(event: MouseEvent<HTMLAnchorElement>, href: string): void {
  if (isLocalUrl(href)) {
    event.preventDefault();
    openPreview({ kind: "url", url: href });
  }
}

function renderInline(nodes: MdInline[], keyPrefix: string): ReactNode[] {
  return nodes.map((node, index) => {
    const key = `${keyPrefix}.${index}`;
    switch (node.type) {
      case "text":
        return node.text;
      case "code":
        return (
          <code key={key} className="bot-md__code">
            {node.text}
          </code>
        );
      case "strong":
        return <strong key={key}>{renderInline(node.children, key)}</strong>;
      case "em":
        return <em key={key}>{renderInline(node.children, key)}</em>;
      case "link":
        // target=_blank: main's window-open handler hands http(s) to the
        // system browser and denies the in-app window — except a local page,
        // which the click sends to the viewer.
        return (
          <a
            key={key}
            href={node.href}
            target="_blank"
            rel="noreferrer"
            className="bot-md__link"
            onClick={(event) => onLinkClick(event, node.href)}
          >
            {renderInline(node.children, key)}
          </a>
        );
      default:
        return null;
    }
  });
}

function renderLines(lines: MdInline[][], key: string): ReactNode[] {
  return lines.flatMap((line, index) =>
    index === 0
      ? renderInline(line, `${key}.${index}`)
      : [<br key={`${key}.br${index}`} />, ...renderInline(line, `${key}.${index}`)],
  );
}

function renderBlock(block: MdBlock, index: number): ReactNode {
  const key = `b${index}`;
  switch (block.type) {
    case "heading": {
      const Tag = `h${block.level + 2}` as "h3" | "h4" | "h5";
      return (
        <Tag key={key} className={`bot-md__heading bot-md__heading--${block.level}`}>
          {renderInline(block.content, key)}
        </Tag>
      );
    }
    case "paragraph":
      return (
        <p key={key} className="bot-md__p">
          {renderLines(block.lines, key)}
        </p>
      );
    case "quote":
      return (
        <blockquote key={key} className="bot-md__quote">
          {renderLines(block.lines, key)}
        </blockquote>
      );
    case "list": {
      const items = block.items.map((item, itemIndex) => (
        <li
          key={`${key}.${itemIndex}`}
          style={item.depth ? { marginLeft: `${item.depth * 14}px` } : undefined}
        >
          {renderInline(item.content, `${key}.${itemIndex}`)}
        </li>
      ));
      return block.ordered ? (
        <ol key={key} className="bot-md__list" start={block.start}>
          {items}
        </ol>
      ) : (
        <ul key={key} className="bot-md__list">
          {items}
        </ul>
      );
    }
    case "code":
      return (
        <pre key={key} className="bot-md__pre" data-lang={block.lang || undefined}>
          <code>{block.text}</code>
        </pre>
      );
    case "rule":
      return <hr key={key} className="bot-md__rule" />;
    default:
      return null;
  }
}

/**
 * What a bot wrote, as Markdown. Only React elements come out of it (see
 * markdown-parse.ts), so the text can never inject markup into the app.
 */
export const Markdown = memo(function Markdown({
  text,
  className,
}: {
  text: string;
  className?: string;
}) {
  const blocks = useMemo(() => parseMarkdown(text), [text]);
  return (
    <div className={className ? `bot-md ${className}` : "bot-md"}>
      {blocks.map(renderBlock)}
    </div>
  );
});
