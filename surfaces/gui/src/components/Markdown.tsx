import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import { useTranslation } from "react-i18next";
import remarkGfm from "remark-gfm";
import { TaskChip } from "./TaskChip";
import { Icon } from "./Icon";
import { OpenUIBlock, hasOpenUIBlock, splitOpenUIBlocks } from "./OpenUIMessage";

// §34 (UX-016): the agent ends a deliverable turn with plain markdown —
// [Title](artifact:relative/path) — and the renderer turns it into a chip that opens the
// artifact viewer in place. Plumbing is a window event (the viewer lives in RightRail;
// this component renders deep inside the transcript): RightRail resolves the path against
// the session's artifact list, App un-hides the rail.
export const OPEN_ARTIFACT_EVENT = "ocw-open-artifact";

// Seventeenth pass: the lead mentions the board ONCE — [Board · 5 items](board:) — and the
// chip opens the drawer on its Board section. Same event plumbing as artifact chips: App
// un-hides the rail and bumps the key that expands the section.
export const OPEN_BOARD_EVENT = "ocw-open-board";

function BoardChip({ label }: { label: string }) {
  return (
    <button
      className="boardlink-chip"
      data-testid="board-chip"
      title="Open the board"
      onClick={() => window.dispatchEvent(new CustomEvent(OPEN_BOARD_EVENT))}
    >
      <Icon name="table" size={12} />
      <span>{label || "Board"}</span>
    </button>
  );
}

function ArtifactChip({ path, title }: { path: string; title: string }) {
  const { t } = useTranslation();
  let decodedPath = path;
  try {
    decodedPath = decodeURIComponent(path);
  } catch {
    // Literal percent signs are valid in filenames even when they are not URL encoding.
  }
  const file = decodedPath.split(/[\\/]/).pop() || decodedPath;
  return (
    <button
      className="art-chip"
      data-testid="artifact-chip"
      title={decodedPath}
      onClick={() =>
        window.dispatchEvent(
          new CustomEvent(OPEN_ARTIFACT_EVENT, { detail: { path: decodedPath } }),
        )
      }
    >
      <span className="art-chip-ico">
        <Icon name="file" size={14} />
      </span>
      <span className="art-chip-meta">
        <b>{title || file}</b>
        {title && title !== file && <span>{file}</span>}
      </span>
      <span className="art-chip-open">{t("rail.open")} ›</span>
    </button>
  );
}

function MarkdownChunk({ text }: { text: string }) {
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      // artifact:/board: are ours — keep them through the sanitizer (everything else gets
      // the default http/https/mailto policy).
      urlTransform={(url) =>
        url.startsWith("task:") || url.startsWith("artifact:") || url.startsWith("board:") ? url : defaultUrlTransform(url)
      }
      components={{
        a: ({ node: _n, href, children, ...props }) => {
          if (href?.startsWith("task:")) return <TaskChip id={href.slice(5)}>{children}</TaskChip>;
          if (href?.startsWith("artifact:")) {
            const title = Array.isArray(children) ? children.join("") : String(children ?? "");
            return <ArtifactChip path={href.slice("artifact:".length)} title={title} />;
          }
          if (href?.startsWith("board:")) {
            const label = Array.isArray(children) ? children.join("") : String(children ?? "");
            return <BoardChip label={label} />;
          }
          return (
            <a href={href} {...props} target="_blank" rel="noreferrer">
              {children}
            </a>
          );
        },
      }}
    >
      {text}
    </ReactMarkdown>
  );
}

// Assistant messages rendered as GitHub-flavored markdown (headings, lists, tables, code,
// links) plus hybrid weOPENUI interactive blocks (```openui ... ```). Links open externally —
// never navigate the app shell — except artifact:/board:/task: links.
export function Markdown({
  text,
  isStreaming = false,
  onAction,
}: {
  text: string;
  isStreaming?: boolean;
  onAction?: (message: string) => void;
}) {
  if (!hasOpenUIBlock(text)) {
    return (
      <div className="md">
        <MarkdownChunk text={text} />
      </div>
    );
  }
  const segments = splitOpenUIBlocks(text);
  return (
    <div className="md">
      {segments.map((seg, idx) =>
        seg.kind === "openui" ? (
          <OpenUIBlock
            key={`openui-${idx}`}
            code={seg.content}
            isStreaming={Boolean(isStreaming && !seg.closed)}
            onAction={onAction}
          />
        ) : (
          <MarkdownChunk key={`md-${idx}`} text={seg.content} />
        ),
      )}
    </div>
  );
}
