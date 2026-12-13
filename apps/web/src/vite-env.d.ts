/// <reference types="vite/client" />

interface Window {
  /** Development-only test hook, see Editor.tsx. */
  __collab?: {
    editorText(): string;
    crdtText(): string;
    status(): string;
    pending(): number;
  };
}
