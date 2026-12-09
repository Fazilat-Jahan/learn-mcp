// The states every widget shares: waiting for the tool, and an error the user
// can read. role="status" and role="alert" make screen readers announce them.
export function Waiting({ what }: { what: string }) {
  return (
    <p className="status" role="status" aria-live="polite">
      Loading {what}…
    </p>
  );
}

export function ErrorNote({ message }: { message: string }) {
  return (
    <p className="status error" role="alert">
      {message}
    </p>
  );
}
