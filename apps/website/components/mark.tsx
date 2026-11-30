/**
 * The Roster mark, inlined.
 *
 * Geometry is copied verbatim from `assets/brand/svg/mark.svg` — same viewBox,
 * same two paths, same order (accent counter underneath, letterform on top with
 * the counter knocked out by `evenodd`). The single change is the letterform
 * fill: `mark.svg` and `mark-inverse.svg` differ in nothing but that colour, so
 * taking it from `currentColor` reproduces either master exactly rather than
 * inventing a third drawing.
 *
 * It is inlined rather than served as a file because the brand guide asks for
 * "the mark SVG plus live text" in a site header, and because a header logo on
 * the critical path is not worth a second request for 471 bytes.
 */
export function RosterMark({ className }: { className?: string }) {
  return (
    <svg
      viewBox="15 12 66 72"
      className={className}
      // Every placement on this page sits beside the live word "Roster", so a
      // label here would make screen readers announce the name twice.
      aria-hidden="true"
      focusable="false"
    >
      <path fill="#FF4A1C" d="M33 28L55 28C62 28 65 31 65 35C65 39 62 42 55 42L33 42Z" />
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        fill="currentColor"
        d="M15 12L57 12C71 12 79 21 79 35C79 49 71 58 57 58L81 84L57 84L33 60L33 84L15 84Z M33 28L55 28C62 28 65 31 65 35C65 39 62 42 55 42L33 42Z"
      />
    </svg>
  );
}
