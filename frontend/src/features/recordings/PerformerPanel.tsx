import { useEffect, useRef, useState, type FormEvent, type MouseEvent } from 'react'
import { createPerformer, listPerformers, updatePerformer, type Performer } from '@/lib/performers'

const NONE = ''
const NEW = 'new'
const HEIGHT_HINT_ID = 'performer-height-hint'

/** The editable details of a performer. Height is text while typing; empty means no height. */
interface Draft {
  full_name: string
  height: string
  email: string
  phone: string
}

/** What Save performer sends: a performer, or none with an own height */
export interface PerformerChoice {
  performer: number | null
  performer_height?: number | null
}

interface Props {
  performerId: number | null
  /** The motion's own height, used when it has no performer */
  performerHeight: number | null
  /** The logged-in user's name, used to pre-fill the name of a new performer */
  accountName: string
  /** Saves the choice (on the motion: one performer for every camera) and returns the own height kept */
  save: (choice: PerformerChoice) => Promise<{ performerHeight: number | null }>
  onSaved: () => void
  /** Called after the chosen performer's own details (name, height, contact) are saved, so a page that shows them can reload */
  onDetailsSaved?: () => void
}

/**
 * What's wrong with a performer's name and height as typed. Height is text; empty means none. A new
 * performer needs a height; an existing one's details don't (D-072: a performer's height is optional).
 */
function checkPerformer(name: string, height: string, heightRequired: boolean) {
  const value = Number(height)
  const result = {
    nameMissing: name.trim() === '',
    heightMissing: heightRequired && height === '',
    heightOutOfRange: height !== '' && (value < 1 || value > 2.5),
  }
  return { ...result, ok: !result.nameMissing && !result.heightMissing && !result.heightOutOfRange }
}

/** The line under a save button naming the required fields still empty, or null when none are. */
function missingMessage(check: ReturnType<typeof checkPerformer>) {
  const missing = [check.nameMissing && 'Full name', check.heightMissing && 'Height'].filter(Boolean)
  return missing.length ? `*Needs ${missing.join(' and ')} to be filled out before saving` : null
}

/** A red line under a save button; role="alert" so a screen reader reads it when it appears or changes. */
function SaveError({ message }: { message: string | null }) {
  if (!message) return null
  return (
    <p role="alert" style={{ color: 'var(--pink)', fontSize: 14 }}>
      {message}
    </p>
  )
}

/** The red star after a required field's label. Screen readers get aria-required on the input instead. */
function RequiredMark() {
  return (
    <span className="field__required" aria-hidden="true">
      *
    </span>
  )
}

/** Who performs in the motion: pick someone from your list, or add a new performer, then save. */
export function PerformerPanel({ performerId, performerHeight, accountName, save, onSaved, onDetailsSaved }: Props) {
  const [performers, setPerformers] = useState<Performer[] | null>(null)
  const [choice, setChoice] = useState<string>(performerId != null ? String(performerId) : NONE)
  const [savedId, setSavedId] = useState<number | null>(performerId)
  // The motion's own height: text while typing, empty means no height
  const [ownHeight, setOwnHeight] = useState(performerHeight != null ? String(performerHeight) : '')
  const [savedHeight, setSavedHeight] = useState<number | null>(performerHeight)
  const [name, setName] = useState(accountName)
  const [height, setHeight] = useState('')
  const [email, setEmail] = useState('')
  const [phone, setPhone] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState<Draft>({ full_name: '', height: '', email: '', phone: '' })
  const [detailsSaving, setDetailsSaving] = useState(false)

  const selected = performers?.find((p) => String(p.id) === choice) ?? null
  const ownHeightValue = ownHeight !== '' ? Number(ownHeight) : null
  const isSaved =
    choice === (savedId != null ? String(savedId) : NONE) && (choice !== NONE || ownHeightValue === savedHeight)
  const heightInvalid = choice === NONE && ownHeightValue != null && (ownHeightValue < 1 || ownHeightValue > 2.5)

  // A new performer, and the chosen performer's details, need a name and a height from 1.00 to 2.50 m.
  // Save stays clickable: a click with a problem saves nothing, marks the problem fields red and moves
  // focus to the first one. Each field's red is worked out from its current value, so it clears once fixed.
  const newCheck = checkPerformer(name, height, true)
  const detailsCheck = checkPerformer(draft.full_name, draft.height, false)
  const [newChecked, setNewChecked] = useState(false)
  const [detailsChecked, setDetailsChecked] = useState(false)
  // the details height field held text that isn't a number when Save details was pressed
  const [detailsHeightUnreadable, setDetailsHeightUnreadable] = useState(false)
  const newNameRef = useRef<HTMLInputElement>(null)
  const newHeightRef = useRef<HTMLInputElement>(null)
  const draftNameRef = useRef<HTMLInputElement>(null)
  const draftHeightRef = useRef<HTMLInputElement>(null)

  const formRef = useRef<HTMLFormElement>(null)
  const selectRef = useRef<HTMLSelectElement>(null)
  // What was picked before "Add new performer…", which Escape goes back to
  const choiceBeforeNewRef = useRef(choice)

  // While adding a new performer, Escape leaves that step instead of closing the dialog: the choice goes
  // back to what it was, the new performer's fields are cleared, and focus returns to the dropdown. It
  // listens in the capture phase on window, so it runs before the dialog's own Escape and stops it. It only
  // acts on keys pressed inside the dialog around this panel, or inside the panel when there's no dialog.
  useEffect(() => {
    if (choice !== NEW) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      const form = formRef.current
      const scope = form?.closest('[role="dialog"]') ?? form
      if (!scope || !(event.target instanceof Node) || !scope.contains(event.target)) return
      event.preventDefault()
      event.stopPropagation()
      setChoice(choiceBeforeNewRef.current)
      setNewChecked(false)
      setName(accountName)
      setHeight('')
      setEmail('')
      setPhone('')
      selectRef.current?.focus()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [choice, accountName])

  // The same while editing the chosen performer's details: Escape leaves the edit (like its Cancel button),
  // dropping the unsaved changes, and keeps the dialog open.
  useEffect(() => {
    if (!editing) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      const form = formRef.current
      const scope = form?.closest('[role="dialog"]') ?? form
      if (!scope || !(event.target instanceof Node) || !scope.contains(event.target)) return
      event.preventDefault()
      event.stopPropagation()
      setEditing(false)
      setDetailsChecked(false)
      selectRef.current?.focus()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [editing])

  useEffect(() => {
    listPerformers()
      .then(setPerformers)
      .catch((err: unknown) => setError(err instanceof Error ? err.message : 'Could not load performers.'))
  }, [])

  // Marks the new performer's problem fields red and focuses the first. Returns false when there was one.
  function checkNew() {
    if (choice !== NEW || newCheck.ok) return true
    setNewChecked(true)
    ;(newCheck.nameMissing ? newNameRef : newHeightRef).current?.focus()
    return false
  }

  // Runs before the browser's own checks (the height's min and max), which would otherwise stop the
  // submit with the browser's message instead of the red fields. Enter in a field clicks Save too.
  function onSaveClick(e: MouseEvent<HTMLButtonElement>) {
    if (!checkNew()) e.preventDefault()
  }

  async function onSave(e: FormEvent) {
    e.preventDefault()
    if (!checkNew()) return
    setSaving(true)
    setError(null)
    try {
      let target: number | null = null
      if (choice === NEW) {
        const created = await createPerformer({
          full_name: name.trim(),
          height_m: height ? Number(height) : null,
          email: email.trim(),
          phone: phone.trim(),
        })
        target = created.id
      } else if (choice !== NONE) {
        target = Number(choice)
      }

      // Refresh the list first, so a failure here can't report a save the server already made as unsaved
      setPerformers(await listPerformers())
      // With a performer only the performer is sent, so the motion's own height stays as it is
      const saved = await save(target == null ? { performer: null, performer_height: ownHeightValue } : { performer: target })
      setChoice(target == null ? NONE : String(target))
      setNewChecked(false)
      setSavedId(target)
      setSavedHeight(saved.performerHeight ?? null)
      setOwnHeight(saved.performerHeight != null ? String(saved.performerHeight) : '')
      // Save turns itself off once saved, which would drop focus out of the dialog: it goes to the dropdown
      selectRef.current?.focus()
      onSaved()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the performer.')
      // Save was off while saving, so focus may have dropped out of the panel: it goes to the dropdown
      selectRef.current?.focus()
    } finally {
      setSaving(false)
    }
  }

  function startEditing(p: Performer) {
    setDraft({
      full_name: p.full_name,
      height: p.height_m != null ? String(p.height_m) : '',
      email: p.email,
      phone: p.phone,
    })
    setDetailsChecked(false)
    setEditing(true)
  }

  // Saves the chosen performer's details. Separate from Save performer, which only assigns them to this motion.
  async function onSaveDetails() {
    if (!selected) return
    // A number field reports text it can't read ("1.75m", "175cm") as empty. Now that the height is optional
    // here, that would quietly erase the saved height, so it counts as an out-of-range height instead.
    const unreadableHeight = draftHeightRef.current?.validity.badInput ?? false
    if (!detailsCheck.ok || unreadableHeight) {
      setDetailsChecked(true)
      if (unreadableHeight) setDetailsHeightUnreadable(true)
      ;(detailsCheck.nameMissing ? draftNameRef : draftHeightRef).current?.focus()
      return
    }
    setDetailsSaving(true)
    setError(null)
    try {
      await updatePerformer(selected.id, {
        full_name: draft.full_name.trim(),
        height_m: draft.height ? Number(draft.height) : null,
        email: draft.email.trim(),
        phone: draft.phone.trim(),
      })
      // the details are saved: let the page reload before refreshing this list, which can fail on its own
      onDetailsSaved?.()
      setPerformers(await listPerformers())
      setEditing(false)
      // the details form, and the button that had focus, are gone: focus stays in the panel
      selectRef.current?.focus()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the performer details.')
    } finally {
      setDetailsSaving(false)
    }
  }

  // A missing or out-of-range name or height doesn't disable these: the click is what marks the fields red
  const canSave = !saving && performers !== null && !isSaved && !heightInvalid
  const canSaveDetails = !detailsSaving

  return (
    <form className="performer-panel" onSubmit={onSave} ref={formRef}>
      <label className="field">
        <span className="field__label">Performer</span>
        <select
          ref={selectRef}
          className="select"
          value={choice}
          disabled={performers === null}
          onChange={(e) => {
            if (e.target.value === NEW && choice !== NEW) choiceBeforeNewRef.current = choice
            setChoice(e.target.value)
            setNewChecked(false)
            setEditing(false)
          }}
          // On a closed select, Chrome on Windows and Linux makes these keys pick the next option at once,
          // which switches the step below on every press. They open the list instead, where the arrows
          // only move the highlight until Enter. Keys pressed while the list is open never reach the page.
          onKeyDown={(e) => {
            if (!['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End'].includes(e.key)) return
            try {
              e.currentTarget.showPicker()
              e.preventDefault()
            } catch {
              // a browser without showPicker on selects: the key keeps its normal job (changing the choice)
            }
          }}
        >
          <option value={NONE}>No performer</option>
          {performers?.map((p) => (
            <option key={p.id} value={String(p.id)}>
              {p.full_name}
            </option>
          ))}
          <option value={NEW}>Add new performer…</option>
        </select>
      </label>

      {/* Always mounted so screen readers announce the change; display: contents leaves no grid gap when empty */}
      <div role="status" style={{ display: 'contents' }}>
        {!isSaved && <p style={{ color: 'var(--muted)', fontSize: 13 }}>Unsaved</p>}
      </div>

      {(choice === NONE || selected) && (
        <div className="performer-panel__height">
          <label className="field">
            <span className="field__label">Performer height (m)</span>
            {selected ? (
              <input
                className="input"
                type="number"
                readOnly
                placeholder="Not set"
                value={selected.height_m ?? ''}
                aria-describedby={HEIGHT_HINT_ID}
              />
            ) : (
              <input
                className="input"
                type="number"
                min="1"
                max="2.5"
                step="0.01"
                placeholder="e.g. 1.75"
                value={ownHeight}
                aria-invalid={heightInvalid}
                onChange={(e) => setOwnHeight(e.target.value)}
              />
            )}
          </label>
          {selected && (
            <p id={HEIGHT_HINT_ID} style={{ color: 'var(--muted)', fontSize: 13 }}>
              {selected.height_m != null ? `From ${selected.full_name}. ` : `${selected.full_name} has no height. `}
              {!editing && (
                <button type="button" className="linkbtn" onClick={() => startEditing(selected)}>
                  {selected.height_m != null ? 'Edit details' : 'Add height'}
                </button>
              )}
            </p>
          )}
          {heightInvalid && (
            <p role="alert" style={{ color: 'var(--pink)', fontSize: 14 }}>
              Height must be between 1.00 and 2.50 m.
            </p>
          )}
        </div>
      )}

      {selected && editing && (
        <div className="performer-panel__details">
          <label className="field">
            <span className="field__label">
              Full name
              <RequiredMark />
            </span>
            <input
              ref={draftNameRef}
              className="input"
              aria-required="true"
              aria-invalid={detailsChecked && detailsCheck.nameMissing}
              value={draft.full_name}
              onChange={(e) => setDraft({ ...draft, full_name: e.target.value })}
            />
          </label>
          <label className="field">
            {/* optional here, as on the server (D-072); only a new performer must have one */}
            <span className="field__label">Height (m)</span>
            <input
              ref={draftHeightRef}
              className="input"
              type="number"
              min="1"
              max="2.5"
              step="0.01"
              placeholder="e.g. 1.75"
              aria-invalid={
                detailsChecked && (detailsCheck.heightMissing || detailsCheck.heightOutOfRange || detailsHeightUnreadable)
              }
              value={draft.height}
              onChange={(e) => {
                setDraft({ ...draft, height: e.target.value })
                setDetailsHeightUnreadable(false)
              }}
            />
          </label>
          {detailsChecked && detailsHeightUnreadable && (
            <p role="alert" style={{ color: 'var(--pink)', fontSize: 14 }}>
              Height must be a number of metres, like 1.75.
            </p>
          )}
          {detailsChecked && detailsCheck.heightOutOfRange && (
            <p role="alert" style={{ color: 'var(--pink)', fontSize: 14 }}>
              Height must be between 1.00 and 2.50 m.
            </p>
          )}
          <label className="field">
            <span className="field__label">Email</span>
            <input
              className="input"
              type="email"
              value={draft.email}
              onChange={(e) => setDraft({ ...draft, email: e.target.value })}
            />
          </label>
          <label className="field">
            <span className="field__label">Phone</span>
            <input
              className="input"
              type="tel"
              value={draft.phone}
              onChange={(e) => setDraft({ ...draft, phone: e.target.value })}
            />
          </label>
          <div className="performer-panel__actions">
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              disabled={!canSaveDetails}
              onClick={onSaveDetails}
            >
              {detailsSaving ? 'Saving…' : 'Save details'}
            </button>
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              onClick={() => {
                setEditing(false)
                selectRef.current?.focus()
              }}
            >
              Cancel
            </button>
          </div>
          <SaveError message={detailsChecked ? missingMessage(detailsCheck) : null} />
        </div>
      )}

      {choice === NEW && (
        <>
          <label className="field">
            <span className="field__label">
              Full name
              <RequiredMark />
            </span>
            <input
              ref={newNameRef}
              className="input"
              aria-required="true"
              aria-invalid={newChecked && newCheck.nameMissing}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <label className="field">
            <span className="field__label">
              Height (m)
              <RequiredMark />
            </span>
            <input
              ref={newHeightRef}
              className="input"
              type="number"
              min="1"
              max="2.5"
              step="0.01"
              placeholder="e.g. 1.75"
              aria-required="true"
              aria-invalid={newChecked && (newCheck.heightMissing || newCheck.heightOutOfRange)}
              value={height}
              onChange={(e) => setHeight(e.target.value)}
            />
          </label>
          {newChecked && newCheck.heightOutOfRange && (
            <p role="alert" style={{ color: 'var(--pink)', fontSize: 14 }}>
              Height must be between 1.00 and 2.50 m.
            </p>
          )}
          <label className="field">
            <span className="field__label">Email</span>
            <input className="input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
          </label>
          <label className="field">
            <span className="field__label">Phone</span>
            <input className="input" type="tel" value={phone} onChange={(e) => setPhone(e.target.value)} />
          </label>
        </>
      )}

      {error && (
        <p role="alert" style={{ color: 'var(--pink)', fontSize: 14 }}>
          {error}
        </p>
      )}

      <button type="submit" className="btn btn--ghost btn--sm" disabled={!canSave} onClick={onSaveClick}>
        {saving ? 'Saving…' : 'Save performer'}
      </button>
      <SaveError message={choice === NEW && newChecked ? missingMessage(newCheck) : null} />
    </form>
  )
}
