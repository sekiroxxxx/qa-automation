import { useEffect, useRef, useState, type ReactNode } from "react";

import { StudioIcon } from "./StudioIcon";

export function CreatorDirectory({
  children,

  task = false,
  context,
}: {
  children: ReactNode;

  task?: boolean;
  context: string;
}) {
  const [open, setOpen] = useState(false);
  const drawer = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const wide = matchMedia("(min-width: 761px)");
    const close = () => {
      if (wide.matches) setOpen(false);
    };
    wide.addEventListener("change", close);
    return () => wide.removeEventListener("change", close);
  }, []);
  useEffect(() => setOpen(false), [context]);
  useEffect(() => {
    const el = drawer.current;
    if (open) el?.showModal();
    else el?.close();
  }, [open]);
  const name = task ? "版本目录" : "目录";
  return (
    <aside
      className={
        task ? "creator-directory" : "creator-directory studio-directory"
      }
    >
      <div className="directory-brand">
        <button
          type="button"
          aria-haspopup="dialog"
          aria-label="打开目录"
          className="directory-trigger"
          onClick={() => setOpen(true)}
        >
          <StudioIcon name="list" />
          {name}
        </button>
      </div>
      {open ? (
        <dialog
          ref={drawer}
          aria-label={name}
          className="directory-drawer"
          onCancel={(e) => {
            e.preventDefault();
            setOpen(false);
          }}
          onClick={(e) => {
            const hit = e.target as HTMLElement;
            if (
              hit.closest(
                ".case-tree-leaf button,.build-version-list li>button,.v4-version button,.studio-hit,.studio-platform-open,.close-drawer",
              )
            )
              setOpen(false);
            if (
              e.target === e.currentTarget &&
              e.clientX > e.currentTarget.getBoundingClientRect().right
            )
              setOpen(false);
          }}
        >
          <header>
            <strong>{name}</strong>
            <button
              type="button"
              className="close-drawer"
              aria-label="收起目录"
            >
              ×
            </button>
          </header>
          <div className="directory-body">{children}</div>
        </dialog>
      ) : (
        <div className="directory-body">{children}</div>
      )}
    </aside>
  );
}
