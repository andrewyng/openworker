import React, { useState } from "react";
import Sidebar from "./components/Sidebar";
import Dashboard from "./components/Dashboard";
import CustomerList from "./components/CustomerList";
import CustomerDetail from "./components/CustomerDetail";
import AlertsView from "./components/AlertsView";
import { Customer } from "./api";

type View = "dashboard" | "customers" | "alerts" | "settings";

export default function App() {
  const [view, setView] = useState<View>("dashboard");
  const [selectedCustomer, setSelectedCustomer] = useState<Customer | null>(null);

  const handleSelectCustomer = (customer: Customer) => {
    setSelectedCustomer(customer);
    setView("customers");
  };

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-slate-50">
      <Sidebar view={view} onNavigate={setView} />
      <main className="flex-1 overflow-y-auto">
        {view === "dashboard" && <Dashboard onSelectCustomer={handleSelectCustomer} />}
        {view === "customers" && (
          selectedCustomer ? (
            <CustomerDetail
              customer={selectedCustomer}
              onBack={() => {
                setSelectedCustomer(null);
                setView("customers");
              }}
            />
          ) : (
            <CustomerList onSelectCustomer={handleSelectCustomer} />
          )
        )}
        {view === "alerts" && <AlertsView onSelectCustomer={handleSelectCustomer} />}
        {view === "settings" && (
          <div className="p-8">
            <h1 className="text-2xl font-bold text-slate-800">설정</h1>
            <p className="mt-4 text-slate-500">설정 페이지는 준비 중입니다.</p>
          </div>
        )}
      </main>
    </div>
  );
}
