import { Component } from 'react'

import type { ReactNode } from 'react'

import { AlertTriangle } from 'lucide-react'

interface State {
  error: Error | null
}

/**
 * Root error boundary: no single bad row or render bug may blank the whole
 * app — show a designed error state with a reload action instead.
 */
export default class ErrorBoundary extends Component<{ children: ReactNode }, State> {
  state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  componentDidCatch(error: Error, info: { componentStack?: string }): void {
    // the UI shows a generic message; the real error stays in the console log
    console.error('Sightline hit an unexpected error:', error, info.componentStack ?? '')
  }

  render(): ReactNode {
    if (this.state.error) {
      return (
        <main className="boot-screen">
          <div className="empty-state" role="alert">
            <div className="empty-icon"><AlertTriangle size={26} /></div>
            <h2>Something went wrong</h2>
            <p>Something went wrong in this screen. The details were logged; reloading usually fixes it.</p>
            <button type="button" className="btn btn-primary" onClick={() => window.location.reload()}>
              Reload Sightline
            </button>
          </div>
        </main>
      )
    }
    return this.props.children
  }
}
