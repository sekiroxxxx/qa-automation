import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useId,
  useState,
  type ReactNode,
} from "react";
import { hasHostAccess } from "../browserBridge";
import { Feedback } from "./Feedback";

// A modal makes controls outside it inert, including the global stop button.
export const DialogTaskAction = createContext<ReactNode>(null);
export const DialogDraftSlot = createContext<HTMLElement | null>(null);

export function Dialog({
  title,
  children,
  onClose,
  wide = false,
  side = false,
  footer,
}: {
  title: string;
  children: ReactNode;
  onClose: () => void;
  wide?: boolean;
  side?: boolean;
  footer?: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const feedback = useContext(Feedback);
  const taskAction = useContext(DialogTaskAction);
  const [draftSlot, setDraftSlot] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    ref.current?.showModal();
    return () => {
      ref.current?.close();
      previous?.focus();
    };
  }, []);
  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      className={[
        "dialog",
        side ? "side-editor" : wide ? "wide" : "",
        footer ? "with-footer" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <header className="dialog-head">
        <h2 id={titleId}>{title}</h2>
        <button aria-label="关闭弹窗" onClick={onClose} className="icon-button">
          ×
        </button>
        {/* showModal focuses the first control. Never default to stopping a run. */}
        {taskAction}
      </header>
      <DialogDraftSlot.Provider value={draftSlot}>
        <div className="dialog-body">
          {feedback.error && (
            <div className="notice error-text" role="alert">
              {feedback.text}
            </div>
          )}
          {children}
        </div>
      </DialogDraftSlot.Provider>
      <div className="dialog-draft-slot" ref={setDraftSlot} />
      {footer && (
        <footer className="dialog-actions dialog-footer">{footer}</footer>
      )}
    </dialog>
  );
}

export function Empty({
  title,
  children,
}: {
  title: string;
  children?: ReactNode;
}) {
  return (
    <div className="empty">
      <span className="empty-symbol" aria-hidden="true">
        ＋
      </span>
      <h2>{title}</h2>
      {children}
    </div>
  );
}

export function PathInput({
  label,
  value,
  onChange,
  kind = "directory",
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  kind?: "file" | "directory";
}) {
  const input = useRef<HTMLInputElement>(null);
  const [picking, setPicking] = useState(false);
  const [pickError, setPickError] = useState("");
  async function choosePath() {
    const field = input.current;
    if (!field) return;
    const originalPath = field.value;
    setPicking(true);
    setPickError("");
    try {
      const path = await window.qa.pickPath(kind);
      if (path && input.current === field && field.value === originalPath)
        onChange(path);
    } catch (error) {
      if (input.current === field)
        setPickError(error instanceof Error ? error.message : String(error));
    } finally {
      if (input.current === field) setPicking(false);
    }
  }
  return (
    <label className="field">
      <span>{label}</span>
      <span className="path-input">
        <input
          ref={input}
          value={value}
          onChange={(event) => {
            setPickError("");
            onChange(event.target.value);
          }}
        />
        <button
          type="button"
          disabled={!hasHostAccess || picking}
          title={!hasHostAccess ? "浏览器中请手动填写路径" : undefined}
          onClick={() => void choosePath()}
        >
          {picking ? "选择中…" : "选择"}
        </button>
      </span>
      {pickError && (
        <small className="error-text" role="alert">
          {pickError}
        </small>
      )}
    </label>
  );
}
