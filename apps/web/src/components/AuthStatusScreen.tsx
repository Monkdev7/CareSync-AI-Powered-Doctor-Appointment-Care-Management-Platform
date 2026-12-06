import { Activity } from "lucide-react";

interface Props {
  kind: "loading" | "unavailable";
  onRetry?: () => void;
  onSignOut?: () => void;
}

/**
 * Full-page screen shown instead of a protected page while the saved session is
 * being restored, or when the server could not be reached to confirm it.
 */
export default function AuthStatusScreen({ kind, onRetry, onSignOut }: Props) {
  return (
    <div style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", padding: 24, background: "var(--bg)" }}>
      <div className="card" style={{ maxWidth: 380, width: "100%", textAlign: "center", padding: 32 }} role="status" aria-live="polite" data-testid={`auth-${kind}`}>
        <Activity size={22} style={{ color: "var(--accent)", marginBottom: 12 }} aria-hidden="true" />
        {kind === "loading" ? (
          <>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 10 }}>
              <span className="spinner" aria-hidden="true" />
              <span style={{ fontWeight: 600 }}>Restoring your session…</span>
            </div>
          </>
        ) : (
          <>
            <h1 className="section-title" style={{ marginBottom: 6 }}>We can't reach CareSync right now</h1>
            <p className="text-muted text-sm" style={{ marginBottom: 16 }}>You're still signed in. Check your connection and try again.</p>
            <div className="flex gap-sm" style={{ justifyContent: "center" }}>
              <button type="button" className="btn btn-primary btn-sm" onClick={onRetry}>Try again</button>
              <button type="button" className="btn btn-outline btn-sm" onClick={onSignOut}>Sign out</button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
