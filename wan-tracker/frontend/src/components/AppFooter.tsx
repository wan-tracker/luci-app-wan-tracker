import { useEffect, useState } from 'react';
import { apiFetch } from '../utils';

const REPO = 'github.com/wan-tracker/luci-app-wan-tracker';

/** Page footer: running backend version (stamped by build.sh) + project repository. */
export function AppFooter() {
  const [version, setVersion] = useState('');

  useEffect(() => {
    // Footer only — the repo link still renders if this fails.
    apiFetch<{ version: string }>('/api/version')
      .then((r) => setVersion(/^\d/.test(r.version) ? `v${r.version}` : r.version))
      .catch(() => {});
  }, []);

  return (
    <footer className="pt-2 pb-1 text-center text-[11px] font-mono text-[var(--v-text-3)]">
      {version && <span>{version} · </span>}
      <a href={`https://${REPO}`} target="_blank" rel="noreferrer" className="hover:text-[var(--v-text-2)] hover:underline">
        {REPO}
      </a>
    </footer>
  );
}
