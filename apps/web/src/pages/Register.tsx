import { useState } from "react";
import { useAuth } from "../context/AuthContext";
import { useNavigate, Link } from "react-router-dom";
import { Activity, Brain, Calendar, Check, Circle, Shield } from "lucide-react";

export default function Register() {
  const { register } = useAuth();
  const nav = useNavigate();
  const [form, setForm] = useState({email:"",password:"",firstName:"",lastName:""});
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const pw=form.password;
  const checks=[{ok:pw.length>=8,l:"8+ characters"},{ok:/[A-Z]/.test(pw),l:"Uppercase"},{ok:/[a-z]/.test(pw),l:"Lowercase"},{ok:/[0-9]/.test(pw),l:"Number"}];

  const submit=async(e:React.FormEvent)=>{e.preventDefault();setError("");setLoading(true);try{await register(form);nav("/");}catch(err:any){setError(err.message);}finally{setLoading(false);}};

  return (
    <div className="auth-wrap login-page register-page">
      <aside className="auth-left login-brand" aria-label="About CareSync">
        <div className="login-deco" aria-hidden="true"><span className="login-ring login-ring-1"/><span className="login-ring login-ring-2"/><span className="login-grid"/></div>
        <div className="login-brand-inner">
          <div className="login-logo"><span className="login-logo-mark" aria-hidden="true"><Activity size={20}/></span><span className="login-logo-text">CareSync</span></div>
          <h1 className="login-headline">Your care, organised from the first visit.</h1>
          <p className="login-tagline">Join our healthcare platform to manage appointments and receive AI-powered health insights.</p>
          <ul className="features login-features">
            <li><span className="login-feature-icon" aria-hidden="true"><Calendar size={16}/></span>Book appointments with available doctors</li>
            <li><span className="login-feature-icon" aria-hidden="true"><Brain size={16}/></span>AI-assisted visit summaries</li>
            <li><span className="login-feature-icon" aria-hidden="true"><Shield size={16}/></span>Medication reminders & notifications</li>
          </ul>
          <p className="login-audience">Patient accounts only. Doctor accounts are created by your clinic.</p>
        </div>
      </aside>
      <main className="auth-right login-panel">
        <div className="auth-form login-card">
          <h2>Create your account</h2>
          <p className="sub">Register as a patient to book and manage your appointments.</p>
          {error&&<div className="alert alert-error" role="alert">{error}</div>}
          <form onSubmit={submit}>
            <div className="form-row"><div className="form-group"><label className="form-label" htmlFor="reg-first">First name</label><input id="reg-first" autoComplete="given-name" value={form.firstName} onChange={e=>setForm({...form,firstName:e.target.value})} required/></div><div className="form-group"><label className="form-label" htmlFor="reg-last">Last name</label><input id="reg-last" autoComplete="family-name" value={form.lastName} onChange={e=>setForm({...form,lastName:e.target.value})} required/></div></div>
            <div className="form-group"><label className="form-label" htmlFor="reg-email">Email</label><input id="reg-email" autoComplete="email" value={form.email} onChange={e=>setForm({...form,email:e.target.value})} type="email" placeholder="you@example.com" required/></div>
            <div className="form-group"><label className="form-label" htmlFor="reg-password">Password</label><input id="reg-password" autoComplete="new-password" aria-describedby="reg-password-rules" value={form.password} onChange={e=>setForm({...form,password:e.target.value})} type="password" placeholder="Create a password" required/>
              <ul className="pw-checks" id="reg-password-rules" aria-label="Password requirements">{checks.map((c,i)=><li key={i} className={c.ok?"ok":""}>{c.ok?<Check size={12} aria-hidden="true"/>:<Circle size={10} aria-hidden="true"/>}{c.l}<span className="sr-only">{c.ok?" (met)":" (not met)"}</span></li>)}</ul>
            </div>
            <button className="btn btn-primary btn-block btn-lg login-submit" disabled={loading} aria-busy={loading||undefined}>{loading?<><span className="spinner login-spinner" aria-hidden="true"/>Creating...</>:"Create account"}</button>
          </form>
          <div className="login-divider" role="presentation"><span>Already have an account?</span></div>
          <Link to="/login" className="btn btn-outline btn-block login-register">Sign in</Link>
        </div>
      </main>
    </div>
  );
}
