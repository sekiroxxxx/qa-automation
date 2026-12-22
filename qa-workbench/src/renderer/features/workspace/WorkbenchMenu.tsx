import { createContext, useContext, useId, type ReactNode } from "react";

export const WorkbenchActions = createContext<ReactNode>(null);

export function WorkbenchMenu({
  title = "Creator 构建",
  caption = "自动化测试",
  children,
}: {
  title?: string;
  caption?: string;
  children?: ReactNode;
}) {
  const id = useId(),
    links = useContext(WorkbenchActions);
  return (
    <>
      <button
        type="button"
        className="workspace-brand"
        aria-label="工作台菜单"
        popoverTarget={id}
        title="工作台菜单"
      >
        <svg
          aria-hidden="true"
          viewBox="0 0 42 42"
          fill="none"
          strokeLinejoin="round"
        >
          <path
            d="M21 2 39 12 21 22 3 12Z"
            fill="#ecde50"
            stroke="#2e2e2c"
            strokeWidth="1.8"
          />
          <path
            d="M3 16 20 25.5V40L3 30.4zM23 25.5 39 16v14.4L23 40z"
            fill="currentColor"
          />
          <path
            d="m28 27 7-4m-7 9 7-4"
            stroke="var(--panel)"
            strokeWidth="1.7"
          />
          <path
            d="m10 8.3 18 10M16 5l18 10"
            stroke="#2e2e2c"
            strokeWidth="1.5"
          />
        </svg>
        <span>
          <strong>{title}</strong>
          <small>{caption}</small>
        </span>
        <span aria-hidden="true">⌄</span>
      </button>
      <div
        role="navigation"
        className="workspace-popover"
        id={id}
        popover="auto"
        aria-label="工作台导航"
        onClick={(e) => {
          if ((e.target as HTMLElement).closest("button"))
            e.currentTarget.hidePopover();
        }}
      >
        {links}
        {children}
      </div>
    </>
  );
}
