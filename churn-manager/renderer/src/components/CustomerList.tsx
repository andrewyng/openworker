import React, { useEffect, useState } from "react";
import { api, Customer } from "../api";

interface CustomerListProps {
  onSelectCustomer: (c: Customer) => void;
}

const PLAN_COLORS: Record<string, string> = {
  Starter: "bg-gray-100 text-gray-700",
  Pro: "bg-blue-100 text-blue-700",
  Business: "bg-purple-100 text-purple-700",
  Enterprise: "bg-amber-100 text-amber-700",
};

const STATUS_COLORS: Record<string, string> = {
  active: "bg-green-100 text-green-700",
  warning: "bg-amber-100 text-amber-700",
  inactive: "bg-red-100 text-red-700",
};

function riskBadge(c: Customer): { label: string; cls: string } {
  let risk = 0.3;
  risk += c.payment_delays * 0.08 + c.support_tickets * 0.05;
  if (c.activity_trend < 0) risk += Math.abs(c.activity_trend) * 0.003;
  risk += c.last_login_days * 0.01;
  risk -= c.login_frequency * 0.02;

  if (risk >= 0.7) return { label: "매우 높음", cls: "bg-red-100 text-red-700" };
  if (risk >= 0.4) return { label: "높음", cls: "bg-orange-100 text-orange-700" };
  if (risk >= 0.2) return { label: "중간", cls: "bg-amber-100 text-amber-700" };
  return { label: "낮음", cls: "bg-green-100 text-green-700" };
}

export default function CustomerList({ onSelectCustomer }: CustomerListProps) {
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [filterRisk, setFilterRisk] = useState<string>("all");

  useEffect(() => {
    api.customers
      .getAll()
      .then(setCustomers)
      .catch((e) => setError(String(e)))
      .finally(() => setLoading(false));
  }, []);

  const filtered = customers.filter((c) => {
    const matchSearch =
      c.name.includes(search) ||
      c.company.includes(search) ||
      c.email.toLowerCase().includes(search.toLowerCase());
    const risk = riskBadge(c);
    const matchRisk = filterRisk === "all" || risk.label === filterRisk;
    return matchSearch && matchRisk;
  });

  if (loading) {
    return (
      <div className="flex items-center justify-center h-full">
        <div className="text-slate-400 text-lg">고객 데이터 로딩 중...</div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="p-8 text-red-500">
        데이터를 불러올 수 없습니다.
        <p className="text-sm text-slate-400 mt-2">{error}</p>
      </div>
    );
  }

  return (
    <div className="p-8">
      <h1 className="text-2xl font-bold text-slate-800 mb-1">고객 목록</h1>
      <p className="text-slate-500 mb-6">총 {customers.length}명의 고객</p>

      {/* 검색 & 필터 */}
      <div className="flex gap-3 mb-4">
        <input
          type="text"
          placeholder="이름, 회사, 이메일 검색..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="flex-1 px-4 py-2 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
        />
        <select
          value={filterRisk}
          onChange={(e) => setFilterRisk(e.target.value)}
          className="px-4 py-2 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
        >
          <option value="all">전체 위험도</option>
          <option value="매우 높음">매우 높음</option>
          <option value="높음">높음</option>
          <option value="중간">중간</option>
          <option value="낮음">낮음</option>
        </select>
      </div>

      {/* 테이블 */}
      <div className="bg-white rounded-xl shadow-sm overflow-hidden">
        <table className="w-full">
          <thead>
            <tr className="bg-slate-50 border-b border-slate-200">
              <th className="px-4 py-3 text-left text-sm font-semibold text-slate-600">고객명</th>
              <th className="px-4 py-3 text-left text-sm font-semibold text-slate-600">회사</th>
              <th className="px-4 py-3 text-left text-sm font-semibold text-slate-600">요금제</th>
              <th className="px-4 py-3 text-right text-sm font-semibold text-slate-600">월 매출</th>
              <th className="px-4 py-3 text-center text-sm font-semibold text-slate-600">계약 개월</th>
              <th className="px-4 py-3 text-center text-sm font-semibold text-slate-600">상태</th>
              <th className="px-4 py-3 text-center text-sm font-semibold text-slate-600">위험도</th>
            </tr>
          </thead>
          <tbody>
            {filtered.map((c) => {
              const risk = riskBadge(c);
              return (
                <tr
                  key={c.id}
                  onClick={() => onSelectCustomer(c)}
                  className="border-b border-slate-100 hover:bg-blue-50 cursor-pointer transition-colors"
                >
                  <td className="px-4 py-3">
                    <div className="font-medium text-slate-800">{c.name}</div>
                    <div className="text-xs text-slate-400">{c.email}</div>
                  </td>
                  <td className="px-4 py-3 text-slate-600">{c.company}</td>
                  <td className="px-4 py-3">
                    <span className={`px-2 py-1 rounded text-xs font-medium ${PLAN_COLORS[c.plan] || "bg-gray-100"}`}>
                      {c.plan}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-right text-slate-700 font-medium">
                    ₩{c.monthly_revenue.toLocaleString()}
                  </td>
                  <td className="px-4 py-3 text-center text-slate-600">{c.contract_months}개월</td>
                  <td className="px-4 py-3 text-center">
                    <span className={`px-2 py-1 rounded text-xs font-medium ${STATUS_COLORS[c.status] || "bg-gray-100"}`}>
                      {c.status === "active" ? "활성" : c.status === "warning" ? "경고" : "비활성"}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-center">
                    <span className={`px-2 py-1 rounded text-xs font-medium ${risk.cls}`}>
                      {risk.label}
                    </span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {filtered.length === 0 && (
          <div className="py-12 text-center text-slate-400">검색 결과가 없습니다.</div>
        )}
      </div>
    </div>
  );
}
