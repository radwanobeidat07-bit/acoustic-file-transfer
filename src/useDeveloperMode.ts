import { useEffect, useState } from 'react';
import { developerMode, onDeveloperMode } from './diagFlags';

/** V9.3: whether Developer Mode is on (re-renders when it changes). */
export function useDeveloperMode(): boolean {
  const [on, setOn] = useState(developerMode);
  useEffect(() => onDeveloperMode(setOn), []);
  return on;
}
