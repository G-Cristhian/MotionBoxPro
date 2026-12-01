import { Link } from 'react-router-dom'
import { AuthLayout } from '@/features/auth/AuthPages'
import { SyncSound } from './SyncSound'

/**
 * The sync sound without signing in (issue #259): a helper's spare phone, used as the speaker because it is not
 * filming, opens this page and plays the chirp. The same player as the top bar's Sync sound panel.
 */
export function SyncSoundPage() {
  return (
    <AuthLayout
      title="Sync sound"
      footer={
        <>
          Have an account? <Link to="/login">Log in</Link>
        </>
      }
    >
      <SyncSound showPublicLink={false} />
    </AuthLayout>
  )
}
