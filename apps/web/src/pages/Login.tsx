import { useState } from "react";
import { useAuth } from "../context/AuthContext";
import { Link, Navigate, useLocation } from "react-router-dom";
import { Activity, Shield, Calendar, Brain } from "lucide-react";
import { homePath, postLoginPath } from "../context/auth.logic";
import AuthStatusScreen from "../components/AuthStatusScreen";

export default function Login() {
  const { login, user, status } = useAuth();
  const location = useLocation();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); setError(""); setLoading(true);
    // On success the auth status becomes "authenticated" and the redirect below runs.
    try { await login(email, password); } catch (err: any) { setError(err.message); } finally { setLoading(false); }
  };

  // A saved session is still being confirmed: wait rather than flash the form.
  if (status === "restoring") return <AuthStatusScreen kind="loading" />;
  // Already signed in (e.g. a refresh on /login, or just signed in): go to the portal.
  if (status === "authenticated" && user && homePath(user) !== "/login") {
    return <Navigate to={postLoginPath((location.state as { from?: unknown } | null)?.from, user)} replace />;
  }

  return (
    <div className="auth-wrap login-page">
      <aside className="auth-left login-brand" aria-label="About CareSync">
        <div className="login-deco" aria-hidden="true"><span className="login-ring login-ring-1"/><span className="login-ring login-ring-2"/><span className="login-grid"/></div>
        <div className="login-brand-inner">
          <div className="login-logo"><span className="login-logo-mark" aria-hidden="true"><Activity size={20}/></span><span className="login-logo-text">CareSync</span></div>
          <h1 className="login-headline">Appointments and follow-up care, in one place.</h1>
          <p className="login-tagline">AI-powered healthcare appointment and follow-up management platform.</p>
          <ul className="features login-features">
            <li><span className="login-feature-icon" aria-hidden="true"><Shield size={16}/></span>Secure appointment booking</li>
            <li><span className="login-feature-icon" aria-hidden="true"><Brain size={16}/></span>AI-assisted visit summaries</li>
            <li><span className="login-feature-icon" aria-hidden="true"><Calendar size={16}/></span>Medication reminders & scheduling</li>
          </ul>
          <p className="login-audience">For patients, doctors and clinic administrators.</p>
        </div>
      </aside>
      <main className="auth-right login-panel">
        <div className="auth-form login-card">
          <h2>Welcome back</h2>
          <p className="sub">Sign in to your CareSync account to continue.</p>
          {error && <div className="alert alert-error" role="alert">{error}</div>}
          <form onSubmit={submit}>
            <div className="form-group"><label className="form-label" htmlFor="login-email">Email</label><input id="login-email" value={email} onChange={e=>setEmail(e.target.value)} type="email" autoComplete="email" placeholder="you@example.com" required/></div>
            <div className="form-group"><label className="form-label" htmlFor="login-password">Password</label><input id="login-password" value={password} onChange={e=>setPassword(e.target.value)} type="password" autoComplete="current-password" placeholder="Enter your password" required/></div>
            <button className="btn btn-primary btn-block btn-lg login-submit" disabled={loading} aria-busy={loading||undefined}>{loading?<><span className="spinner login-spinner" aria-hidden="true"/>Signing in...</>:"Sign in"}</button>
          </form>
          <div className="login-divider" role="presentation"><span>New to CareSync?</span></div>
          <Link to="/register" className="btn btn-outline btn-block login-register">Register as patient</Link>
        </div>
      </main>
    </div>
  );
}
