import { StrictMode, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';

function Box({ draft, onDraft, note }: { draft: string; onDraft: (v: string) => void; note: number }) {
  const ref = useRef<HTMLTextAreaElement | null>(null);
  useLayoutEffect(() => {
    const el = ref.current!;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [draft]);
  return <textarea ref={ref} rows={1} aria-label="Message prompt" placeholder={`Ask ${note}`} value={draft} onChange={(e) => onDraft(e.target.value)} />;
}
function Page() {
  const [ready, setReady] = useState(false);
  const [draft, setDraft] = useState('');
  const [answers, setAnswers] = useState(0);
  useEffect(() => void fetch('/api/auth/status').then(() => setReady(true)), []);
  useEffect(() => {
    if (!ready) return;
    for (const p of ['/api/threads', '/api/providers/health', '/api/profiles', '/api/access', '/api/usage'])
      void fetch(p).then((r) => r.json()).then(() => setAnswers((n) => n + 1));
  }, [ready]);
  if (!ready) return <p>Loading…</p>;
  return <Box draft={draft} onDraft={setDraft} note={answers} />;
}
createRoot(document.getElementById('root')!).render(<StrictMode><Page /></StrictMode>);
