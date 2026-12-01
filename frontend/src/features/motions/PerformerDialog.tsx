import { useAuth } from '@/app/AuthProvider'
import { UserIcon } from '@/components/ui/Icons'
import { Modal } from '@/components/ui/Modal'
import { displayName } from '@/lib/auth'
import { setMotionPerformer } from '@/lib/motions'
import { PerformerPanel } from '@/features/recordings/PerformerPanel'
// the performer form's styles live with the recording page
import '@/features/recordings/recordings.css'

interface Props {
  motionId: string
  /** the motion's performer now, and its own height (used without a performer) */
  performerId: number | null
  performerHeight: number | null
  onSaved: () => void
  onClose: () => void
}

/**
 * Sets who performs in the motion: one performer, or a height, for every camera at once (Gianni,
 * 2026-11-29: "it would be the same performer for all of them. It should be a performer per motion").
 */
export function PerformerDialog({ motionId, performerId, performerHeight, onSaved, onClose }: Props) {
  const { user } = useAuth()

  return (
    <Modal
      title="Performer"
      subtitle="Who is in this motion. The render uses their height for every camera."
      icon={<UserIcon size={20} />}
      onClose={onClose}
    >
      <PerformerPanel
        performerId={performerId}
        performerHeight={performerHeight}
        accountName={user ? displayName(user) : ''}
        save={async (choice) => {
          const motion = await setMotionPerformer(motionId, choice)
          return { performerHeight: motion.performer_height }
        }}
        onSaved={onSaved}
        onDetailsSaved={onSaved}
        // shares the panel's footer, so Done sits beside Save performer and Save stays the last, primary button
        secondaryAction={
          <button type="button" className="btn btn--ghost" onClick={onClose}>
            Done
          </button>
        }
      />
    </Modal>
  )
}
