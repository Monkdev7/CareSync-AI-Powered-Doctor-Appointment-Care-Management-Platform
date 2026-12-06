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
            <div className="stats" style={{gridTemplateColumns:"repeat(3,1fr)"}}>
              <div className="stat"><div className="stat-label">Doctors</div><div className="stat-value">{doctors.length}</div></div>
              <div className="stat"><div className="stat-label">Specialisations</div><div className="stat-value">{specs.length}</div></div>
              <div className="stat"><div className="stat-label">System</div><div className="stat-value" style={{fontSize:14,color:"var(--success)"}}>Operational</div></div>
            </div>
            <div className="card"><div className="card-title">Registered Doctors</div>
              <div className="table-wrap"><table><thead><tr><th>Doctor</th><th>Specialisation</th><th>Duration</th><th>Status</th></tr></thead><tbody>{doctors.map(d=><tr key={d.id}><td style={{fontWeight:500}}>Dr. {d.user.firstName} {d.user.lastName}</td><td>{d.specialisation?.name}</td><td>{d.consultationDurationMin} min</td><td><span className={`badge ${d.user.isActive?"badge-confirmed":"badge-cancelled"}`}>{d.user.isActive?"Active":"Inactive"}</span></td></tr>)}</tbody></table></div>
            </div>
          </>)}

          {view==="doctors"&&(<>
            <div className="card"><div className="card-title">All Doctors</div>
              <div className="table-wrap"><table><thead><tr><th>Doctor</th><th>Email</th><th>Specialisation</th><th>Qualifications</th><th>Duration</th><th>Status</th><th><span className="sr-only">Account actions</span></th></tr></thead><tbody>{doctors.map(d=><tr key={d.id}><td style={{fontWeight:500}}>Dr. {d.user.firstName} {d.user.lastName}</td><td style={{color:"var(--text-3)"}}>{d.user.email}</td><td>{d.specialisation?.name}</td><td style={{fontSize:11}}>{d.qualifications?.join(", ")}</td><td>{d.consultationDurationMin} min</td><td><span className={`badge ${d.user.isActive?"badge-confirmed":"badge-cancelled"}`}>{d.user.isActive?"Active":"Inactive"}</span></td><td><DoctorStatusControl doctor={d} confirming={statusConfirmId===d.id} pending={statusPendingId===d.id} locked={statusPendingId!==null&&statusPendingId!==d.id} onAction={()=>onStatusAction(d)} onConfirm={()=>void runStatusChange(d)} onCancel={()=>setStatusConfirmId(null)}/></td></tr>)}</tbody></table></div>
            </div>
          </>)}

          {view==="create"&&(<div className="card" style={{maxWidth:640}}>
            <div className="card-title">Register New Doctor</div>
            <div className="card-subtitle">Create a doctor account with profile and credentials.</div>
            <form onSubmit={createDoctor}><fieldset disabled={creating||!!createdDoc} style={{border:0,padding:0,margin:0,minWidth:0}}>
              <div className="form-row"><div className="form-group"><label className="form-label">First name</label><input value={docForm.firstName} onChange={e=>setDocForm({...docForm,firstName:e.target.value})} required/></div><div className="form-group"><label className="form-label">Last name</label><input value={docForm.lastName} onChange={e=>setDocForm({...docForm,lastName:e.target.value})} required/></div></div>
              <div className="form-group"><label className="form-label">Email</label><input value={docForm.email} onChange={e=>setDocForm({...docForm,email:e.target.value})} type="email" required/></div>
              <div className="form-group"><label className="form-label">Password</label><input value={docForm.password} onChange={e=>setDocForm({...docForm,password:e.target.value})} type="password" required/></div>
              <div className="form-row"><div className="form-group"><label className="form-label">Specialisation</label><select value={docForm.specialisationId} onChange={e=>setDocForm({...docForm,specialisationId:e.target.value})} required><option value="">Select...</option>{specs.map(s=><option key={s.id} value={s.id}>{s.name}</option>)}</select></div><div className="form-group"><label className="form-label">Duration (min)</label><input type="number" value={docForm.consultationDurationMin} onChange={e=>setDocForm({...docForm,consultationDurationMin:Number(e.target.value)})}/></div></div>
              <div className="form-group"><label className="form-label">Qualifications (comma-separated)</label><input value={docForm.qualifications} onChange={e=>setDocForm({...docForm,qualifications:e.target.value})}/></div>
              </fieldset>
              <div className="card-title" style={{marginTop:8}}>Working hours</div>
              <div className="card-subtitle">Set when this doctor can be booked. You can change this later under Working Hours.</div>
              <WorkingHoursEditor days={schedule} dayErrors={scheduleCheck.dayErrors} warnings={scheduleCheck.warnings} disabled={creating} onDayChange={onScheduleChange}/>
              {createdDoc&&<div className="alert alert-error" style={{marginTop:12}} role="status">{createdDoc.name} already exists. Saving again only retries the working hours.</div>}
              <div className="flex gap-sm" style={{marginTop:14}}>
                <button className="btn btn-primary" disabled={creating||!scheduleCheck.valid}>{creating?"Saving…":createdDoc?"Retry saving working hours":"Create Doctor"}</button>
                {createdDoc&&<button type="button" className="btn btn-outline" onClick={()=>{setHoursDoctorId(createdDoc.id);resetCreateForm();setMsg("");setView("hours");}}>Set up in Working Hours</button>}
              </div>
            </form>
          </div>)}

          {view==="hours"&&(<WorkingHoursManager key={hoursDoctorId} doctors={doctors} initialDoctorId={hoursDoctorId||undefined} onSaved={loadDoctors}/>)}

          {view==="leave"&&(<div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(320px,1fr))",gap:20,alignItems:"start"}}>
          <div className="card">
            <div className="card-title">Doctor Leave</div>
            <div className="card-subtitle">Mark a doctor unavailable. Affected appointments will be cancelled and patients notified.</div>
            <form onSubmit={createLeave}>
              <div className="form-group"><label className="form-label">Doctor</label><select value={leaveForm.doctorId} onChange={e=>setLeaveForm({...leaveForm,doctorId:e.target.value})} required><option value="">Select doctor...</option>{doctors.map(d=><option key={d.id} value={d.id}>Dr. {d.user.firstName} {d.user.lastName}</option>)}</select></div>
              <div className="form-row"><div className="form-group"><label className="form-label">Start date</label><input type="date" value={leaveForm.startDate} onChange={e=>setLeaveForm({...leaveForm,startDate:e.target.value})} required/></div><div className="form-group"><label className="form-label">End date</label><input type="date" value={leaveForm.endDate} onChange={e=>setLeaveForm({...leaveForm,endDate:e.target.value})} required/></div></div>
              <div className="form-group"><label className="form-label">Reason (optional)</label><input value={leaveForm.reason} onChange={e=>setLeaveForm({...leaveForm,reason:e.target.value})} placeholder="Personal, conference, etc."/></div>
              <button className="btn btn-primary">Create Leave</button>
            </form>
          </div>
          <LeaveHistory doctorId={leaveForm.doctorId} doctorName={leaveDoctor?`Dr. ${leaveDoctor.user.firstName} ${leaveDoctor.user.lastName}`:null} refreshKey={leaveRefresh}/>
          </div>)}
        </div>
      </div>
    </div>
  );
}
