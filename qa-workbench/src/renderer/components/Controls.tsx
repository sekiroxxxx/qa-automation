import type { ComponentProps, ReactNode } from "react";
type IconProps = Omit<ComponentProps<"button">, "aria-label"> & {
  label: string;
};
export function IconButton({
  label,
  title = label,
  className = "",
  ...props
}: IconProps) {
  return (
    <button
      type="button"
      className={"icon-button " + className}
      title={title}
      aria-label={label}
      {...props}
    />
  );
}

export function Segmented<T extends string | boolean>({
  label,
  value,
  options,
  onChange,
  className = "",
}: {
  label: string;
  value: T | undefined;
  options: readonly (readonly [T, ReactNode])[];
  onChange: (value: T) => void;
  className?: string;
}) {
  return (
    <div role="group" aria-label={label} className={"segmented " + className}>
      {options.map(([id, text]) => (
        <button
          key={String(id)}
          type="button"
          aria-pressed={value === id}
          onClick={() => onChange(id)}
        >
          {text}
        </button>
      ))}
    </div>
  );
}

export function SearchField({
  value,
  onChange,
  placeholder,
  label = placeholder,
  icon,
  className = "",
}: {
  value: string;
  onChange: (query: string) => void;
  placeholder: string;
  label?: string;
  icon: ReactNode;
  className?: string;
}) {
  return (
    <label className={"search-field " + className}>
      {icon}
      <input
        type="search"
        aria-label={label}
        placeholder={placeholder}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </label>
  );
}
