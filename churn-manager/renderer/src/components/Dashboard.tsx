import React, { useEffect, useState } from "react";
import {
  PieChart, Pie, Cell, ResponsiveContainer,
  BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, Legend,
  LineChart, Line,
} from "recharts";
import { api, DashboardStats, Customer } from "../api";

interface DashboardProps {
  onSelectCustomer: (c: Customer) => void;
}

const RISK_COLORS = ["#ef4444", "#f59e0b", "#10b981"];

export default function Dashboard({ onSelectCustomer }: DashboardProps) {
  const [stats, setStats] = useState<DashboardStats | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.stats
      .dashboard()
      .then(setStats)
      .catch((e) => setError(String(e)))
      .finally(() => setLoading(false));
  }, []);

  if (loading) {
    return (
      <div className="flex items-center justify-center h-full">
        <div className="text-slate-400 text-lg">데이터 로딩 중...</div>
      </div>
    );
  }

  if (error || !stats) {
    return (
      <div className="flex items-center justify-center h-full">
        <div className="text-red-500">
          데이터를 불러올 수 없습니다.
          <p className="text-sm text-slate-400 mt-2">{error}</p>
          <p className="text-sm text-slate-500 mt-2">
            Electron 앱으로 실행해 주세요: <code className="bg-slate-200 px-1 rounded">npm run dev</code>
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="p-8 space-y-6">
      {/* 헤더 */}
      <div>
        <h1 className="text-2xl font-bold text-slate-800">대시보드</h1>
        <p className="text-slate-500 mt-1">고객 이탈 현황 및 주요 지표</p>
      </div>

      {/* KPI 카드 */}
      <div className="grid grid-cols-4 gap-4">
        <KpiCard
          title="전체 고객"
          value={`${stats.totalCustomers}명`}
          color="bg-blue-500"
        />
        <KpiCard
          title="평균 이탈 위험도"
          value={`${(stats.avgChurnRisk * 100).toFixed(0)}%`}
          color="bg-amber-500"
        />
        <KpiCard
          title="고위험 고객"
          value={`${stats.highRiskCount}명`}
          color="bg-red-500"
        />
        <KpiCard
          title="평균 월 매출"
          value={`₩${stats.avgRevenue.toLocaleString()}`}
          color="bg-emerald-500"
        />
      </div>

      {/* 차트 영역 */}
      <div className="grid grid-cols-2 gap-6">
        {/* 이탈 위험 분포 */}
        <div className="bg-white rounded-xl shadow-sm p-6">
          <h2 className="text-lg font-semibold text-slate-700 mb-4">이탈 위험 분포</h2>
          <ResponsiveContainer width="100%" height={250}>
            <PieChart>
              <Pie
                data={stats.riskDistribution}
                dataKey="value"
                nameKey="name"
                cx="50%"
                cy="50%"
                outerRadius={90}
                label={(entry: any) => `${entry.name}: ${entry.value}명`}
              >
                {stats.riskDistribution.map((_, i) => (
                  <Cell key={i} fill={RISK_COLORS[i]} />
                ))}
              </Pie>
              <Tooltip />
            </PieChart>
          </ResponsiveContainer>
        </div>

        {/* 월별 활동 추세 */}
        <div className="bg-white rounded-xl shadow-sm p-6">
          <h2 className="text-lg font-semibold text-slate-700 mb-4">월별 활동 추세</h2>
          <ResponsiveContainer width="100%" height={250}>
            <LineChart data={stats.monthlyActivity}>
              <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
              <XAxis dataKey="month" stroke="#94a3b8" />
              <YAxis stroke="#94a3b8" />
              <Tooltip />
              <Legend />
              <Line
                type="monotone"
                dataKey="active"
                name="활성 고객"
                stroke="#3b82f6"
                strokeWidth={2}
              />
              <Line
                type="monotone"
                dataKey="churned"
                name="이탈 고객"
                stroke="#ef4444"
                strokeWidth={2}
              />
            </LineChart>
          </ResponsiveContainer>
        </div>
      </div>

      {/* 위험 등급별 상세 */}
      <div className="grid grid-cols-3 gap-4">
        <RiskCard
          title="🔴 매우 높음 / 높음"
          count={stats.highRiskCount}
          total={stats.totalCustomers}
          color="border-red-400 bg-red-50"
          actionLabel="고위험 고객 확인 →"
          onClick={() => onSelectCustomer({} as Customer)}
        />
        <RiskCard
          title="🟡 중간"
          count={stats.mediumRiskCount}
          total={stats.totalCustomers}
          color="border-amber-400 bg-amber-50"
        />
        <RiskCard
          title="🟢 낮음"
          count={stats.lowRiskCount}
          total={stats.totalCustomers}
          color="border-emerald-400 bg-emerald-50"
        />
      </div>
    </div>
  );
}

function KpiCard({ title, value, color }: { title: string; value: string; color: string }) {
  return (
    <div className="bg-white rounded-xl shadow-sm p-5 border-l-4" style={{ borderColor: color.replace("bg-", "") }}>
      <div className={`w-2 h-full absolute left-0 top-0 rounded-l-xl ${color}`} />
      <p className="text-sm text-slate-500">{title}</p>
      <p className="text-2xl font-bold text-slate-800 mt-2">{value}</p>
    </div>
  );
}

function RiskCard({
  title,
  count,
  total,
  color,
  actionLabel,
  onClick,
}: {
  title: string;
  count: number;
  total: number;
  color: string;
  actionLabel?: string;
  onClick?: () => void;
}) {
  const pct = total > 0 ? ((count / total) * 100).toFixed(1) : "0";
  return (
    <div className={`rounded-xl shadow-sm p-5 border-2 ${color}`}>
      <h3 className="font-semibold text-slate-700">{title}</h3>
      <div className="flex items-baseline gap-2 mt-3">
        <span className="text-3xl font-bold text-slate-800">{count}명</span>
        <span className="text-sm text-slate-500">({pct}%)</span>
      </div>
      {actionLabel && (
        <button
          onClick={onClick}
          className="mt-3 text-sm text-blue-600 hover:text-blue-800 font-medium"
        >
          {actionLabel}
        </button>
      )}
    </div>
  );
}
