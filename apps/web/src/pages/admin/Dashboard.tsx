import { useState, useEffect, useRef } from "react";
import { useAuth } from "../../context/AuthContext";
import { api } from "../../api";
import { LayoutDashboard, Users, UserPlus, CalendarOff, Clock, Settings, LogOut, Activity } from "lucide-react";
import WorkingHoursManager from "../../components/WorkingHoursManager";
import LeaveHistory from "../../components/LeaveHistory";
import WorkingHoursEditor from "../../components/WorkingHoursEditor";
import DoctorStatusControl from "../../components/DoctorStatusControl";
import { changeDoctorStatus, statusAction } from "../../components/doctorStatus.logic";
import { createDoctorWithSchedule, defaultSchedule, partialSuccessMessage, retryScheduleSave, validateSchedule, type DayId, type DaySchedule } from "../../components/workingHours.logic";

export default function AdminDashboard() {
  const { user, token, logout } = useAuth();
  const [view, setView] = useState<"overview"|"doctors"|"create"|"hours"|"leave">("overview");
  const [doctors, setDoctors] = useState<any[]>([]);
  const [specs, setSpecs] = useState<any[]>([]);
  const [msg, setMsg] = useState("");
  const [msgType, setMsgType] = useState<"success"|"error">("success");
  const [docForm, setDocForm] = useState({email:"",password:"",firstName:"",lastName:"",specialisationId:"",qualifications:"MD",bio:"",consultationDurationMin:30});
  const [schedule, setSchedule] = useState<DaySchedule[]>(defaultSchedule());
  const [creating, setCreating] = useState(false);
  const [createdDoc, setCreatedDoc] = useState<{id:string;name:string}|null>(null);
  const [hoursDoctorId, setHoursDoctorId] = useState("");
  const [leaveForm, setLeaveForm] = useState({doctorId:"",startDate:"",endDate:"",reason:""});
  const [leaveRefresh, setLeaveRefresh] = useState(0);
  // Activate / deactivate: one request at a time (ref blocks double clicks before re-render).
  const [statusConfirmId, setStatusConfirmId] = useState<string|null>(null);
  const [statusPendingId, setStatusPendingId] = useState<string|null>(null);
  const statusBusy = useRef(false);

  useEffect(()=>{ loadDoctors();loadSpecs(); },[]);
  const loadDoctors=async()=>{ const r=await api.get("/api/doctors",token);if(r.data)setDoctors(r.data); };
  const loadSpecs=async()=>{ const r=await api.get("/api/specialisations",token);if(r.data)setSpecs(r.data); };
  const scheduleCheck=validateSchedule(schedule,Number(docForm.consultationDurationMin));
  const onScheduleChange=(day:DayId,patch:Partial<Pick<DaySchedule,"enabled"|"start"|"end">>)=>setSchedule(prev=>prev.map(d=>d.day===day?{...d,...patch}:d));
  const resetCreateForm=()=>{ setDocForm({email:"",password:"",firstName:"",lastName:"",specialisationId:"",qualifications:"MD",bio:"",consultationDurationMin:30});setSchedule(defaultSchedule());setCreatedDoc(null); };
  const createDoctor=async(e:React.FormEvent)=>{ e.preventDefault();setMsg("");setCreating(true);
    const duration=Number(docForm.consultationDurationMin);
    if(createdDoc){ // the account already exists: retry only the schedule, never create a second doctor
      const r=await retryScheduleSave(api,token,createdDoc.id,schedule,duration); setCreating(false);
      if(r.ok){setMsg(`Doctor registered and working hours saved for ${createdDoc.name}.`);setMsgType("success");resetCreateForm();loadDoctors();setView("doctors");}
      else{setMsg(partialSuccessMessage(r.message));setMsgType("error");}
      return; }
    const r=await createDoctorWithSchedule(api,token,{...docForm,qualifications:docForm.qualifications.split(",").map(s=>s.trim()),consultationDurationMin:duration},schedule); setCreating(false);
    if(r.stage==="complete"){setMsg("Doctor registered and working hours saved.");setMsgType("success");resetCreateForm();loadDoctors();setView("doctors");}
    else if(r.stage==="schedule-failed"){setCreatedDoc({id:r.doctorId,name:`Dr. ${docForm.firstName} ${docForm.lastName}`});loadDoctors();setMsg(partialSuccessMessage(r.message));setMsgType("error");}
    else if(r.stage==="invalid"){setMsg("Fix the working-hours problems below before creating the doctor.");setMsgType("error");}
    else{setMsg(r.message);setMsgType("error");} };
  const createLeave=async(e:React.FormEvent)=>{ e.preventDefault();setMsg(""); const r=await api.post(`/api/doctors/${leaveForm.doctorId}/leave`,{startDate:leaveForm.startDate,endDate:leaveForm.endDate,reason:leaveForm.reason},token); if(r.data){setMsg("Leave created. Affected appointments cancelled.");setMsgType("success");setLeaveRefresh(k=>k+1);}else{setMsg(r.error?.message||"Failed");setMsgType("error");}};
  const runStatusChange=async(d:any)=>{ setStatusConfirmId(null); setMsg("");
    const result=await changeDoctorStatus({api,token,doctor:d,isBusy:()=>statusBusy.current,setBusy:(b)=>{statusBusy.current=b;setStatusPendingId(b?d.id:null);},reload:loadDoctors});
    if(result){setMsg(result.text);setMsgType(result.type);} };
  const onStatusAction=(d:any)=>{ if(statusBusy.current)return; if(statusAction(d)==="deactivate"){setMsg("");setStatusConfirmId(d.id);} else void runStatusChange(d); };
  const leaveDoctor=doctors.find(d=>d.id===leaveForm.doctorId);
  const initials=user?`${user.firstName[0]}${user.lastName[0]}`:"";

  const nav=[
    {id:"overview",icon:LayoutDashboard,label:"Overview"},
    {id:"doctors",icon:Users,label:"Doctors"},
    {id:"create",icon:UserPlus,label:"Add Doctor"},
    {id:"hours",icon:Clock,label:"Working Hours"},
    {id:"leave",icon:CalendarOff,label:"Leave Management"},
  ];

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="sidebar-brand"><Settings size={18}/>CareSync Admin</div>
        <nav className="sidebar-nav" aria-label="Main navigation">
          <div className="sidebar-section">
            <div className="sidebar-section-title">Management</div>
            {nav.map(n=><button key={n.id} className={`sidebar-link ${view===n.id?"active":""}`} aria-current={view===n.id?"page":undefined} onClick={()=>setView(n.id as any)}><n.icon size={16}/>{n.label}</button>)}
          </div>
        </nav>
        <div className="sidebar-footer">
          <div className="sidebar-user"><div className="av">{initials}</div><div className="info"><div className="name">{user?.firstName}</div><div className="role">Administrator</div></div></div>
          <button className="sidebar-link" onClick={logout} style={{marginTop:8}}><LogOut size={14}/>Sign out</button>
        </div>
      </aside>

      <div className="main-area">
        <header className="topbar"><span className="topbar-title">{nav.find(n=>n.id===view)?.label||"Admin"}</span></header>
        <div className="content" role="main">
          {msg&&<div className={`alert alert-${msgType} mb-md`} role={msgType==="error"?"alert":"status"}>{msg}</div>}

          {view==="overview"&&(<>
            <header className="page-header page-header-compact"><div><h1 className="page-title">Admin overview</h1><p className="page-subtitle">Clinic doctors, specialisations and account status at a glance.</p></div></header>
            <div className="stats stats-3">
              <div className="stat"><div className="stat-label">Doctors</div><div className="stat-value">{doctors.length}</div></div>
              <div className="stat"><div className="stat-label">Specialisations</div><div className="stat-value">{specs.length}</div></div>
              <div className="stat"><div className="stat-label">System</div><div className="stat-value" style={{fontSize:14,color:"var(--success)"}}>Operational</div></div>
            </div>
            <section className="card" aria-labelledby="adm-registered-title"><div className="card-header"><h2 className="card-title" id="adm-registered-title">Registered Doctors</h2><button type="button" className="btn btn-outline btn-sm" onClick={()=>setView("doctors")}>Manage doctors</button></div>
              {doctors.length===0?<div className="empty"><Users size={24}/><h3>No doctors yet</h3><p>Doctors you register appear here.</p></div>:
              <div className="table-wrap"><table><thead><tr><th scope="col">Doctor</th><th scope="col">Specialisation</th><th scope="col">Duration</th><th scope="col">Status</th></tr></thead><tbody>{doctors.map(d=><tr key={d.id}><td className="cell-strong">Dr. {d.user.firstName} {d.user.lastName}</td><td>{d.specialisation?.name}</td><td className="cell-nowrap">{d.consultationDurationMin} min</td><td><span className={`badge ${d.user.isActive?"badge-confirmed":"badge-cancelled"}`}>{d.user.isActive?"Active":"Inactive"}</span></td></tr>)}</tbody></table></div>}
            </section>
          </>)}

          {view==="doctors"&&(<>
            <header className="page-header page-header-compact"><div><h1 className="page-title">Doctors</h1><p className="page-subtitle">Every doctor account, active and inactive. Deactivated doctors are hidden from patients; existing appointments are kept.</p></div><button type="button" className="btn btn-primary btn-sm" onClick={()=>setView("create")}><UserPlus size={14}/>Add doctor</button></header>
            <section className="card" aria-labelledby="adm-doctors-title"><div className="card-header"><h2 className="card-title" id="adm-doctors-title">All Doctors</h2><span className="text-muted text-sm">{doctors.length} total · {doctors.filter(d=>d.user.isActive).length} active</span></div>
              {doctors.length===0?<div className="empty"><Users size={24}/><h3>No doctors yet</h3><p>Use Add doctor to register the first doctor.</p></div>:
              <div className="table-wrap"><table><thead><tr><th scope="col">Doctor</th><th scope="col">Email</th><th scope="col">Specialisation</th><th scope="col">Qualifications</th><th scope="col">Duration</th><th scope="col">Status</th><th scope="col"><span className="sr-only">Account actions</span></th></tr></thead><tbody>{doctors.map(d=><tr key={d.id}><td className="cell-strong">Dr. {d.user.firstName} {d.user.lastName}</td><td className="cell-muted">{d.user.email}</td><td>{d.specialisation?.name}</td><td className="cell-muted">{d.qualifications?.join(", ")}</td><td className="cell-nowrap">{d.consultationDurationMin} min</td><td><span className={`badge ${d.user.isActive?"badge-confirmed":"badge-cancelled"}`}>{d.user.isActive?"Active":"Inactive"}</span></td><td><DoctorStatusControl doctor={d} confirming={statusConfirmId===d.id} pending={statusPendingId===d.id} locked={statusPendingId!==null&&statusPendingId!==d.id} onAction={()=>onStatusAction(d)} onConfirm={()=>void runStatusChange(d)} onCancel={()=>setStatusConfirmId(null)}/></td></tr>)}</tbody></table></div>}
            </section>
          </>)}

          {view==="create"&&(<>
            <header className="page-header page-header-compact"><div><h1 className="page-title">Add doctor</h1><p className="page-subtitle">Create the doctor account, profile and weekly working hours in one step.</p></div></header>
            <div className="card" style={{maxWidth:640}}>
            <h2 className="card-title">Register New Doctor</h2>
            <div className="card-subtitle">Create a doctor account with profile and credentials.</div>
            <form onSubmit={createDoctor}><fieldset disabled={creating||!!createdDoc} style={{border:0,padding:0,margin:0,minWidth:0}}>
              <div className="form-row"><div className="form-group"><label className="form-label" htmlFor="doc-first">First name</label><input id="doc-first" autoComplete="off" value={docForm.firstName} onChange={e=>setDocForm({...docForm,firstName:e.target.value})} required/></div><div className="form-group"><label className="form-label" htmlFor="doc-last">Last name</label><input id="doc-last" autoComplete="off" value={docForm.lastName} onChange={e=>setDocForm({...docForm,lastName:e.target.value})} required/></div></div>
              <div className="form-group"><label className="form-label" htmlFor="doc-email">Email</label><input id="doc-email" autoComplete="off" value={docForm.email} onChange={e=>setDocForm({...docForm,email:e.target.value})} type="email" required/></div>
              <div className="form-group"><label className="form-label" htmlFor="doc-password">Password</label><input id="doc-password" autoComplete="new-password" value={docForm.password} onChange={e=>setDocForm({...docForm,password:e.target.value})} type="password" required/></div>
              <div className="form-row"><div className="form-group"><label className="form-label" htmlFor="doc-spec">Specialisation</label><select id="doc-spec" value={docForm.specialisationId} onChange={e=>setDocForm({...docForm,specialisationId:e.target.value})} required><option value="">Select...</option>{specs.map(s=><option key={s.id} value={s.id}>{s.name}</option>)}</select></div><div className="form-group"><label className="form-label" htmlFor="doc-duration">Duration (min)</label><input id="doc-duration" type="number" value={docForm.consultationDurationMin} onChange={e=>setDocForm({...docForm,consultationDurationMin:Number(e.target.value)})}/></div></div>
              <div className="form-group"><label className="form-label" htmlFor="doc-quals">Qualifications (comma-separated)</label><input id="doc-quals" value={docForm.qualifications} onChange={e=>setDocForm({...docForm,qualifications:e.target.value})}/></div>
              </fieldset>
              <div className="form-section"><h3 className="form-section-title">Working hours</h3>
              <p className="card-subtitle" style={{marginTop:0}}>Set when this doctor can be booked. You can change this later under Working Hours.</p></div>
              <WorkingHoursEditor days={schedule} dayErrors={scheduleCheck.dayErrors} warnings={scheduleCheck.warnings} disabled={creating} onDayChange={onScheduleChange}/>
              {createdDoc&&<div className="alert alert-error" style={{marginTop:12}} role="status">{createdDoc.name} already exists. Saving again only retries the working hours.</div>}
              <div className="form-actions">
                <button className="btn btn-primary" disabled={creating||!scheduleCheck.valid} aria-busy={creating||undefined}>{creating?"Saving…":createdDoc?"Retry saving working hours":"Create Doctor"}</button>
                {createdDoc&&<button type="button" className="btn btn-outline" onClick={()=>{setHoursDoctorId(createdDoc.id);resetCreateForm();setMsg("");setView("hours");}}>Set up in Working Hours</button>}
              </div>
            </form>
          </div></>)}

          {view==="hours"&&(<><header className="page-header page-header-compact"><div><h1 className="page-title">Working hours</h1><p className="page-subtitle">Weekly availability and consultation length for each doctor.</p></div></header><WorkingHoursManager key={hoursDoctorId} doctors={doctors} initialDoctorId={hoursDoctorId||undefined} onSaved={loadDoctors}/></>)}

          {view==="leave"&&(<>
          <header className="page-header page-header-compact"><div><h1 className="page-title">Leave management</h1><p className="page-subtitle">Record time off for a doctor and review their leave history.</p></div></header>
          <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(320px,1fr))",gap:20,alignItems:"start"}}>
          <div className="card">
            <h2 className="card-title">Doctor Leave</h2>
            <div className="card-subtitle">Mark a doctor unavailable. Affected appointments will be cancelled and patients notified.</div>
            <form onSubmit={createLeave}>
              <div className="form-group"><label className="form-label" htmlFor="leave-doctor">Doctor</label><select id="leave-doctor" value={leaveForm.doctorId} onChange={e=>setLeaveForm({...leaveForm,doctorId:e.target.value})} required><option value="">Select doctor...</option>{doctors.map(d=><option key={d.id} value={d.id}>Dr. {d.user.firstName} {d.user.lastName}</option>)}</select></div>
              <div className="form-row"><div className="form-group"><label className="form-label" htmlFor="leave-start">Start date</label><input id="leave-start" type="date" value={leaveForm.startDate} onChange={e=>setLeaveForm({...leaveForm,startDate:e.target.value})} required/></div><div className="form-group"><label className="form-label">End date</label><input type="date" aria-label="End date" value={leaveForm.endDate} onChange={e=>setLeaveForm({...leaveForm,endDate:e.target.value})} required/></div></div>
              <div className="form-group"><label className="form-label" htmlFor="leave-reason">Reason (optional)</label><input id="leave-reason" value={leaveForm.reason} onChange={e=>setLeaveForm({...leaveForm,reason:e.target.value})} placeholder="Personal, conference, etc."/></div>
              <button className="btn btn-primary">Create Leave</button>
            </form>
          </div>
          <LeaveHistory doctorId={leaveForm.doctorId} doctorName={leaveDoctor?`Dr. ${leaveDoctor.user.firstName} ${leaveDoctor.user.lastName}`:null} refreshKey={leaveRefresh}/>
          </div></>)}
        </div>
      </div>
    </div>
  );
}
