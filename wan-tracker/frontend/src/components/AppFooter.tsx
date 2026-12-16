import { useEffect, useState } from 'react';
import { apiFetch } from '../utils';

const REPO = 'github.com/wan-tracker/luci-app-wan-tracker';

/** One-line page footer: running backend version (stamped by build.sh) + GitHub mark linking to the repo. */
export function AppFooter() {
  const [version, setVersion] = useState('');

  useEffect(() => {
    // Footer only — the repo link still renders if this fails.
    apiFetch<{ version: string }>('/api/version')
      .then((r) => setVersion(/^\d/.test(r.version) ? `v${r.version}` : r.version))
      .catch(() => {});
  }, []);

  // Negative top margin cancels most of <main>'s space-y gap so the footer adds ~one 12px line.
  return (
    <footer className="-mt-3 sm:-mt-4 flex items-center justify-center gap-1.5 text-[11px] leading-none font-mono text-[var(--v-text-3)]">
      {version && <span>{version}</span>}
      <a href={`https://${REPO}`} target="_blank" rel="noreferrer" title={REPO} aria-label="GitHub repository" className="hover:text-[var(--v-text-2)]">
        {/* GitHub mark (Octicons mark-github, MIT) */}
        <svg viewBox="0 0 16 16" className="w-3 h-3" fill="currentColor" aria-hidden="true">
          <path d="M8 0c4.42 0 8 3.58 8 8a8.013 8.013 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z" />
        </svg>
      </a>
    </footer>
  );
}
