import { useEffect, useState } from 'react'
import { useAuth } from '@/app/AuthProvider'
import { displayName } from '@/lib/auth'
import { PLANS, fetchPlan, formatSize, switchToSilver, type PlanStatus } from '@/lib/plans'
import { SwitchToGoldDialog } from './SwitchToGoldDialog'
import './profile.css'

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : 'Something went wrong. Try again.'
}

export function ProfilePage() {
  const { user } = useAuth()
  // null until the plan has loaded
  const [status, setStatus] = useState<PlanStatus | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [goldOpen, setGoldOpen] = useState(false)

  useEffect(() => {
    fetchPlan()
      .then(setStatus)
      .catch((err: unknown) => setError(messageOf(err)))
  }, [])

  if (!user) return null

  async function goBackToSilver() {
    setBusy(true)
    setError(null)
    try {
      setStatus(await switchToSilver())
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setBusy(false)
    }
  }

  const plan = status ? PLANS[status.plan] : null
  const used = status?.storage_used_bytes ?? 0
  const total = status?.storage_bytes ?? 1
  const percent = Math.min(100, (used / total) * 100)
  const name = displayName(user)
  const initial = (user.first_name || user.email).charAt(0).toUpperCase()

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1 className="page-title">Profile</h1>
          <p className="page-sub">Your account and the plan it is on.</p>
        </div>
      </div>

      <div className="profile">
        <section className="card profile__card" aria-labelledby="profile-account">
          <div className="profile__who">
            <span className="profile__avatar" aria-hidden="true">
              {initial}
            </span>
            <div>
              <h2 className="profile__name" id="profile-account">
                {name}
              </h2>
              <p className="profile__muted">{user.email}</p>
            </div>
          </div>

          <dl className="profile__rows">
            <div className="profile__row">
              <dt>Name</dt>
              <dd>{name}</dd>
            </div>
            <div className="profile__row">
              <dt>Email</dt>
              <dd>{user.email}</dd>
            </div>
          </dl>
        </section>

        <section className="card profile__card" aria-labelledby="profile-plan">
          <div className="profile__plan-head">
            <div>
              <p className="eyebrow">Current plan</p>
              <h2 className="profile__plan-name" id="profile-plan">
                {plan ? plan.name : 'Plan'}
              </h2>
              {plan && <p className="profile__muted">{plan.price}</p>}
            </div>
            {status && (
              <span className={`badge profile__badge profile__badge--${status.plan}`}>{plan?.name}</span>
            )}
          </div>

          {!status && !error && <p className="profile__muted">Loading your plan…</p>}

          {status && (
            <>
              <dl className="profile__rows">
                <div className="profile__row">
                  <dt>Per recording</dt>
                  <dd>Up to {formatSize(status.max_video_bytes)}</dd>
                </div>
                <div className="profile__row">
                  <dt>Storage</dt>
                  <dd>
                    {formatSize(used)} of {formatSize(total)} used
                  </dd>
                </div>
              </dl>

              <div
                className="profile__meter"
                role="progressbar"
                aria-label="Storage used"
                aria-valuemin={0}
                aria-valuemax={total}
                aria-valuenow={used}
                aria-valuetext={`${formatSize(used)} of ${formatSize(total)}`}
              >
                <span style={{ width: `${percent}%` }} />
              </div>

              <div className="profile__actions">
                {status.plan === 'silver' ? (
                  <button type="button" className="btn btn--primary" onClick={() => setGoldOpen(true)}>
                    Switch to Gold
                  </button>
                ) : (
                  <button type="button" className="btn btn--ghost" onClick={goBackToSilver} disabled={busy}>
                    {busy ? 'Switching…' : 'Switch back to Silver'}
                  </button>
                )}
              </div>
            </>
          )}

          {error && (
            <p role="alert" className="profile__error">
              {error}
            </p>
          )}
        </section>
      </div>

      {goldOpen && (
        <SwitchToGoldDialog
          onSwitched={(next) => {
            setStatus(next)
            setGoldOpen(false)
          }}
          onClose={() => setGoldOpen(false)}
        />
      )}
    </div>
  )
}
