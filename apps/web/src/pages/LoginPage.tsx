import { useEffect, useRef, useState } from 'react';
import type { ComponentProps } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { ApiError, ServerWakingError } from '../api/client';
import { useLogin } from '../api/hooks';
import { useRouteFocus } from '../components/useRouteFocus';
import styles from './LoginPage.module.css';

type OnSubmit = NonNullable<ComponentProps<'form'>['onSubmit']>;

export function LoginPage() {
  const login = useLogin();
  const navigate = useNavigate();
  const location = useLocation();
  const state = location.state as { from?: string; expired?: boolean } | null;
  const from = state?.from ?? '/disputes';
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const errorRef = useRef<HTMLDivElement>(null);
  useRouteFocus();

  useEffect(() => {
    document.title = 'Sign in · Dispute Desk';
  }, []);
  useEffect(() => {
    if (login.error) errorRef.current?.focus();
  }, [login.error]);

  const onSubmit: OnSubmit = (e) => {
    e.preventDefault();
    login.mutate(
      { username, password },
      {
        onSuccess: () => {
          void navigate(from, { replace: true });
        },
      },
    );
  };

  const message =
    login.error instanceof ApiError
      ? login.error.status === 429
        ? 'Too many failed attempts. Please wait a few minutes and try again.'
        : login.error.status === 401
          ? 'Wrong username or password.'
          : login.error.message
      : login.error instanceof ServerWakingError
        ? 'The server is waking up. Please try again in a moment.'
        : login.error
          ? 'Something went wrong.'
          : null;

  return (
    <>
      <main id="main" className={styles.wrap}>
        <h1>Sign in to Dispute Desk</h1>
        {state?.expired && !login.error ? (
          <p role="status" className={styles.notice}>
            Your session has ended. Please sign in again to continue.
          </p>
        ) : null}
        <form className={styles.form} onSubmit={onSubmit} noValidate>
          {message ? (
            <div ref={errorRef} tabIndex={-1} role="alert" className={styles.error}>
              {message}
            </div>
          ) : null}
          <div className="field">
            <label htmlFor="username">Username</label>
            <input
              id="username"
              name="username"
              autoComplete="username"
              required
              value={username}
              onChange={(e) => {
                setUsername(e.target.value);
              }}
            />
          </div>
          <div className="field">
            <label htmlFor="password">Password</label>
            <input
              id="password"
              name="password"
              type="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
              }}
            />
          </div>
          <button type="submit" className="button" disabled={login.isPending}>
            {login.isPending ? 'Signing in…' : 'Sign in'}
          </button>
        </form>
      </main>
    </>
  );
}
