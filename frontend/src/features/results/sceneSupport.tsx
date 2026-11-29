import { Component } from 'react'
import type { ReactNode } from 'react'

// Small pieces of the 3D view that do not need three.js, so the page can show them before the
// 3D code (loaded on demand) arrives.

/** What the view buttons can do to the 3D camera; filled in once the scene is up. */
export interface ViewControls {
  /** turn the view around the take by this many radians */
  turn(angle: number): void
  /** move the camera this many times as far from what it looks at */
  zoom(factor: number): void
  /** back to the starting view */
  reset(): void
}

/** True if the browser can draw 3D (WebGL); some locked-down or remote browsers can't. */
export function hasWebGL() {
  try {
    const canvas = document.createElement('canvas')
    return Boolean(canvas.getContext('webgl2') ?? canvas.getContext('webgl'))
  } catch {
    return false
  }
}

/** Keeps a 3D failure inside the view instead of taking the whole page down. */
export class SceneErrorBoundary extends Component<
  { children: ReactNode; onCrash?: () => void },
  { error: string | null }
> {
  state = { error: null as string | null }
  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
  componentDidCatch() {
    this.props.onCrash?.()
  }
  render() {
    if (this.state.error) {
      return (
        <div className="results__scene-message" role="alert">
          The 3D view stopped: {this.state.error}
        </div>
      )
    }
    return this.props.children
  }
}
