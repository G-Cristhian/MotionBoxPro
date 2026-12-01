// Which project a motion's breadcrumb names (issue #260). No React; tested in test/breadcrumb.test.ts.

/**
 * The project the motion page's breadcrumb names and links back to: the one the motion was opened from
 * (`?project=` in the address), when the motion is still in it; otherwise its first project, or none.
 */
export function crumbProject<P extends { uuid: string }>(projects: P[], fromProject: string | null): P | null {
  return projects.find((p) => p.uuid === fromProject) ?? projects[0] ?? null
}

/** A motion page's address, remembering the project it was opened from, if any. */
export function motionPath(motionId: string, fromProject?: string | null): string {
  return fromProject ? `/motions/${motionId}?project=${encodeURIComponent(fromProject)}` : `/motions/${motionId}`
}

/** One step of a breadcrumb: a link, or plain words when there is nowhere to go (the last is the page itself). */
export interface Crumb {
  label: string
  to?: string
}

// The first step is named after the top bar tab that opens the same page (/motions is the "Projects" tab), so the
// two never disagree about where you are (style fix 2026-11-30)
const PROJECTS_CRUMB: Crumb = { label: 'Projects', to: '/motions' }

/** The motion page's breadcrumb: Projects, the project it was opened from (if any), then the motion. */
export function motionCrumbs(motionName: string, project: { uuid: string; name: string } | null): Crumb[] {
  return [
    PROJECTS_CRUMB,
    ...(project ? [{ label: project.name, to: `/projects/${project.uuid}` }] : []),
    { label: motionName },
  ]
}

/** The results page's breadcrumb: Projects, the motion (plain "Motion" while it loads), then the version's results. */
export function resultsCrumbs(motionName: string | null, motionLink: string, versionNumber: string | null): Crumb[] {
  return [
    PROJECTS_CRUMB,
    motionName ? { label: motionName, to: motionLink } : { label: 'Motion' },
    { label: versionNumber ? `Version ${versionNumber} results` : 'Results' },
  ]
}
