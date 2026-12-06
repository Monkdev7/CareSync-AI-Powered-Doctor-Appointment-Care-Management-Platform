import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter, Routes, Route, Navigate, useLocation } from "react-router-dom";
import { AuthProvider, useAuth } from "./context/AuthContext";
import { homePath, routeGate } from "./context/auth.logic";
import AuthStatusScreen from "./components/AuthStatusScreen";
import Login from "./pages/Login";
import Register from "./pages/Register";
import PatientDashboard from "./pages/patient/Dashboard";
import DoctorDashboard from "./pages/doctor/Dashboard";
import AdminDashboard from "./pages/admin/Dashboard";
import "./styles.css";

// While a saved session is being confirmed after a page load, protected pages
// show a loading screen instead of redirecting to the login page.
function ProtectedRoute({ children, roles }: { children: React.ReactNode; roles?: string[] }) {
  const { user, status, retry, logout } = useAuth();
  const location = useLocation();
  const gate = routeGate(status, user, roles);
  if (gate === "loading") return <AuthStatusScreen kind="loading" />;
  if (gate === "unavailable") return <AuthStatusScreen kind="unavailable" onRetry={retry} onSignOut={logout} />;
  if (gate === "login") return <Navigate to="/login" state={{ from: location.pathname }} replace />;
  if (gate === "forbidden") return <Navigate to={homePath(user)} replace />;
  return <>{children}</>;
}

function Home() {
  const { user, status, retry, logout } = useAuth();
  const gate = routeGate(status, user);
  if (gate === "loading") return <AuthStatusScreen kind="loading" />;
  if (gate === "unavailable") return <AuthStatusScreen kind="unavailable" onRetry={retry} onSignOut={logout} />;
  return <Navigate to={homePath(gate === "allow" ? user : null)} replace />;
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <BrowserRouter>
      <AuthProvider>
        <Routes>
          <Route path="/" element={<Home />} />
          <Route path="/login" element={<Login />} />
          <Route path="/register" element={<Register />} />
          <Route path="/patient/*" element={<ProtectedRoute roles={["PATIENT"]}><PatientDashboard /></ProtectedRoute>} />
          <Route path="/doctor/*" element={<ProtectedRoute roles={["DOCTOR"]}><DoctorDashboard /></ProtectedRoute>} />
          <Route path="/admin/*" element={<ProtectedRoute roles={["ADMIN"]}><AdminDashboard /></ProtectedRoute>} />
        </Routes>
      </AuthProvider>
    </BrowserRouter>
  </React.StrictMode>
);
