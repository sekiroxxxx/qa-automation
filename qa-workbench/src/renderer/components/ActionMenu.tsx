import { useEffect, useRef, type ReactNode } from "react";

// Native disclosure keeps the trigger in tab order. An open menu owns Escape
// before any surrounding dialog. Commands that open a dialog retain focus.
export function ActionMenu({
  label,
  children,
  tone,
  onOpen,
}: {
  label: string;
  children: ReactNode;
  tone?: string;
  onOpen?: () => void;
}) {
  const ref = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    function outside(e: Event) {
      const root = ref.current;
      if (root?.open && !root.contains(e.target as Node)) root.open = false;
    }
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
    };
  }, []);
  return (
    <details
      ref={ref}
      className="more-menu connection"
      data-tone={tone}
      onToggle={(event) => {
        if (event.currentTarget === event.target && event.currentTarget.open)
          onOpen?.();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape" && e.currentTarget.open) {
          e.preventDefault();
          e.stopPropagation();
          e.currentTarget.open = false;
          e.currentTarget.querySelector("summary")?.focus();
        }
      }}
    >
      <summary>
        {label} <span aria-hidden>⌄</span>
      </summary>
      <div>{children}</div>
    </details>
  );
}
