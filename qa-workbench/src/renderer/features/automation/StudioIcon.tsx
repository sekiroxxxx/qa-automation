const paths = {
  download: "M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4",
  sliders:
    "M3 6h4m4 0h10M3 12h10m4 0h4M3 18h5m4 0h9M7 4h4v4H7zM13 10h4v4h-4zM8 16h4v4H8z",
  refresh: "M3 11a9 9 0 1 1 3 8M3 5v6h6",
  list: "M9 6h12M9 12h12M9 18h12M3 6h1m-1 6h1m-1 6h1",
  pencil: "M4 20l4-1L21 6l-3-3L5 16z M15 6l3 3",
  down: "m6 9 6 6 6-6",
  next: "m9 6 6 6-6 6",
  back: "M20 12H4 M10 6l-6 6 6 6",
  arrow: "M4 12h16 M14 6l6 6-6 6",
  save: "M4 4h13l3 3v13H4z M8 4v6h8V4 M8 20v-6h8v6",
  play: "M7 4l12 8-12 8Z",
  cloud: "M20 12a4 4 0 0 0-3-6 6 6 0 0 0-11 3 5 5 0 0 0 0 10h2 M12 17l3 3 6-7",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0z M15 15l6 6",
  plus: "M12 5v14 M5 12h14",
  copy: "M8 7h12v14H8z M5 17H3V3h12v2",
  check: "m4 12 5 5L20 6",
  phone: "M7 2h10v20H7z M11 18h2",
  manual: "M4 3h15v18H4z M7 8h9 M7 12h7 M7 16h5",
  more: "M4 12h1 M11 12h1 M18 12h1",
  device: "M3 4h18v13H3z M12 17v3 M8 21h8",
  work: "M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z",
  library: "m3 8 9-5 9 5-9 5z M3 12l9 5 9-5 M3 16l9 5 9-5",
  history: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0z M12 7v6l4 2",
  environment: "M3 5h18v14H3z M3 9h18 M6 7h1",
  materials: "M3 6h7l2 2h9v12H3z",
};
export function StudioIcon({ name }: { name: keyof typeof paths }) {
  return (
    <svg
      className="studio-icon"
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinejoin="round"
      strokeLinecap="round"
    >
      <path d={paths[name]} />
    </svg>
  );
}
