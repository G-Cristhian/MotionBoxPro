import { useState, type FormEvent } from 'react'
import { UserIcon } from '@/components/ui/Icons'
import { Modal } from '@/components/ui/Modal'
import { PLANS, switchToGold, type PlanStatus } from '@/lib/plans'

// Cards are issued for a few years ahead; the list starts at the current year
const YEARS_AHEAD = 15

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : 'Could not switch to Gold. Try again.'
}

/**
 * Asks for a card to switch to Gold. The server checks the number and expiry date, then drops the card:
 * nothing is charged and nothing is stored. The card fields are cleared again if the check fails.
 */
export function SwitchToGoldDialog({
  onSwitched,
  onClose,
}: {
  onSwitched: (status: PlanStatus) => void
  onClose: () => void
}) {
  const [cardNumber, setCardNumber] = useState('')
  const [expiryMonth, setExpiryMonth] = useState('')
  const [expiryYear, setExpiryYear] = useState('')
  const [cvc, setCvc] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function onSubmit(e: FormEvent) {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      const status = await switchToGold({
        card_number: cardNumber,
        expiry_month: Number(expiryMonth),
        expiry_year: Number(expiryYear),
        cvc,
      })
      onSwitched(status)
    } catch (err) {
      setError(messageOf(err))
      setCvc('')
      setBusy(false)
    }
  }

  return (
    <Modal
      title="Switch to Gold"
      subtitle={PLANS.gold.price}
      icon={<UserIcon size={20} />}
      // while the card is being checked, as the footer's Cancel
      closeDisabled={busy}
      onClose={onClose}
    >
      <form onSubmit={onSubmit}>
        <label className="field">
          <span className="field__label">Card number</span>
          <input
            className="input"
            inputMode="numeric"
            autoComplete="cc-number"
            placeholder="1234 5678 9012 3456"
            maxLength={23}
            required
            value={cardNumber}
            onChange={(e) => setCardNumber(e.target.value)}
          />
        </label>

        <div className="profile-expiry">
          <label className="field">
            <span className="field__label">Expiry month</span>
            <select
              className="select"
              autoComplete="cc-exp-month"
              required
              value={expiryMonth}
              onChange={(e) => setExpiryMonth(e.target.value)}
            >
              <option value="" disabled>
                Month
              </option>
              {Array.from({ length: 12 }, (_, i) => (
                <option key={i + 1} value={i + 1}>
                  {String(i + 1).padStart(2, '0')}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span className="field__label">Expiry year</span>
            <select
              className="select"
              autoComplete="cc-exp-year"
              required
              value={expiryYear}
              onChange={(e) => setExpiryYear(e.target.value)}
            >
              <option value="" disabled>
                Year
              </option>
              {Array.from({ length: YEARS_AHEAD }, (_, i) => {
                const year = new Date().getFullYear() + i

                return (
                  <option key={year} value={year}>
                    {year}
                  </option>
                )
              })}
            </select>
          </label>
          <label className="field">
            <span className="field__label">Security code</span>
            <input
              className="input"
              inputMode="numeric"
              autoComplete="cc-csc"
              maxLength={4}
              required
              value={cvc}
              onChange={(e) => setCvc(e.target.value)}
            />
          </label>
        </div>

        {error && (
          <p role="alert" className="pop__error">
            {error}
          </p>
        )}

        <div className="pop__foot">
          <div className="pop__btns">
            <button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>
              Cancel
            </button>
            <button type="submit" className="btn btn--primary" disabled={busy}>
              {busy ? 'Checking…' : 'Switch to Gold'}
            </button>
          </div>
        </div>
      </form>
    </Modal>
  )
}
