/** The project's colour as a dot. Decorative: the project's name is always next to it. */
export function ProjectDot({ color, size = 9 }: { color: string; size?: number }) {
  return <span className="project-dot" aria-hidden="true" style={{ width: size, height: size, background: color }} />;
}
