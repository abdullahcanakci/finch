/** Icons from the approved mock-ups. All decorative: the control that holds one carries the label. */
import type { ReactNode } from "react";

interface IconProps {
  size?: number;
}

function Stroke({ size = 22, width = 1.8, children }: IconProps & { width?: number; children: ReactNode }) {
  return (
    <svg aria-hidden="true" focusable="false" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={width} strokeLinecap="round" strokeLinejoin="round">
      {children}
    </svg>
  );
}

export const MonitorsIcon = (props: IconProps) => <Stroke {...props}><path d="M3 12h4l3-8 4 16 3-8h4" /></Stroke>;
export const ProjectsIcon = (props: IconProps) => <Stroke {...props}><path d="M3 7h7l2 2h9v10H3z" /></Stroke>;
export const AlertsIcon = (props: IconProps) => <Stroke {...props}><path d="M6 17v-6a6 6 0 0 1 12 0v6l2 2H4l2-2zM10 21.5h4" /></Stroke>;
export const AgentsIcon = (props: IconProps) => <Stroke {...props}><path d="M5 7l5 5-5 5M12 17h7" /></Stroke>;
export const PlusIcon = (props: IconProps) => <Stroke size={20} width={2.2} {...props}><path d="M12 5v14M5 12h14" /></Stroke>;
export const CloseIcon = (props: IconProps) => <Stroke size={18} {...props}><path d="M6 6l12 12M18 6L6 18" /></Stroke>;
