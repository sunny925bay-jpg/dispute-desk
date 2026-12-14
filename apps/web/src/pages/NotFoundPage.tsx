import { useEffect } from 'react';
import { Link } from 'react-router';

export function NotFoundPage() {
  useEffect(() => {
    document.title = 'Not found · Dispute Desk';
  }, []);
  return (
    <>
      <h1>Page not found</h1>
      <p>
        <Link to="/disputes">Go to the dispute list</Link>
      </p>
    </>
  );
}
