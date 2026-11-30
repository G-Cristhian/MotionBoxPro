import { Fragment, useEffect, useLayoutEffect, useRef, useState, type FocusEvent } from 'react'
import { Link, NavLink, useLocation, useNavigate } from 'react-router-dom'
import { shortcutGroups } from './shortcuts'
import { useOutsideClick } from '@/components/ui/outsidePress'
import {
  ChevronRightIcon,
  CloseIcon,
  ContrastIcon,
  GearIcon,
  HelpIcon,
  KeyboardIcon,
  LogoMark,
  MoreIcon,
  SearchIcon,
  SignOutIcon,
  SpeakerIcon,
  UserIcon,
  WaveIcon,
} from '@/components/ui/Icons'
import { SyncSound } from '@/features/motions/SyncSound'
import { useAuth } from '@/app/AuthProvider'
import { useSettings } from '@/app/SettingsProvider'
import './TopNav.css'
import '@/components/ui/popout.css'

const THEME_LABEL = { system: 'System', light: 'Light', dark: 'Dark' } as const

// Home, Projects, Recordings, Streaming. Projects opens the motions-and-projects page (MotionsPage, mock-up A), so it
// stays marked on /motions, a motion and a project's page; Recordings is the recordings list (/recordings)
const LINKS: { to: string; label: string; also?: string[] }[] = [
  { to: '/home', label: 'Home' },
  { to: '/motions', label: 'Projects', also: ['/projects'] },
  { to: '/recordings', label: 'Recordings' },
  { to: '/streaming', label: 'Streaming' },
  { to: '/playground', label: 'Playground' },
]

/** Whether a top bar link is the page open now: its own pages, or the ones it stands for (`also`) */
function linkIsCurrent(link: { to: string; also?: string[] }, pathname: string) {
  const under = (base: string) => pathname === base || pathname.startsWith(`${base}/`)
  return under(link.to) || (link.also ?? []).some(under)
}

const FINE_POINTER = '(any-pointer: fine)'

// Leaving sheet mode needs this much spare width. The bar is shorter in sheet mode, so a page
// scrollbar can come and go with the mode, and without this the two could keep flipping each other.
const SHEET_EXIT_SLACK = 20

interface Layout {
  /** null until the first measurement; the CSS falls back to a media query until then */
  mode: 'full' | 'compact' | 'sheet' | null
  wordmark: boolean
}

/**
 * Every shortcut, grouped, the group for the page you are on first (shortcuts.ts). With `query`, only the
 * shortcuts whose keys, action or group name contain it (the Help panel's search).
 */
function ShortcutList({ query = '' }: { query?: string }) {
  const { pathname } = useLocation()
  const text = query.trim().toLowerCase()
  const groups = shortcutGroups(pathname)
    .map((g) =>
      !text || g.title.toLowerCase().includes(text)
        ? g
        : { ...g, shortcuts: g.shortcuts.filter((k) => `${k.keys} ${k.does}`.toLowerCase().includes(text)) },
    )
    .filter((g) => g.shortcuts.length > 0)
  if (groups.length === 0) return <p className="topnav__when">No shortcut matches “{query.trim()}”.</p>
  return (
    <div className="topnav__shortcutgroups">
      {groups.map((g) => (
        <section key={g.id} className="topnav__shortcutgroup" aria-labelledby={`keys-${g.id}`}>
          <h5 id={`keys-${g.id}`}>
            {g.title}
            {g.here && <span className="topnav__here"> (this page)</span>}
          </h5>
          {g.when && <p className="topnav__when">{g.when}</p>}
          <dl className="topnav__shortcuts">
            {g.shortcuts.map((k) => (
              <Fragment key={k.keys}>
                <dt>{k.keys}</dt>
                <dd>{k.does}</dd>
              </Fragment>
            ))}
          </dl>
        </section>
      ))}
    </div>
  )
}

export function TopNav() {
  const navigate = useNavigate()
  const { pathname } = useLocation()
  const { user, loading, logout } = useAuth()
  const [layout, setLayout] = useState<Layout>({ mode: null, wordmark: true })
  const [sheetOpen, setSheetOpen] = useState(false)
  const [popover, setPopover] = useState<'sound' | 'help' | 'account' | null>(null)
  const [soundOpen, setSoundOpen] = useState(false)
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  const [helpQuery, setHelpQuery] = useState('')
  const { settings } = useSettings()
  const [hasFinePointer, setHasFinePointer] = useState(() => window.matchMedia(FINE_POINTER).matches)

  const barRef = useRef<HTMLElement>(null)
  const fullRowRef = useRef<HTMLDivElement>(null)
  const compactRowRef = useRef<HTMLDivElement>(null)
  const sheetRowRef = useRef<HTMLDivElement>(null)
  const menuButtonRef = useRef<HTMLButtonElement>(null)
  const helpButtonRef = useRef<HTMLButtonElement>(null)
  const soundButtonRef = useRef<HTMLButtonElement>(null)
  const accountButtonRef = useRef<HTMLButtonElement>(null)
  const sheetRef = useRef<HTMLDivElement>(null)
  const firstSheetLinkRef = useRef<HTMLAnchorElement>(null)

  const displayName = user ? [user.first_name, user.last_name].filter(Boolean).join(' ') || user.email : ''
  const initial = (user?.first_name || user?.email || '?').charAt(0).toUpperCase()

  const closeSheet = () => {
    setSheetOpen(false)
    // the Sync sound section starts folded next time (scan 4 check)
    setSoundOpen(false)
    menuButtonRef.current?.focus()
  }

  const signOut = async () => {
    setPopover(null)
    closeSheet()
    await logout()
    navigate('/')
  }

  // Font scale and spacing settings change how wide the links are, so pick the mode by what fits.
  // Observing the rows as well as the bar picks up font loading and settings changes.
  useLayoutEffect(() => {
    const bar = barRef.current
    const rows = [fullRowRef.current, compactRowRef.current, sheetRowRef.current]
    if (!bar || rows.some((row) => !row)) return
    const needed = (row: Element | null) => Math.ceil(row?.getBoundingClientRect().width ?? 0)

    const measure = () => {
      const [full, compact, sheet] = rows.map(needed)
      const width = bar.clientWidth
      document.documentElement.style.setProperty('--topnav-height', `${bar.offsetHeight}px`)
      setLayout((previous) => {
        const available = previous.mode === 'sheet' ? width - SHEET_EXIT_SLACK : width
        const mode = available >= full ? 'full' : available >= compact ? 'compact' : 'sheet'
        const wordmark = mode === 'full' || (mode === 'sheet' && width >= sheet)
        return previous.mode === mode && previous.wordmark === wordmark ? previous : { mode, wordmark }
      })
    }

    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(bar)
    rows.forEach((row) => row && observer.observe(row))
    return () => {
      observer.disconnect()
      document.documentElement.style.removeProperty('--topnav-height')
    }
  }, [])

  useEffect(() => {
    const query = window.matchMedia(FINE_POINTER)
    const onChange = (event: MediaQueryListEvent) => setHasFinePointer(event.matches)
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [])

  // The sheet and the popovers belong to different modes, so a mode change closes whichever is open
  useEffect(() => {
    if (layout.mode === 'sheet') setPopover(null)
    else setSheetOpen(false)
  }, [layout.mode])

  useEffect(() => {
    if (sheetOpen) closeSheet()
  }, [pathname])

  // While the sheet is open: move focus into it, freeze the page behind it, and keep the
  // scrollbar's width as padding so the bar doesn't shift when the scrollbar goes away
  useEffect(() => {
    if (!sheetOpen) return
    const { body, documentElement } = document
    const main = document.getElementById('main')
    const scrollbarWidth = window.innerWidth - documentElement.clientWidth
    main?.setAttribute('inert', '')
    body.style.overflow = 'hidden'
    if (scrollbarWidth > 0) body.style.paddingRight = `${scrollbarWidth}px`
    firstSheetLinkRef.current?.focus()
    return () => {
      main?.removeAttribute('inert')
      body.style.overflow = ''
      body.style.paddingRight = ''
    }
  }, [sheetOpen])

  useEffect(() => {
    if (!sheetOpen) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        closeSheet()
        return
      }
      if (event.key !== 'Tab') return

      // Inert only covers <main>. This keeps Tab off the brand link, the skip link and the browser's own UI.
      const inside = sheetRef.current?.querySelectorAll<HTMLElement>('a[href], button') ?? []
      const focusable = [menuButtonRef.current, ...inside].filter((element): element is HTMLElement => !!element)
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      const active = document.activeElement as HTMLElement | null
      if (!active || !focusable.includes(active)) {
        event.preventDefault()
        first.focus()
      } else if (event.shiftKey && active === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && active === last) {
        event.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [sheetOpen])

  // a whole click outside the open menu and its button (pressed and released outside) closes it (outsidePress.ts)
  const popoverRef = useRef<HTMLDivElement>(null)
  useOutsideClick([popoverRef, soundButtonRef, helpButtonRef, accountButtonRef], () => setPopover(null), popover !== null)

  // An open panel takes keyboard focus (its first control, or itself), so Play is the next stop after the speaker
  // button rather than four Tabs away; focus leaving the panel closes it, so Tab never lands on controls hidden
  // under it (scan 4, F1; WCAG 2.2, 2.4.3 and 2.4.11)
  useEffect(() => {
    // the Help search starts empty each time the panel opens
    if (popover !== 'help') setHelpQuery('')
    if (!popover) return
    const panel = popoverRef.current
    // a control marked data-autofocus (Help's search) first; never the panel's close button, which sits first in it
    const first =
      panel?.querySelector<HTMLElement>('[data-autofocus]') ??
      panel?.querySelector<HTMLElement>('a[href]:not(.pop__close), button:not(.pop__close)')
    ;(first ?? panel)?.focus()
  }, [popover])

  /** the close button in a panel's header: closes it and gives focus back to the button that opened it */
  const closePanel = () => {
    const trigger = popover === 'sound' ? soundButtonRef : popover === 'help' ? helpButtonRef : accountButtonRef
    setPopover(null)
    trigger.current?.focus()
  }
  const panelClose = (
    <button type="button" className="pop__close" aria-label="Close" onClick={closePanel}>
      <CloseIcon size={15} />
    </button>
  )
  const triggers = [soundButtonRef, helpButtonRef, accountButtonRef]
  const onPanelBlur = (e: FocusEvent<HTMLDivElement>) => {
    const next = e.relatedTarget as Node | null
    if (!next) return // focus left the window or went nowhere: keep the panel
    if (e.currentTarget.contains(next) || triggers.some((t) => t.current?.contains(next))) return
    setPopover(null)
  }

  useEffect(() => {
    if (!popover) return
    const trigger = popover === 'sound' ? soundButtonRef : popover === 'help' ? helpButtonRef : accountButtonRef
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setPopover(null)
      trigger.current?.focus()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [popover])

  // The active link is bold, so measure them all that way or the bar could come up a few px short
  const measuredLinksAndActions = (
    <>
      <div className="topnav__links">
        {LINKS.map((link) => (
          <span key={link.to} className="topnav__link is-active">
            {link.label}
          </span>
        ))}
      </div>
      <div className="topnav__actions">
        <span className="iconbtn" />
        <span className="iconbtn" />
        <span className="iconbtn" />
        {user || loading ? <span className="avatar" /> : <span className="btn btn--ghost btn--sm">Log in</span>}
      </div>
    </>
  )

  return (
    <header className="topnav" ref={barRef} data-mode={layout.mode ?? undefined}>
      <div className="topnav__measure" aria-hidden="true">
        <div className="topnav__measure-row" ref={fullRowRef}>
          <span className="topnav__brand">
            <span className="topnav__measure-logo" />
            <span>MotionBoxPro</span>
          </span>
          {measuredLinksAndActions}
        </div>
        <div className="topnav__measure-row" ref={compactRowRef}>
          <span className="topnav__brand">
            <span className="topnav__measure-logo" />
          </span>
          {measuredLinksAndActions}
        </div>
        <div className="topnav__measure-row topnav__measure-row--sheet" ref={sheetRowRef}>
          <span className="topnav__brand">
            <span className="topnav__measure-logo" />
            <span className="topnav__wordmark">MotionBoxPro</span>
          </span>
          <span className="topnav__toggle" />
        </div>
      </div>

      {/* signed in, the logo goes to Home (Gianni, 2026-11-29: "The home logo is clickable and leads to nowhere") */}
      <Link to={user ? '/home' : '/'} className="topnav__brand" aria-label={layout.wordmark ? undefined : 'MotionBoxPro home'}>
        <LogoMark size={50} />
        {layout.wordmark && <span className="topnav__wordmark">MotionBoxPro</span>}
      </Link>

      <nav className="topnav__links" aria-label="Main">
        {LINKS.map((link) => {
          // a plain Link with its own marking: NavLink gives aria-current only on an exact match, so the Motions
          // tab on a project page (/projects/<id>) looked current but was not announced as such (scan 3, B-F7)
          const current = linkIsCurrent(link, pathname)
          return (
            <Link
              key={link.to}
              to={link.to}
              className={`topnav__link${current ? ' is-active' : ''}`}
              aria-current={current ? 'page' : undefined}
            >
              {link.label}
            </Link>
          )
        })}
      </nav>

      <div className="topnav__actions">
        {/* the sync sound, on every page, so anyone can play it before filming starts (Gianni, 2026-11-29: "1a") */}
        <button
          ref={soundButtonRef}
          className="iconbtn"
          aria-label="Sync sound"
          title="Sync sound"
          aria-expanded={popover === 'sound'}
          aria-controls="topnav-sound"
          onClick={() => setPopover(popover === 'sound' ? null : 'sound')}
        >
          <SpeakerIcon />
        </button>
        <button
          ref={helpButtonRef}
          className="iconbtn"
          aria-label="Help"
          aria-expanded={popover === 'help'}
          aria-controls="topnav-help"
          onClick={() => setPopover(popover === 'help' ? null : 'help')}
        >
          <HelpIcon />
        </button>
        <NavLink
          to="/settings"
          className="iconbtn"
          aria-label="Settings"
          onClick={() => setPopover(null)}
        >
          <GearIcon />
        </NavLink>
        {!loading &&
          (user ? (
            <button
              ref={accountButtonRef}
              className="avatar"
              aria-label={`Account — ${displayName}`}
              aria-expanded={popover === 'account'}
              aria-controls="topnav-account"
              onClick={() => setPopover(popover === 'account' ? null : 'account')}
            >
              {initial}
            </button>
          ) : (
            <Link className="btn btn--ghost btn--sm" to="/login">
              Log in
            </Link>
          ))}
      </div>

      <button
        ref={menuButtonRef}
        type="button"
        className="topnav__toggle"
        aria-label={sheetOpen ? 'Close menu' : 'Menu'}
        aria-expanded={sheetOpen}
        aria-controls="topnav-sheet"
        onClick={() => (sheetOpen ? closeSheet() : setSheetOpen(true))}
      >
        {sheetOpen ? <CloseIcon size={22} /> : <MoreIcon size={26} />}
      </button>

      {popover === 'sound' && (
        <div id="topnav-sound" ref={popoverRef} tabIndex={-1} onBlur={onPanelBlur} className="topnav__menu topnav__menu--wide pop-menu" role="dialog" aria-label="Sync sound">
          <div className="pop-panel__head">
            <WaveIcon size={20} />
            <h4>Sync sound</h4>
            {panelClose}
          </div>
          <div className="pop-panel__body">
            <SyncSound />
          </div>
        </div>
      )}

      {popover === 'help' && (
        <div id="topnav-help" ref={popoverRef} tabIndex={-1} onBlur={onPanelBlur} className="topnav__menu topnav__menu--help pop-menu" role="dialog" aria-label="Help and resources">
          <div className="pop-panel__head">
            <HelpIcon size={20} />
            <h4>Help &amp; resources</h4>
            {panelClose}
          </div>
          <div className="pop-panel__body">
            <label className="pop__search">
              <SearchIcon size={16} />
              <input
                className="input"
                type="search"
                placeholder="Search shortcuts"
                aria-label="Search shortcuts"
                value={helpQuery}
                data-autofocus
                onChange={(e) => setHelpQuery(e.target.value)}
              />
            </label>
            <p className="pop-menu__caption" style={{ padding: '0 0 6px' }}>
              <KeyboardIcon size={15} /> Keyboard shortcuts
            </p>
            <ShortcutList query={helpQuery} />
          </div>
        </div>
      )}

      {popover === 'account' && user && (
        <div id="topnav-account" ref={popoverRef} tabIndex={-1} onBlur={onPanelBlur} className="topnav__menu topnav__menu--account pop-menu" role="dialog" aria-label="Account">
          <div className="topnav__whoami">
            <span className="topnav__whoami-avatar" aria-hidden="true">
              {initial}
            </span>
            <span className="topnav__whoami-text">
              <strong>{displayName}</strong>
              <span>{user.email}</span>
            </span>
          </div>
          <div className="pop-menu__sep" role="separator" />
          <Link className="pop-menu__item" to="/profile" onClick={() => setPopover(null)}>
            <UserIcon />
            <span className="pop-menu__label">Profile and plan</span>
            <ChevronRightIcon size={16} />
          </Link>
          <Link className="pop-menu__item" to="/settings" onClick={() => setPopover(null)}>
            <GearIcon size={18} />
            <span className="pop-menu__label">Settings</span>
            <ChevronRightIcon size={16} />
          </Link>
          <Link className="pop-menu__item" to="/settings/accessibility" onClick={() => setPopover(null)}>
            <ContrastIcon />
            <span className="pop-menu__label">Appearance</span>
            <span className="pop-menu__end">
              {THEME_LABEL[settings.theme]}
              <ChevronRightIcon size={16} />
            </span>
          </Link>
          <button type="button" className="pop-menu__item" onClick={() => setPopover('help')}>
            <KeyboardIcon />
            <span className="pop-menu__label">Keyboard shortcuts</span>
            <ChevronRightIcon size={16} />
          </button>
          <div className="pop-menu__sep" role="separator" />
          <button type="button" className="pop-menu__item topnav__signout" onClick={signOut}>
            <SignOutIcon />
            <span className="pop-menu__label">Sign out</span>
          </button>
        </div>
      )}

      <div
        id="topnav-sheet"
        ref={sheetRef}
        className={`topnav__sheet${sheetOpen ? ' is-open' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label="Menu"
      >
        <div className="topnav__sheet-body">
          <nav aria-label="Main">
            <ul className="topnav__sheet-links">
              {LINKS.map((link, index) => (
                <li key={link.to}>
                  <Link
                    ref={index === 0 ? firstSheetLinkRef : undefined}
                    to={link.to}
                    className="topnav__sheet-link"
                    aria-current={linkIsCurrent(link, pathname) ? 'page' : undefined}
                    onClick={closeSheet}
                  >
                    <span className="topnav__sheet-label">{link.label}</span>
                    {linkIsCurrent(link, pathname) && (
                      <span className="topnav__sheet-current" aria-hidden="true">
                        Current page
                      </span>
                    )}
                  </Link>
                </li>
              ))}
            </ul>
          </nav>

          <div className="topnav__sheet-utilities">
            {user && (
              <NavLink to="/profile" className="topnav__sheet-utility" onClick={closeSheet}>
                Profile and plan
              </NavLink>
            )}
            <NavLink to="/settings" className="topnav__sheet-utility" onClick={closeSheet}>
              <GearIcon />
              Settings
            </NavLink>
            <button
              type="button"
              className="topnav__sheet-utility"
              aria-expanded={soundOpen}
              aria-controls="topnav-sheet-sound"
              onClick={() => setSoundOpen(!soundOpen)}
            >
              <SpeakerIcon />
              <span className="topnav__sheet-utility-label">Sync sound</span>
              <svg
                className="topnav__chevron"
                width="12"
                height="8"
                viewBox="0 0 12 8"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M1 1l5 5 5-5" />
              </svg>
            </button>
            {soundOpen && (
              <div id="topnav-sheet-sound" className="topnav__sheet-shortcuts">
                <SyncSound />
              </div>
            )}
            {hasFinePointer && (
              <>
                <button
                  type="button"
                  className="topnav__sheet-utility"
                  aria-expanded={shortcutsOpen}
                  aria-controls="topnav-sheet-shortcuts"
                  onClick={() => setShortcutsOpen(!shortcutsOpen)}
                >
                  <HelpIcon />
                  <span className="topnav__sheet-utility-label">Keyboard shortcuts</span>
                  <svg
                    className="topnav__chevron"
                    width="12"
                    height="8"
                    viewBox="0 0 12 8"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <path d="M1 1l5 5 5-5" />
                  </svg>
                </button>
                {shortcutsOpen && (
                  <div id="topnav-sheet-shortcuts" className="topnav__sheet-shortcuts">
                    <ShortcutList />
                  </div>
                )}
              </>
            )}
          </div>
        </div>

        {!loading &&
          (user ? (
            <div className="topnav__sheet-account">
              <span className="avatar" aria-hidden="true">
                {initial}
              </span>
              <div className="topnav__sheet-identity">
                <span className="topnav__sheet-name">{displayName}</span>
                <span className="topnav__sheet-email">{user.email}</span>
              </div>
              <button type="button" className="topnav__sheet-signout" onClick={signOut}>
                Sign out
              </button>
            </div>
          ) : (
            <Link className="topnav__sheet-login" to="/login" onClick={closeSheet}>
              Log in
            </Link>
          ))}
      </div>
    </header>
  )
}
