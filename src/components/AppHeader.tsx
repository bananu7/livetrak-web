import { Me, hasRole } from '../api'
import './AppHeader.css'

export type HeaderPage = 'sessions' | 'songs' | 'review' | 'upload' | 'jobs';

export type AppHeaderProps = {
    me: Me,
    page: HeaderPage,
    onSignOut: () => void,
}

const current = (on: boolean) => on ? { 'aria-current': 'page' as const } : {};

// The bar across the top of every page: where you are, what
// you may do (reviewing suggestions and upload for editors, the worker for admins) and who you are.
export function AppHeader({ me, page, onSignOut }: AppHeaderProps) {
    return (
        <header className="appHeader">
            <div className="hd">
                <a className="brand" href="#/">
                    <svg viewBox="0 0 28 28" aria-hidden="true">
                        <rect x="1" y="1" width="26" height="26" rx="6" fill="#0E395E" />
                        <g stroke="#76a4cd" strokeWidth="2" strokeLinecap="round"><path d="M8 6v16M14 6v16M20 6v16" /></g>
                        <g fill="#fff">
                            <rect x="5" y="15" width="6" height="3" rx="1" />
                            <rect x="11" y="9" width="6" height="3" rx="1" />
                            <rect x="17" y="13" width="6" height="3" rx="1" />
                        </g>
                    </svg>
                    livetrak-web
                </a>
                <nav className="tabs" aria-label="Main">
                    <a href="#/" {...current(page === 'sessions')}>Sessions</a>
                    <a href="#/songs" {...current(page === 'songs')}>Songs</a>
                    {hasRole(me, 'editor') &&
                        <a href="#/review" title="Song suggestions to accept or refuse" {...current(page === 'review')}>Review</a>}
                </nav>
                <div className="spacer" />
                <div className="actions">
                    {hasRole(me, 'editor') &&
                        <a className="btn primary" href="#/upload" title="Upload a session" {...current(page === 'upload')}>
                            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                <path d="M8 11V2M4.5 5.5 8 2l3.5 3.5M2.5 10.5v3h11v-3" />
                            </svg>
                            <span className="lbl">Upload session</span>
                        </a>}
                    {hasRole(me, 'admin') &&
                        <a className="btn" href="#/admin/jobs" title="The analysis worker: its queue, every session's state, and the controls" {...current(page === 'jobs')}>
                            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                <path d="M1.5 8h3l2-5 3 10 2-5h3" />
                            </svg>
                            <span className="lbl">Worker</span>
                        </a>}
                    <div className="user">
                        <span className="avatar" aria-hidden="true">{me.name.slice(0, 1).toUpperCase()}</span>
                        <span className="uname">{me.name}</span>
                        <button className="btn ghost" type="button" title="Sign out" onClick={onSignOut}>
                            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                <path d="M6 2.5H3v11h3M10.5 5 13.5 8l-3 3M13.5 8H6" />
                            </svg>
                            <span className="lbl">Sign out</span>
                        </button>
                    </div>
                </div>
            </div>
        </header>
    );
}
