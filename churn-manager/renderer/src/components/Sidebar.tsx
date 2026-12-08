import React from "react";

interface SidebarProps {
  view: string;
  onNavigate: (view: any) => void;
}

const menuItems = [
  { key: "dashboard", label: "대시보드", icon: "📊" },
  { key: "customers", label: "고객 목록", icon: "👥" },
  { key: "alerts", label: "이탈 알림", icon: "🚨" },
  { key: "settings", label: "설정", icon: "⚙️" },
];

export default function Sidebar({ view, onNavigate }: SidebarProps) {
  return (
    <aside className="w-64 bg-slate-900 text-white flex flex-col flex-shrink-0">
      <div className="px-6 py-5 border-b border-slate-700">
        <h1 className="text-lg font-bold flex items-center gap-2">
          <span className="text-2xl">🎯</span>
          <span>ChurnManager</span>
        </h1>
        <p className="text-xs text-slate-400 mt-1">이탈 예상 고객 관리</p>
      </div>

      <nav className="flex-1 py-4">
        {menuItems.map((item) => (
          <button
            key={item.key}
            onClick={() => onNavigate(item.key)}
            className={`w-full px-6 py-3 flex items-center gap-3 text-left transition-colors ${
              view === item.key
                ? "bg-brand-600 text-white"
                : "text-slate-300 hover:bg-slate-800"
            }`}
          >
            <span className="text-xl">{item.icon}</span>
            <span className="font-medium">{item.label}</span>
          </button>
        ))}
      </nav>

      <div className="px-6 py-4 border-t border-slate-700 text-xs text-slate-400">
        <p>v1.0.0</p>
        <p className="mt-1">© 2026 ChurnManager</p>
      </div>
    </aside>
  );
}
