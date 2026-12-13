import { useState } from 'react';

export function ShareButton() {
  const [copied, setCopied] = useState(false);
  const share = async () => {
    const url = window.location.href;
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setTimeout(() => setCopied(false), 1_800);
    } catch {
      window.prompt('Copy this link to share the document:', url);
    }
  };
  return (
    <button type="button" className="button button-primary" onClick={() => void share()}>
      {copied ? 'Link copied' : 'Share'}
    </button>
  );
}
