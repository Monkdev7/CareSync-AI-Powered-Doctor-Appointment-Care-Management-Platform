import { useState, useEffect, useRef } from "react";
import { useAuth } from "../../context/AuthContext";
import { api } from "../../api";
import CalendarConnection from "../../components/CalendarConnection";
import NotificationsPanel from "../../components/NotificationsPanel";
import UnreadBadge from "../../components/UnreadBadge";
import DoctorVisitPanel from "../../components/DoctorVisitPanel";
import { DoctorNotesView, DoctorPatientsView, DoctorPrescriptionsView, type SectionPhase } from "../../components/DoctorRecordsView";
import { loadVisitRecords, type VisitRecord } from "../../components/doctorRecords.logic";
import { LayoutDashboard, Calendar, ClipboardList, FileText, LogOut, ArrowLeft, Activity, Stethoscope, Users, Bell } from "lucide-react";

export default function DoctorDashboard() {
  const { user, token, logout } = useAuth();
  type View = "schedule"|"patients"|"notes"|"prescriptions"|"selected"|"notifications";
  const [view, setView] = useState<View>("schedule");
  // Where "Back" from an appointment returns to (the section it was opened from).
  const [returnTo, setReturnTo] = useState<Exclude<View,"selected">>("schedule");
  const [apptPhase, setApptPhase] = useState<SectionPhase>("loading");
  const [records, setRecords] = useState<{phase:SectionPhase;records:VisitRecord[];failed:number;message:string|null}>({phase:"loading",records:[],failed:0,message:null});
  const recordsRequest = useRef(0);
  const [appointments, setAppointments] = useState<any[]>([]);
  const [selected, setSelected] = useState<any>(null);
  const [preSummary, setPreSummary] = useState<any>(null);

  useEffect(()=>{ load(); },[]);
  const load=async()=>{ try { const r=await api.get("/api/appointments",token); if(r.data){ setAppointments(r.data); setApptPhase("loaded"); } else setApptPhase(p=>p==="loaded"?p:"error"); } catch { setApptPhase(p=>p==="loaded"?p:"error"); } };
  // Visit notes and prescriptions come from each completed appointment's visit note (no list endpoint exists).
  const loadRecords=async(list:any[])=>{ const mine=++recordsRequest.current; setRecords(r=>({...r,phase:"loading",message:null})); const res=await loadVisitRecords(api,token,list); if(mine!==recordsRequest.current) return; setRecords(res.ok?{phase:"loaded",records:res.records,failed:res.failed,message:null}:{phase:"error",records:[],failed:0,message:res.message}); };
  useEffect(()=>{ if((view==="notes"||view==="prescriptions")&&apptPhase==="loaded") void loadRecords(appointments); },[view,apptPhase,appointments]);
  const openSection=(v:Exclude<View,"selected">)=>{ setView(v); setSelected(null); setReturnTo(v); };
  const selectAppt=async(a:any)=>{ if(view!=="selected") setReturnTo(view as Exclude<View,"selected">); setSelected(a);setView("selected");setPreSummary(null); const pre=await api.get(`/api/appointments/${a.id}/pre-summary`,token);if(pre.data)setPreSummary(pre.data); };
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
            <button className={`sidebar-link ${view==="patients"?"active":""}`} onClick={()=>openSection("patients")} aria-current={view==="patients"?"page":undefined}><Users size={16}/>Patients</button>
            <button className={`sidebar-link ${view==="notes"?"active":""}`} onClick={()=>openSection("notes")} aria-current={view==="notes"?"page":undefined}><FileText size={16}/>Visit Notes</button>
            <button className={`sidebar-link ${view==="prescriptions"?"active":""}`} onClick={()=>openSection("prescriptions")} aria-current={view==="prescriptions"?"page":undefined}><ClipboardList size={16}/>Prescriptions</button>
            <button className={`sidebar-link ${view==="notifications"?"active":""}`} onClick={()=>{setView("notifications");setSelected(null);}} aria-current={view==="notifications"?"page":undefined}><Bell size={16}/>Notifications</button>
          </div>
        </nav>
        <div className="sidebar-footer">
          <div className="sidebar-user"><div className="av">{initials}</div><div className="info"><div className="name">Dr. {user?.lastName}</div><div className="role">Doctor</div></div></div>
          <button className="sidebar-link" onClick={logout} style={{marginTop:8}}><LogOut size={14}/>Sign out</button>
        </div>
      </aside>

      <div className="main-area">
        <header className="topbar"><span className="topbar-title">{view==="schedule"?"Schedule":view==="notifications"?"Notifications":view==="patients"?"Patients":view==="notes"?"Visit Notes":view==="prescriptions"?"Prescriptions":"Patient Appointment"}</span>
          <div className="topbar-right"><button className="btn btn-ghost btn-sm" aria-label="Notifications" style={{position:"relative"}} onClick={()=>{setView("notifications");setSelected(null);}}><Bell size={14}/><UnreadBadge/></button></div>
        </header>
        <div className="content" role="main">
          {view==="schedule"&&(<>
            <header className="page-header page-header-compact">
              <div><h1 className="page-title">Schedule</h1><p className="page-subtitle">Your booked consultations. Select an appointment to review the patient and record the visit.</p></div>
            </header>
            <CalendarConnection />
            <div className="stats stats-3">
              <div className="stat"><div className="stat-label">Today's patients</div><div className="stat-value">{confirmed.length}</div></div>
              <div className="stat"><div className="stat-label">Completed</div><div className="stat-value">{appointments.filter(a=>a.status==="COMPLETED").length}</div></div>
              <div className="stat"><div className="stat-label">Total</div><div className="stat-value">{appointments.length}</div></div>
            </div>
            <section className="card" aria-labelledby="doc-appts-title">
              <div className="card-header"><h2 className="card-title" id="doc-appts-title">Appointments</h2>{appointments.length>0&&<span className="text-muted text-sm">{appointments.length} total</span>}</div>
              {appointments.length===0?<div className="empty"><Calendar size={24}/><h3>No appointments</h3><p>No scheduled patients.</p></div>:
              appointments.map(a=>{const d=new Date(a.slotDate);return <button type="button" key={a.id} className="appt-row appt-row-button" onClick={()=>selectAppt(a)} aria-label={`Open appointment with ${a.patient?.firstName??""} ${a.patient?.lastName??""}, ${a.slotDate?.split("T")[0]??""} ${a.slotStartTime}, ${a.status}`}><span className="appt-date" aria-hidden="true"><span className="d">{d.getUTCDate()}</span><span className="m">{d.toLocaleString("en",{month:"short",timeZone:"UTC"})}</span></span><span className="appt-info"><span className="appt-title">{a.patient?.firstName} {a.patient?.lastName}</span><span className="appt-meta">{a.slotStartTime} – {a.slotEndTime}</span></span><span className={`badge badge-${a.status.toLowerCase()}`}>{a.status}</span></button>;})}
            </section>
          </>)}

          {view==="selected"&&selected&&(<>
            <button className="btn btn-ghost btn-sm mb-md" onClick={()=>{setView(returnTo);setSelected(null);}}><ArrowLeft size={12}/>Back to {returnTo==="patients"?"patients":returnTo==="notes"?"visit notes":returnTo==="prescriptions"?"prescriptions":returnTo==="notifications"?"notifications":"schedule"}</button>
            <header className="page-header page-header-compact">
              <div><h1 className="page-title">{selected.patient?.firstName} {selected.patient?.lastName}</h1><p className="page-subtitle">{selected.slotDate?.split("T")[0]} · {selected.slotStartTime}{selected.slotEndTime?` – ${selected.slotEndTime}`:""}</p></div>
              <span className={`badge badge-${String(selected.status).toLowerCase()}`}>{selected.status}</span>
            </header>
            <div className="grid-2 grid-2-even">
              <div>
                <section className="card mb-md" aria-labelledby="doc-patient-title">
                  <h2 className="card-title" id="doc-patient-title">Patient Information</h2>
                  <dl className="detail-grid"><div><dt>Name</dt><dd>{selected.patient?.firstName} {selected.patient?.lastName}</dd></div><div><dt>Time</dt><dd>{selected.slotDate?.split("T")[0]} · {selected.slotStartTime}</dd></div></dl>
                  {selected.symptomSubmission&&<div className="info-panel"><div className="form-label">Reported symptoms</div><p style={{whiteSpace:"pre-wrap",overflowWrap:"anywhere"}}>{selected.symptomSubmission.symptoms}</p></div>}
                </section>

                {preSummary&&!preSummary.isFailure&&preSummary.urgencyLevel&&(
                  <div className="ai-section mb-md"><div className="ai-label"><Activity size={12}/>AI Pre-Visit Summary</div><div className="flex gap-sm mb-sm"><span className={`badge badge-${preSummary.urgencyLevel.toLowerCase()}`}>{preSummary.urgencyLevel}</span></div><p><strong>Chief complaint:</strong> {preSummary.chiefComplaint}</p><p style={{marginTop:4}}><strong>Suggested questions:</strong></p><ul style={{paddingLeft:16,marginTop:4}}>{preSummary.suggestedQuestions?.map((q:string,i:number)=><li key={i} style={{fontSize:11,marginBottom:2}}>{q}</li>)}</ul><p className="ai-disclaimer">AI-generated triage assistance only.</p></div>
                )}

              </div>
              <div>
                <DoctorVisitPanel key={selected.id} appointment={selected} onCompleted={onVisitCompleted}/>
              </div>
            </div>
          </>)}

          {view==="patients"&&(<>
            <header className="page-header page-header-compact">
              <div><h1 className="page-title">Patients</h1><p className="page-subtitle">Patients who have booked with you, with their visit history and next appointment.</p></div>
            </header>
            <DoctorPatientsView phase={apptPhase} appointments={appointments} onOpen={(a)=>void selectAppt(a)} onRetry={()=>void load()}/>
          </>)}

          {view==="notes"&&(<>
            <header className="page-header page-header-compact">
              <div><h1 className="page-title">Visit Notes</h1><p className="page-subtitle">Notes from your completed appointments. Open a visit to review the full note and its prescriptions.</p></div>
            </header>
            {apptPhase==="loaded"
              ?<DoctorNotesView phase={records.phase} records={records.records} failed={records.failed} message={records.message} onOpen={(a)=>void selectAppt(a)} onRetry={()=>void loadRecords(appointments)}/>
              :<DoctorNotesView phase={apptPhase} records={[]} failed={0} message="Could not load your appointments." onOpen={()=>{}} onRetry={()=>void load()}/>}
          </>)}

          {view==="prescriptions"&&(<>
            <header className="page-header page-header-compact">
              <div><h1 className="page-title">Prescriptions</h1><p className="page-subtitle">Prescriptions saved through your visit workflow, grouped by patient and visit.</p></div>
            </header>
            {apptPhase==="loaded"
              ?<DoctorPrescriptionsView phase={records.phase} records={records.records} failed={records.failed} message={records.message} onOpen={(a)=>void selectAppt(a)} onRetry={()=>void loadRecords(appointments)}/>
              :<DoctorPrescriptionsView phase={apptPhase} records={[]} failed={0} message="Could not load your appointments." onOpen={()=>{}} onRetry={()=>void load()}/>}
          </>)}

          {view==="notifications"&&(<>
            <header className="page-header page-header-compact">
              <div><h1 className="page-title">Notifications</h1><p className="page-subtitle">Bookings, cancellations and reschedules for your patients.</p></div>
            </header>
            <NotificationsPanel/>
          </>)}
        </div>
      </div>
    </div>
  );
}
