import React, { useRef, useState } from 'react';
import { useTweenedText } from '../live';

const defaultFormat = (v: number) => Math.round(v).toLocaleString('en-US');

/** Counter that glides between values instead of jumping. */
export const AnimatedNumber: React.FC<{
  value: number;
  format?: (v: number) => string;
  className?: string;
  durationMs?: number;
}> = ({ value, format = defaultFormat, className, durationMs }) => {
  const ref = useRef<HTMLSpanElement>(null);
  // Render the text once; afterwards the tween owns textContent.
  const [initial] = useState(() => format(value));
  useTweenedText(ref, value, format, durationMs);
  return (
    <span ref={ref} className={className}>
      {initial}
    </span>
  );
};
