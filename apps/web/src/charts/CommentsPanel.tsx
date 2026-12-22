import {
  COMMENT_MAX_LENGTH,
  type Annotation,
  type AnnotationAnchor,
  type Comment,
} from "@livecolab/shared";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { AlertIcon } from "../components/icons";
import { EmptyState, FailedState, LoadingSkeleton } from "../components/states";
import {
  placeRegion,
  regionFrom,
  type AnnotationPlaces,
  type AxisName,
} from "../render/annotations";
import { describeAnchor, type AnnotationState } from "./annotationMarks";
import type { AnnotationActions, AnnotationsView } from "./annotationStore";

// The Comments inspector (EXP-05, DESIGN.md): every thread of the chart, numbered like its marker,
// open ones first; the thread of a selected marker, its replies, and what its viewer may change.

/** A comment being started on the chart: its target, and the anchor sent with it. */
export interface CommentDraft {
  anchor: AnnotationAnchor;
  target: string;
}

const TIME_FORMAT = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

function timeText(iso: string): string {
  return TIME_FORMAT.format(new Date(iso));
}

/** A text box that is sent with its form, with its own label and error. */
function CommentField({
  label,
  value,
  onChange,
  focus = false,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  focus?: boolean;
}) {
  const id = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  // On the next frame: on a phone the Comments sheet opens in the same update and focuses its
  // own first control, and it must remember the chart, not this field, to return focus to.
  useEffect(() => {
    if (!focus) return;
    const frame = requestAnimationFrame(() => field.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [focus]);
  return (
    <div className="field">
      <label className="field-label" htmlFor={id}>
        {label}
      </label>
      <textarea
        ref={field}
        id={id}
        className="field-input comment-input"
        rows={3}
        maxLength={COMMENT_MAX_LENGTH}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </div>
  );
}

function FormError({ message }: { message: string | null }) {
  if (message === null) return null;
  return (
    <div className="form-error" role="alert">
      <AlertIcon />
      <p>{message}</p>
    </div>
  );
}

/** Sends `body` with `send`, keeping the text and showing the error when it is refused. */
function useSend() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (send: () => Promise<string | null>): Promise<boolean> => {
    setBusy(true);
    const refused = await send();
    setBusy(false);
    setError(refused);
    return refused === null;
  };
  return { busy, error, setError, run };
}

/** The first comment of a new thread, on a point or a range of the chart. */
function NewComment({
  draft,
  actions,
  onDone,
}: {
  draft: CommentDraft;
  actions: AnnotationActions;
  onDone: (createdId: string | null) => void;
}) {
  const headingId = useId();
  const [body, setBody] = useState("");
  const { busy, error, setError, run } = useSend();
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (body.trim() === "") {
      setError("Write a comment first.");
      return;
    }
    let created: string | null = null;
    const ok = await run(async () => {
      const result = await actions.create(draft.anchor, body);
      if ("error" in result) return result.error;
      created = result.id;
      return null;
    });
    if (ok) onDone(created);
  }
  return (
    <form className="comment-form" aria-labelledby={headingId} onSubmit={(e) => void submit(e)}>
      <h3 id={headingId} className="field-label">
        New comment
      </h3>
      <p className="meta">On {draft.target}</p>
      <CommentField label="Comment" value={body} onChange={setBody} focus />
      <FormError message={error} />
      <div className="comment-actions">
        <button type="submit" className="button button-primary" disabled={busy}>
          Post comment
        </button>
        <button type="button" className="button" onClick={() => onDone(null)}>
          Cancel
        </button>
      </div>
    </form>
  );
}

/**
 * The keyboard's way to a range: an axis and its two ends, from the categories or numbers the
 * chart shows; dragging across the chart fills in the same kind of range.
 */
function RangePicker({
  axes,
  onPick,
  onCancel,
}: {
  axes: AnnotationPlaces["axes"];
  onPick: (anchor: AnnotationAnchor) => void;
  onCancel: () => void;
}) {
  const headingId = useId();
  const [axis, setAxis] = useState<AxisName>("x");
  const [ends, setEnds] = useState<[string, string]>(["", ""]);
  const [error, setError] = useState<string | null>(null);
  const shown = axes[axis];
  const pick = (event: FormEvent) => {
    event.preventDefault();
    const [a, b] = ends.map((end) => (end === "" ? NaN : Number(end)));
    const anchor = regionFrom(axes, axis, a ?? NaN, b ?? NaN);
    if (anchor === null) {
      setError("Choose where the range starts and ends.");
      return;
    }
    onPick(anchor);
  };
  const endField = (index: 0 | 1, label: string) => {
    const set = (value: string) =>
      setEnds((current) => (index === 0 ? [value, current[1]] : [current[0], value]));
    return (
      <label className="field">
        <span className="field-label">{label}</span>
        {shown.kind === "category" ? (
          <select
            className="field-input"
            value={ends[index]}
            onChange={(event) => set(event.target.value)}
          >
            <option value="">Choose</option>
            {shown.labels.map((name, at) => (
              <option key={at} value={String(at)}>
                {name}
              </option>
            ))}
          </select>
        ) : (
          <input
            className="field-input"
            type="number"
            step="any"
            value={ends[index]}
            onChange={(event) => set(event.target.value)}
          />
        )}
      </label>
    );
  };
  return (
    <form className="comment-form" aria-labelledby={headingId} onSubmit={pick}>
      <h3 id={headingId} className="field-label">
        Comment on a range
      </h3>
      <label className="field">
        <span className="field-label">Axis</span>
        <select
          className="field-input"
          value={axis}
          onChange={(event) => {
            setAxis(event.target.value as AxisName);
            setEnds(["", ""]);
          }}
        >
          {(["x", "y"] as const).map((name) => (
            <option key={name} value={name}>
              {`${name.toUpperCase()} axis: ${axes[name].name}`}
            </option>
          ))}
        </select>
      </label>
      <div className="comment-range-ends">
        {endField(0, "From")}
        {endField(1, "To")}
      </div>
      <FormError message={error} />
      <div className="comment-actions">
        <button type="submit" className="button button-primary">
          Continue
        </button>
        <button type="button" className="button" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

/** One comment: its author, time, and text, or the placeholder a deleted one leaves. */
function CommentItem({
  comment,
  userId,
  isAdmin,
  actions,
}: {
  comment: Comment;
  userId: string | undefined;
  isAdmin: boolean;
  actions: AnnotationActions;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const { busy, error, setError, run } = useSend();
  if (comment.deleted) {
    return <li className="comment comment-deleted meta">Comment deleted</li>;
  }
  const own = comment.authorId !== null && comment.authorId === userId;
  async function save(event: FormEvent) {
    event.preventDefault();
    if (editing === null) return;
    if (editing.trim() === "") {
      setError("Write a comment first.");
      return;
    }
    if (await run(() => actions.edit(comment.id, editing))) setEditing(null);
  }
  return (
    <li className="comment">
      <div className="comment-head">
        <span className="comment-author">{comment.authorName ?? "Former member"}</span>
        <span className="meta">
          {timeText(comment.createdAt)}
          {comment.edited ? " · edited" : ""}
        </span>
      </div>
      {editing === null ? (
        <p className="comment-body">{comment.body}</p>
      ) : (
        <form className="comment-form" onSubmit={(e) => void save(e)}>
          <CommentField label="Edit comment" value={editing} onChange={setEditing} focus />
          <div className="comment-actions">
            <button type="submit" className="button button-primary" disabled={busy}>
              Save
            </button>
            <button type="button" className="button" onClick={() => setEditing(null)}>
              Cancel
            </button>
          </div>
        </form>
      )}
      <FormError message={error} />
      {editing === null && (own || isAdmin) ? (
        <div className="comment-actions">
          {own ? (
            <button type="button" className="button" onClick={() => setEditing(comment.body ?? "")}>
              Edit
            </button>
          ) : null}
          <button type="button" className="button" onClick={() => setConfirming(true)}>
            Delete
          </button>
        </div>
      ) : null}
      <ConfirmDialog
        open={confirming}
        title="Delete this comment?"
        confirmLabel="Delete comment"
        onCancel={() => setConfirming(false)}
        onConfirm={() => {
          setConfirming(false);
          void run(() => actions.removeComment(comment.id));
        }}
      >
        It is replaced by “Comment deleted” for everyone.
      </ConfirmDialog>
    </li>
  );
}

/** A thread: its comments in order, a reply box, and resolve, reopen, or delete. */
function Thread({
  annotation,
  userId,
  canEdit,
  isAdmin,
  actions,
}: {
  annotation: Annotation;
  userId: string | undefined;
  canEdit: boolean;
  isAdmin: boolean;
  actions: AnnotationActions;
}) {
  const [reply, setReply] = useState("");
  const [confirming, setConfirming] = useState(false);
  const sending = useSend();
  const changing = useSend();
  const mayResolve = canEdit || annotation.authorId === userId;
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (reply.trim() === "") {
      sending.setError("Write a reply first.");
      return;
    }
    if (await sending.run(() => actions.reply(annotation.id, reply))) setReply("");
  }
  const resolved = annotation.status === "resolved";
  return (
    <div className="thread-body">
      <ol className="comments-list" aria-label={`Comments in thread ${annotation.number}`}>
        {annotation.comments.map((comment) => (
          <CommentItem
            key={comment.id}
            comment={comment}
            userId={userId}
            isAdmin={isAdmin}
            actions={actions}
          />
        ))}
      </ol>
      <form className="comment-form" onSubmit={(e) => void submit(e)}>
        <CommentField label="Reply" value={reply} onChange={setReply} />
        <FormError message={sending.error} />
        <div className="comment-actions">
          <button type="submit" className="button button-primary" disabled={sending.busy}>
            Reply
          </button>
        </div>
      </form>
      {mayResolve ? (
        <div className="comment-actions thread-actions">
          <button
            type="button"
            className="button"
            disabled={changing.busy}
            onClick={() =>
              void changing.run(() =>
                actions.setStatus(annotation.id, resolved ? "open" : "resolved"),
              )
            }
          >
            {resolved ? "Reopen" : "Resolve"}
          </button>
          <button type="button" className="button" onClick={() => setConfirming(true)}>
            Delete thread
          </button>
        </div>
      ) : null}
      <FormError message={changing.error} />
      <ConfirmDialog
        open={confirming}
        title={`Delete thread ${annotation.number}?`}
        confirmLabel="Delete thread"
        onCancel={() => setConfirming(false)}
        onConfirm={() => {
          setConfirming(false);
          void changing.run(() => actions.remove(annotation.id));
        }}
      >
        Its marker and every comment in it are removed for everyone.
      </ConfirmDialog>
    </div>
  );
}

function ThreadItem({
  annotation,
  state,
  selected,
  onSelect,
  ...rest
}: {
  annotation: Annotation;
  state: AnnotationState;
  selected: boolean;
  onSelect: (id: string | null) => void;
  userId: string | undefined;
  canEdit: boolean;
  isAdmin: boolean;
  actions: AnnotationActions;
}) {
  const first = annotation.comments[0];
  const replies = annotation.comments.length - 1;
  const bodyId = useId();
  return (
    <li className={selected ? "thread thread-selected" : "thread"}>
      <button
        type="button"
        className="thread-summary"
        aria-expanded={selected}
        aria-controls={selected ? bodyId : undefined}
        onClick={() => onSelect(selected ? null : annotation.id)}
      >
        <span className="thread-number" aria-hidden="true">
          {annotation.number}
        </span>
        <span className="thread-text">
          <span className="visually-hidden">{`Comment ${annotation.number}: `}</span>
          <span className="thread-target">{state.target}</span>
          <span className="thread-excerpt">
            {first === undefined || first.deleted ? "Comment deleted" : first.body}
          </span>
          <span className="meta">
            {annotation.authorName}
            {replies > 0 ? ` · ${replies} ${replies === 1 ? "reply" : "replies"}` : ""}
          </span>
          {state.note === null ? null : <span className="thread-note">{state.note}</span>}
        </span>
      </button>
      {selected ? (
        <div id={bodyId}>
          <Thread annotation={annotation} {...rest} />
        </div>
      ) : null}
    </li>
  );
}

/** The Comments section of the chart editor's inspector. */
export function CommentsPanel({
  view,
  actions,
  states,
  axes,
  userId,
  canEdit,
  isAdmin,
  selected,
  onSelect,
  draft,
  onDraft,
  showResolved,
  onShowResolved,
}: {
  view: AnnotationsView;
  actions: AnnotationActions | null;
  states: ReadonlyMap<string, AnnotationState>;
  /** The chart's axes, for a range; null while it is not drawn. */
  axes: AnnotationPlaces["axes"] | null;
  userId: string | undefined;
  canEdit: boolean;
  isAdmin: boolean;
  selected: string | null;
  onSelect: (id: string | null) => void;
  draft: CommentDraft | null;
  /** A new comment's target, or null when it was posted (with its ID) or canceled. */
  onDraft: (draft: CommentDraft | null, created?: string) => void;
  showResolved: boolean;
  onShowResolved: (on: boolean) => void;
}) {
  const [picking, setPicking] = useState(false);
  const resolvedId = useId();
  const { annotations } = view;
  const open = annotations.filter(({ status }) => status === "open");
  const resolved = annotations.filter(({ status }) => status === "resolved");
  const list = (items: readonly Annotation[], label: string) =>
    items.length === 0 ? null : (
      <section className="threads" aria-label={label}>
        <h3 className="field-label">{label}</h3>
        <ul className="threads-list">
          {items.map((annotation) => (
            <ThreadItem
              key={annotation.id}
              annotation={annotation}
              state={states.get(annotation.id) ?? { target: "", note: null }}
              selected={annotation.id === selected}
              onSelect={onSelect}
              userId={userId}
              canEdit={canEdit}
              isAdmin={isAdmin}
              actions={actions as AnnotationActions}
            />
          ))}
        </ul>
      </section>
    );

  let threads;
  if (view.status === "loading") {
    threads = <LoadingSkeleton shape="table" label="Loading the comments" />;
  } else if (view.status === "failed") {
    threads = (
      <FailedState title="Could not load the comments" headingLevel={3}>
        Check your connection. They load again when it is back.
      </FailedState>
    );
  } else if (annotations.length === 0) {
    threads = (
      <EmptyState title="No comments yet" headingLevel={3}>
        Turn on Comment above the chart, then select a point or drag across a range.
      </EmptyState>
    );
  } else {
    threads = (
      <>
        {list(open, "Open")}
        {list(resolved, "Resolved")}
      </>
    );
  }

  return (
    <div className="comments-panel">
      <div className="comments-head">
        <label className="comments-toggle" htmlFor={resolvedId}>
          <input
            id={resolvedId}
            type="checkbox"
            checked={showResolved}
            onChange={(event) => onShowResolved(event.target.checked)}
          />
          Show resolved on the chart
        </label>
        {axes !== null && actions !== null && draft === null && !picking ? (
          <button type="button" className="button" onClick={() => setPicking(true)}>
            Comment on a range
          </button>
        ) : null}
      </div>
      {picking && axes !== null && draft === null ? (
        <RangePicker
          axes={axes}
          onCancel={() => setPicking(false)}
          onPick={(anchor) => {
            setPicking(false);
            const place = anchor.kind === "region" ? placeRegion(axes, anchor) : null;
            onDraft({ anchor, target: place?.text ?? describeAnchor(anchor, axes) });
          }}
        />
      ) : null}
      {draft !== null && actions !== null ? (
        <NewComment
          key={JSON.stringify(draft.anchor)}
          draft={draft}
          actions={actions}
          onDone={(created) => onDraft(null, created ?? undefined)}
        />
      ) : null}
      {threads}
    </div>
  );
}
