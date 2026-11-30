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
