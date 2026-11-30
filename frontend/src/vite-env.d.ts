/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Backend API base URL (src/lib/api.ts); defaults to http://localhost:8000 */
  readonly VITE_API_URL?: string
  /** Django accounts API (src/lib/auth.ts); defaults to http://localhost:8000 */
  readonly VITE_DJANGO_URL?: string
  /**
   * Development only: a per-frame quality file (out3d.quality.json) the take results view shows
   * for a version the server has no stored quality file for, when the frame count matches.
   */
  readonly VITE_QUALITY_SAMPLE_URL?: string
  /** Development only: `npm run dev` signs this account in when there is no session (AuthProvider.tsx) */
  readonly VITE_DEV_EMAIL?: string
  readonly VITE_DEV_PASSWORD?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
