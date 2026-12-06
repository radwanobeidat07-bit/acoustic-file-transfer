/** Small stroke icons (inline SVG, currentColor). Decorative unless a label is given. */
import type { ReactNode } from 'react';

function Svg({ children, label, size = 18 }: { children: ReactNode; label?: string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" role={label ? 'img' : undefined} aria-label={label} aria-hidden={label ? undefined : true}>
      {children}
    </svg>
  );
}

export const IconHome = (p: { label?: string }) => <Svg {...p}><path d="M3 11.5 12 4l9 7.5" /><path d="M5.5 10v9.5h13V10" /></Svg>;
export const IconChat = (p: { label?: string }) => <Svg {...p}><path d="M4 5.5h16v10H9l-5 4z" /></Svg>;
export const IconNearby = (p: { label?: string }) => <Svg {...p}><circle cx="12" cy="12" r="2" /><path d="M7.8 7.8a6 6 0 0 0 0 8.4M16.2 7.8a6 6 0 0 1 0 8.4M5 5a10 10 0 0 0 0 14M19 5a10 10 0 0 1 0 14" /></Svg>;
export const IconLab = (p: { label?: string }) => <Svg {...p}><path d="M9 3.5h6M10 3.5v6L4.8 18.3A1.5 1.5 0 0 0 6.1 20.5h11.8a1.5 1.5 0 0 0 1.3-2.2L14 9.5v-6" /><path d="M7.5 14h9" /></Svg>;
export const IconSettings = (p: { label?: string }) => <Svg {...p}><circle cx="12" cy="12" r="3" /><path d="M12 2.8v2.4M12 18.8v2.4M4.2 7.5l2.1 1.2M17.7 15.3l2.1 1.2M4.2 16.5l2.1-1.2M17.7 8.7l2.1-1.2" /></Svg>;
export const IconLock = (p: { label?: string; size?: number }) => <Svg {...p}><rect x="5" y="10.5" width="14" height="9.5" rx="1.5" /><path d="M8 10.5V8a4 4 0 0 1 8 0v2.5" /></Svg>;
export const IconOpen = (p: { label?: string; size?: number }) => <Svg {...p}><rect x="5" y="10.5" width="14" height="9.5" rx="1.5" /><path d="M8 10.5V8a4 4 0 0 1 7.5-1.9" /></Svg>;
export const IconCheck = (p: { label?: string; size?: number }) => <Svg {...p}><path d="m5 12.5 4.5 4.5L19 7.5" /></Svg>;
export const IconSend = (p: { label?: string }) => <Svg {...p}><path d="M4 12 20 4l-6 16-2.5-6.5z" /></Svg>;
export const IconAttach = (p: { label?: string }) => <Svg {...p}><path d="m20 11.5-8.2 8.2a5 5 0 0 1-7.1-7.1l8.5-8.5a3.3 3.3 0 0 1 4.7 4.7l-8.5 8.5a1.7 1.7 0 0 1-2.4-2.4L15 7" /></Svg>;
export const IconBack = (p: { label?: string }) => <Svg {...p}><path d="M15 5 8 12l7 7" /></Svg>;
export const IconWave = (p: { label?: string; size?: number }) => <Svg {...p}><path d="M2 12h2l2-6 3 12 3-15 3 15 3-9 2 3h2" /></Svg>;
