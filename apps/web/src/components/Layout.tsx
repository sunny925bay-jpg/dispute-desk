import { NavLink, Outlet, useNavigate } from 'react-router';
import { useLogout, useSession } from '../api/hooks';
import styles from './Layout.module.css';

export function Layout() {
  const session = useSession();
  const logout = useLogout();
  const navigate = useNavigate();
  return (
    <>
      <a className="skip-link" href="#main">
        Skip to main content
      </a>
      <header className={styles.header}>
        <div className={styles.inner}>
          <span className={styles.brand}>Dispute Desk</span>
          <nav aria-label="Main">
            <ul className={styles.nav}>
              <li>
                <NavLink
                  to="/disputes"
                  className={({ isActive }) => (isActive ? styles.active : '')}
                >
                  Disputes
                </NavLink>
              </li>
              <li>
                <NavLink to="/ledger" className={({ isActive }) => (isActive ? styles.active : '')}>
                  Ledger
                </NavLink>
              </li>
            </ul>
          </nav>
          {session.data ? (
            <div className={styles.user}>
              <span>
                Signed in as <strong>{session.data.username}</strong>
              </span>
              <button
                type="button"
                className="button secondary"
                onClick={() => {
                  logout.mutate(undefined, {
                    onSettled: () => {
                      void navigate('/login', { replace: true });
                    },
                  });
                }}
              >
                Sign out
              </button>
            </div>
          ) : null}
        </div>
      </header>
      <main id="main" tabIndex={-1} className={styles.main}>
        <Outlet />
      </main>
    </>
  );
}
