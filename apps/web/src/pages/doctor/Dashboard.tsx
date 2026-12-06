import { useState, useEffect } from "react";
import { useAuth } from "../../context/AuthContext";
import { api } from "../../api";
import CalendarConnection from "../../components/CalendarConnection";
import NotificationsPanel from "../../components/NotificationsPanel";
import UnreadBadge from "../../components/UnreadBadge";
import DoctorVisitPanel from "../../components/DoctorVisitPanel";
import { LayoutDashboard, Calendar, ClipboardList, FileText, LogOut, ArrowLeft, Activity, Stethoscope, Users, Bell } from "lucide-react";

export default function DoctorDashboard() {
  const { user, token, logout } = useAuth();
  const [view, setView] = useState<"schedule"|"selected"|"notifications">("schedule");
  const [appointments, setAppointments] = useState<any[]>([]);
  const [selected, setSelected] = useState<any>(null);
  const [preSummary, setPreSummary] = useState<any>(null);

  useEffect(()=>{ load(); },[]);
  const load=async()=>{ const r=await api.get("/api/appointments",token); if(r.data) setAppointments(r.data); };
  const selectAppt=async(a:any)=>{ setSelected(a);setView("selected");setPreSummary(null); const pre=await api.get(`/api/appointments/${a.id}/pre-summary`,token);if(pre.data)setPreSummary(pre.data); };
  // The visit note (saved in DoctorVisitPanel) completes the appointment: reflect it here and in the list
  const onVisitCompleted=()=>{ setSelected((s:any)=>s?{...s,status:"COMPLETED"}:s); load(); };
  const initials=user?`${user.firstName[0]}${user.lastName[0]}`:"";
  const confirmed=appointments.filter(a=>a.status==="CONFIRMED");

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="sidebar-brand"><Stethoscope size={18}/>CareSync</div>
        <nav className="sidebar-nav" aria-label="Main navigation">
          <div className="sidebar-section">
            <div className="sidebar-section-title">Clinical</div>
            <button className={`sidebar-link ${view==="schedule"?"active":""}`} onClick={()=>{setView("schedule");setSelected(null);}} aria-current={view==="schedule"?"page":undefined}><Calendar size={16}/>Schedule</button>
            <button className="sidebar-link"><Users size={16}/>Patients</button>
            <button className="sidebar-link"><FileText size={16}/>Visit Notes</button>
            <button className="sidebar-link"><ClipboardList size={16}/>Prescriptions</button>
            <button className={`sidebar-link ${view==="notifications"?"active":""}`} onClick={()=>{setView("notifications");setSelected(null);}} aria-current={view==="notifications"?"page":undefined}><Bell size={16}/>Notifications</button>
          </div>
        </nav>
        <div className="sidebar-footer">
          <div className="sidebar-user"><div className="av">{initials}</div><div className="info"><div className="name">Dr. {user?.lastName}</div><div className="role">Doctor</div></div></div>
          <button className="sidebar-link" onClick={logout} style={{marginTop:8}}><LogOut size={14}/>Sign out</button>
        </div>
      </aside>

      <div className="main-area">
        <header className="topbar"><span className="topbar-title">{view==="schedule"?"Schedule":view==="notifications"?"Notifications":"Patient Appointment"}</span>
          <div className="topbar-right"><button className="btn btn-ghost btn-sm" aria-label="Notifications" style={{position:"relative"}} onClick={()=>{setView("notifications");setSelected(null);}}><Bell size={14}/><UnreadBadge/></button></div>
        </header>
        <div className="content" role="main">
          {view==="schedule"&&(<>
            <CalendarConnection />
            <div className="stats" style={{gridTemplateColumns:"repeat(3,1fr)"}}>
              <div className="stat"><div className="stat-label">Today's patients</div><div className="stat-value">{confirmed.length}</div></div>
              <div className="stat"><div className="stat-label">Completed</div><div className="stat-value">{appointments.filter(a=>a.status==="COMPLETED").length}</div></div>
              <div className="stat"><div className="stat-label">Total</div><div className="stat-value">{appointments.length}</div></div>
            </div>
            <div className="card">
              <div className="card-title">Appointments</div>
              {appointments.length===0?<div className="empty"><Calendar size={24}/><h3>No appointments</h3><p>No scheduled patients.</p></div>:
              appointments.map(a=>{const d=new Date(a.slotDate);return <div key={a.id} className="appt-row" onClick={()=>selectAppt(a)}><div className="appt-date"><div className="d">{d.getUTCDate()}</div><div className="m">{d.toLocaleString("en",{month:"short",timeZone:"UTC"})}</div></div><div className="appt-info"><h4>{a.patient?.firstName} {a.patient?.lastName}</h4><p>{a.slotStartTime} – {a.slotEndTime}</p></div><span className={`badge badge-${a.status.toLowerCase()}`}>{a.status}</span></div>;})}
            </div>
          </>)}

          {view==="selected"&&selected&&(<>
            <button className="btn btn-ghost btn-sm mb-md" onClick={()=>{setView("schedule");setSelected(null);}}><ArrowLeft size={12}/>Back</button>
            <div className="grid-2" style={{gridTemplateColumns:"1fr 1fr"}}>
              <div>
                <div className="card mb-md">
                  <div className="card-title">Patient Information</div>
                  <div className="form-row"><div><div className="form-label">Name</div><span style={{fontSize:12,fontWeight:500}}>{selected.patient?.firstName} {selected.patient?.lastName}</span></div><div><div className="form-label">Time</div><span style={{fontSize:12}}>{selected.slotDate?.split("T")[0]} · {selected.slotStartTime}</span></div></div>
                  {selected.symptomSubmission&&<div style={{marginTop:12,padding:10,background:"var(--bg)",borderRadius:6}}><div className="form-label">Reported symptoms</div><p style={{fontSize:12,color:"var(--text-2)"}}>{selected.symptomSubmission.symptoms}</p></div>}
                </div>

                {preSummary&&!preSummary.isFailure&&preSummary.urgencyLevel&&(
                  <div className="ai-section mb-md"><div className="ai-label"><Activity size={12}/>AI Pre-Visit Summary</div><div className="flex gap-sm mb-sm"><span className={`badge badge-${preSummary.urgencyLevel.toLowerCase()}`}>{preSummary.urgencyLevel}</span></div><p><strong>Chief complaint:</strong> {preSummary.chiefComplaint}</p><p style={{marginTop:4}}><strong>Suggested questions:</strong></p><ul style={{paddingLeft:16,marginTop:4}}>{preSummary.suggestedQuestions?.map((q:string,i:number)=><li key={i} style={{fontSize:11,marginBottom:2}}>{q}</li>)}</ul><p className="ai-disclaimer">AI-generated triage assistance only.</p></div>
                )}

              </div>
              <div>
                <DoctorVisitPanel key={selected.id} appointment={selected} onCompleted={onVisitCompleted}/>
              </div>
            </div>
          </>)}

          {view==="notifications"&&(<>
            <p style={{fontSize:14,fontWeight:600,marginBottom:4}}>Notifications</p>
            <p className="text-muted mb-lg" style={{fontSize:12}}>Bookings, cancellations and reschedules for your patients.</p>
            <NotificationsPanel/>
          </>)}
        </div>
      </div>
    </div>
  );
}
