import { useState, useEffect } from "react";
import { useAuth } from "../../context/AuthContext";
import { api } from "../../api";
import CalendarConnection from "../../components/CalendarConnection";
import AppointmentActions from "../../components/AppointmentActions";
import MedicationsList from "../../components/MedicationsList";
import NotificationsPanel from "../../components/NotificationsPanel";
import UnreadBadge from "../../components/UnreadBadge";
import { unreadEvents } from "../../components/notifications.logic";
import PatientOverview from "../../components/PatientOverview";
import type { LoadPhase } from "../../components/patientOverview.logic";
import DoctorProfileView from "../../components/DoctorProfileView";
import AppointmentsList from "../../components/AppointmentsList";
import DoctorDirectory from "../../components/DoctorDirectory";
import BookingFlow from "../../components/BookingFlow";
import type { AppointmentFilter } from "../../components/appointmentFilters.logic";
import { LayoutDashboard, Search, Calendar, Pill, Bell, LogOut, ArrowLeft, Activity } from "lucide-react";

export default function PatientDashboard() {
  const { user, token, logout } = useAuth();
  const [view, setView] = useState<"overview"|"doctors"|"appointments"|"book"|"profile"|"medications"|"notifications">("overview");
  const [profileDoctor, setProfileDoctor] = useState<any>(null);
  const [apptFilter, setApptFilter] = useState<AppointmentFilter>("all");
  const [doctors, setDoctors] = useState<any[]>([]);
  const [appointments, setAppointments] = useState<any[]>([]);
  const [selectedDoctor, setSelectedDoctor] = useState<any>(null);
  // Bumped on every Book click so the booking screen always starts fresh (date, slots, hold).
  const [bookingKey, setBookingKey] = useState(0);
  const [apptDetail, setApptDetail] = useState<any>(null);
  // Load state for the Overview (so it shows loading/error instead of misleading zeros).
  // A failed background refresh keeps the data already shown.
  const [doctorsPhase, setDoctorsPhase] = useState<LoadPhase>("loading");
  const [appointmentsPhase, setAppointmentsPhase] = useState<LoadPhase>("loading");

  useEffect(()=>{ loadDoctors(); loadAppointments(); },[]);
  const loadDoctors=async()=>{ setDoctorsPhase(p=>p==="loaded"?p:"loading"); try { const r=await api.get("/api/doctors",token); if(r.data){ setDoctors(r.data); setDoctorsPhase("loaded"); } else setDoctorsPhase(p=>p==="loaded"?p:"error"); } catch { setDoctorsPhase(p=>p==="loaded"?p:"error"); } };
  const loadAppointments=async()=>{ setAppointmentsPhase(p=>p==="loaded"?p:"loading"); try { const r=await api.get("/api/appointments",token); if(r.data){ setAppointments(r.data); setAppointmentsPhase("loaded"); } else setAppointmentsPhase(p=>p==="loaded"?p:"error"); } catch { setAppointmentsPhase(p=>p==="loaded"?p:"error"); } };
  // Booking itself (slots, hold, confirm) lives in BookingFlow; this only opens it for a doctor.
  const selectDoc=(d:any)=>{ setSelectedDoctor(d); setBookingKey(k=>k+1); setView("book"); };
  const viewDetail=async(id:string)=>{ const r=await api.get(`/api/appointments/${id}`,token); if(r.data){const ps=await api.get(`/api/appointments/${id}/post-summary`,token);setApptDetail({...r.data,postSummary:ps.data});setView("appointments");}};

  // Cancelling or rescheduling creates notifications: refresh the list data and the header unread count
  const refreshAfterChange=async(id:string)=>{ unreadEvents.emit(); await loadAppointments(); await viewDetail(id); };
  // Profile is read-only; booking starts only from Book (selectDoc).
  const openProfile=(d:any)=>{ setProfileDoctor(d); setView("profile"); };
  const initials=user?`${user.firstName[0]}${user.lastName[0]}`:"";

  const nav=[
    {id:"overview",icon:LayoutDashboard,label:"Overview"},
    {id:"doctors",icon:Search,label:"Find Doctors"},
    {id:"appointments",icon:Calendar,label:"Appointments"},
    {id:"medications",icon:Pill,label:"Medications"},
    {id:"notifications",icon:Bell,label:"Notifications"},
  ];

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="sidebar-brand"><Activity size={18}/>CareSync</div>
        <nav className="sidebar-nav" aria-label="Main navigation">
          <div className="sidebar-section">
            <div className="sidebar-section-title">Menu</div>
            {nav.map(n=><button key={n.id} className={`sidebar-link ${view===n.id?"active":""}`} aria-current={view===n.id?"page":undefined} onClick={()=>{setView(n.id as any);setApptDetail(null);}}><n.icon size={16}/>{n.label}</button>)}
          </div>
        </nav>
        <div className="sidebar-footer">
          <div className="sidebar-user">
            <div className="av">{initials}</div>
            <div className="info"><div className="name">{user?.firstName} {user?.lastName}</div><div className="role">Patient</div></div>
          </div>
          <button className="sidebar-link" onClick={logout} style={{marginTop:8}}><LogOut size={14}/>Sign out</button>
        </div>
      </aside>

      <div className="main-area">
        <header className="topbar">
          <span className="topbar-title">{nav.find(n=>n.id===view)?.label||(view==="book"?"Book Appointment":view==="profile"?"Doctor Profile":"Details")}</span>
          <div className="topbar-right">
            <button className="btn btn-ghost btn-sm" aria-label="Notifications" style={{position:"relative"}} onClick={()=>setView("notifications")}><Bell size={14}/><UnreadBadge/></button>
            <div className="doc-av" style={{width:28,height:28,fontSize:10}}>{initials}</div>
          </div>
        </header>

        <div className="content" role="main">
          {/* OVERVIEW */}
          {view==="overview"&&(
            <PatientOverview
              firstName={user?.firstName ?? ""}
              appointments={appointments}
              appointmentsPhase={appointmentsPhase}
              doctors={doctors}
              doctorsPhase={doctorsPhase}
              calendar={<CalendarConnection />}
              onNavigate={(to)=>{ setApptDetail(null); setView(to); }}
              onViewAppointment={(id)=>void viewDetail(id)}
              onBookDoctor={(d)=>selectDoc(d)}
              onRetryAppointments={()=>void loadAppointments()}
              onRetryDoctors={()=>void loadDoctors()}
            />
          )}

          {/* FIND DOCTORS */}
          {view==="doctors"&&(<>
            <p style={{fontSize:14,fontWeight:600,marginBottom:4}}>Find the right doctor</p>
            <p className="text-muted mb-lg" style={{fontSize:12}}>Browse healthcare professionals by specialisation.</p>
            <DoctorDirectory doctors={doctors} phase={doctorsPhase} onBook={selectDoc} onProfile={openProfile} onRetry={()=>void loadDoctors()}/>
          </>)}

          {/* DOCTOR PROFILE */}
          {view==="profile"&&profileDoctor&&(
            <DoctorProfileView doctor={profileDoctor} onBack={()=>setView("doctors")} onBook={()=>selectDoc(profileDoctor)}/>
          )}

          {/* BOOK */}
          {view==="book"&&selectedDoctor&&(
            <BookingFlow key={bookingKey} doctor={selectedDoctor} token={token} api={api} onBack={()=>setView("doctors")} onBooked={()=>void loadAppointments()} onViewAppointments={()=>{setApptDetail(null);setView("appointments");}}/>
          )}

          {/* APPOINTMENTS */}
          {view==="appointments"&&!apptDetail&&(<>
            <div className="flex-between mb-md"><div><p style={{fontSize:14,fontWeight:600}}>Appointments</p><p className="text-muted" style={{fontSize:12}}>Track and manage your consultations.</p></div></div>
            <AppointmentsList appointments={appointments} filter={apptFilter} onFilterChange={setApptFilter} onOpen={(id)=>void viewDetail(id)} onFindDoctor={()=>setView("doctors")}/>
          </>)}

          {/* APPOINTMENT DETAIL */}
          {view==="appointments"&&apptDetail&&(<>
            <button className="btn btn-ghost btn-sm mb-md" onClick={()=>setApptDetail(null)}><ArrowLeft size={12}/>Back</button>
            <div className="grid-2" style={{gridTemplateColumns:"2fr 1fr"}}>
              <div>
                <div className="card mb-md">
                  <div className="flex-between mb-sm"><div className="card-title">Appointment Details</div><span className={`badge badge-${apptDetail.status.toLowerCase()}`}>{apptDetail.status}</span></div>
                  <div className="form-row mb-sm">
                    <div><div className="form-label">Doctor</div><span style={{fontSize:12,fontWeight:500}}>Dr. {apptDetail.doctorProfile?.user?.firstName} {apptDetail.doctorProfile?.user?.lastName}</span></div>
                    <div><div className="form-label">Specialty</div><span style={{fontSize:12}}>{apptDetail.doctorProfile?.specialisation?.name}</span></div>
                  </div>
                  <div className="form-row">
                    <div><div className="form-label">Date</div><span style={{fontSize:12}}>{apptDetail.slotDate?.split("T")[0]}</span></div>
                    <div><div className="form-label">Time</div><span style={{fontSize:12}}>{apptDetail.slotStartTime} – {apptDetail.slotEndTime}</span></div>
                  </div>
                  {apptDetail.symptomSubmission&&<div style={{marginTop:12,padding:10,background:"var(--bg)",borderRadius:6}}><div className="form-label">Symptoms reported</div><p style={{fontSize:12,color:"var(--text-2)"}}>{apptDetail.symptomSubmission.symptoms}</p></div>}
                </div>
                {apptDetail.postSummary&&!apptDetail.postSummary.status&&!apptDetail.postSummary.isFailure&&(
                  <div className="ai-section"><div className="ai-label"><Activity size={12}/>AI Post-Visit Summary</div><p><strong>Summary:</strong> {apptDetail.postSummary.patientExplanation}</p><p><strong>Medications:</strong> {apptDetail.postSummary.medicationSchedule}</p><p><strong>Follow-up:</strong> {apptDetail.postSummary.followUpSteps}</p><p className="ai-disclaimer">AI-generated — not a medical diagnosis. Consult your doctor.</p></div>
                )}
              </div>
              <div><AppointmentActions key={apptDetail.id} appointment={apptDetail} onChanged={refreshAfterChange}/><div className="card"><div className="card-title">Timeline</div><div style={{fontSize:11,color:"var(--text-3)"}}><p style={{padding:"6px 0",borderBottom:"1px solid var(--border)"}}>Appointment booked</p><p style={{padding:"6px 0",borderBottom:"1px solid var(--border)"}}>Symptoms submitted</p><p style={{padding:"6px 0"}}>Status: {apptDetail.status}</p></div></div></div>
            </div>
          </>)}

          {/* MEDICATIONS */}
          {view==="medications"&&(<>
            <header className="page-header page-header-compact">
              <div><h1 className="page-title">Medications</h1><p className="page-subtitle">Your prescriptions and medication schedule.</p></div>
            </header>
            <MedicationsList />
          </>)}

          {/* NOTIFICATIONS */}
          {view==="notifications"&&(<>
            <header className="page-header page-header-compact">
              <div><h1 className="page-title">Notifications</h1><p className="page-subtitle">Stay updated on your healthcare activity.</p></div>
            </header>
            <NotificationsPanel/>
          </>)}
        </div>
      </div>
    </div>
  );
}
