import React, { useEffect, useState } from "react";
import {
  RadialBarChart, RadialBar, ResponsiveContainer,
} from "recharts";
import { api, Customer, Interaction, PredictionResult } from "../api";

interface CustomerDetailProps {
  customer: Customer;
  onBack: () => void;
}

const PLAN_COLORS: Record<string, string> = {
  Starter: "bg-gray-100 text-gray-700",
  Pro: "bg-blue-100 text-blue-700",
  Business: "bg-purple-100 text-purple-700",
  Enterprise: "bg-amber-100 text-amber-700",
};

export default function CustomerDetail({ customer, onBack }: CustomerDetailProps) {
  const [interactions, setInteractions] = useState<Interaction[]>([]);
  const [prediction, setPrediction] = useState<PredictionResult | null>(null);
  const [memo, setMemo] = useState(customer.memo || "");
  const [newInteraction, setNewInteraction] = useState("");
  const [interactionType, setInteractionType] = useState("전화 상담");
  const [loadingPred, setLoadingPred] = useState(true);
  const [memoSaved, setMemoSaved] = useState(false);

  useEffect(() => {
    api.interactions.getByCustomer(customer.id).then(setInteractions).catch(() => {});
    api.predict
      .churn(customer.id)
      .then(setPrediction)
      .catch(() => {})
      .finally(() => setLoadingPred(false));
  }, [customer.id]);

  const handleSaveMemo = () => {
    api.customers.updateMemo(customer.id, memo).then(() => {
      setMemoSaved(true);
      setTimeout(() => setMemoSaved(false), 2000);
    });
  };

  const handleAddInteraction = () => {
    if (!newInteraction.trim()) return;
    api.interactions.add(customer.id, interactionType, newInteraction).then(() => {
      setInteractions([{ id: Date.now(), customer_id: customer.id, type: interactionType, content: newInteraction, created_at: new Date().toISOString() }, ...interactions]);
      setNewInteraction("");
    });
  };

  const riskColor = prediction
    ? prediction.risk_level === "매우 높음"
      ? "#ef4444"
      : prediction.risk_level === "높음"
      ? "#f97316"
      : prediction.risk_level === "중간"
      ? "#f59e0b"
      : "#10b981"
    : "#94a3b8";

  const riskData = [{ name: "이탈 확률", value: prediction?.risk_score || 0, fill: riskColor }];

  return (
    <div className="p-8">
      {/* 뒤로 가기 */}
      <button
        onClick={onBack}
        className="flex items-center gap-2 text-slate-500 hover:text-slate-700 mb-6"
      >
        ← 고객 목록으로
      </button>

      {/* 헤더 */}
      <div className="flex items-start justify-between mb-6">
        <div>
          <h1 className="text-2xl font-bold text-slate-800">{customer.name}</h1>
          <p className="text-slate-500 mt-1">{customer.company} · {customer.email}</p>
          <div className="flex gap-2 mt-3">
            <span className={`px-3 py-1 rounded-lg text-sm font-medium ${PLAN_COLORS[customer.plan] || "bg-gray-100"}`}>
              {customer.plan}
            </span>
            <span className="px-3 py-1 rounded-lg text-sm font-medium bg-slate-100 text-slate-600">
              {customer.phone}
            </span>
          </div>
        </div>
      </div>

      <div className="grid grid-cols-3 gap-6">
        {/* 이탈 예측 */}
        <div className="col-span-1 bg-white rounded-xl shadow-sm p-6">
          <h2 className="text-lg font-semibold text-slate-700 mb-4">이탈 예측</h2>
          {loadingPred ? (
            <div className="flex items-center justify-center h-48 text-slate-400">예측 분석 중...</div>
          ) : prediction ? (
            <>
              <ResponsiveContainer width="100%" height={200}>
                <RadialBarChart
                  data={riskData}
                  innerRadius="50%"
                  outerRadius="100%"
                  startAngle={90}
                  endAngle={-270}
                >
                  <RadialBar background dataKey="value" cornerRadius={10} />
                </RadialBarChart>
              </ResponsiveContainer>
              <div className="text-center -mt-32 mb-16">
                <p className="text-3xl font-bold" style={{ color: riskColor }}>
                  {prediction.risk_score}%
                </p>
                <p className="text-sm text-slate-500 mt-1">{prediction.risk_level}</p>
              </div>
              <div className="mt-8 space-y-2">
                <h3 className="text-sm font-semibold text-slate-600">주요 위험 요인</h3>
                {prediction.key_factors.map((f, i) => (
                  <div key={i} className="flex items-start gap-2 text-sm text-slate-600">
                    <span className="text-red-400 mt-0.5">•</span>
                    <span>{f}</span>
                  </div>
                ))}
              </div>
            </>
          ) : (
            <div className="flex items-center justify-center h-48 text-slate-400">
              예측 서버에 연결할 수 없습니다.
            </div>
          )}
        </div>

        {/* 고객 정보 + 메모 */}
        <div className="col-span-2 space-y-6">
          {/* 고객 상세 정보 */}
          <div className="bg-white rounded-xl shadow-sm p-6">
            <h2 className="text-lg font-semibold text-slate-700 mb-4">고객 정보</h2>
            <div className="grid grid-cols-3 gap-4">
              <InfoItem label="월 매출" value={`₩${customer.monthly_revenue.toLocaleString()}`} />
              <InfoItem label="계약 개월" value={`${customer.contract_months}개월`} />
              <InfoItem label="요금제" value={customer.plan} />
              <InfoItem label="월 로그인 횟수" value={`${customer.login_frequency}회`} />
              <InfoItem label="지원 티켓" value={`${customer.support_tickets}건`} />
              <InfoItem label="결제 지연" value={`${customer.payment_delays}회`} />
              <InfoItem
                label="활동 추세"
                value={`${customer.activity_trend > 0 ? "+" : ""}${customer.activity_trend}%`}
                color={customer.activity_trend < 0 ? "text-red-500" : "text-green-500"}
              />
              <InfoItem label="최근 로그인" value={`${customer.last_login_days}일 전`} />
              <InfoItem label="가입일" value={customer.created_at?.slice(0, 10) || "-"} />
            </div>
          </div>

          {/* 메모 */}
          <div className="bg-white rounded-xl shadow-sm p-6">
            <div className="flex items-center justify-between mb-3">
              <h2 className="text-lg font-semibold text-slate-700">메모</h2>
              {memoSaved && <span className="text-sm text-green-500">저장됨 ✓</span>}
            </div>
            <textarea
              value={memo}
              onChange={(e) => setMemo(e.target.value)}
              rows={3}
              placeholder="고객 관련 메모를 입력하세요..."
              className="w-full px-4 py-2 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 resize-none"
            />
            <button
              onClick={handleSaveMemo}
              className="mt-2 px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 text-sm font-medium"
            >
              메모 저장
            </button>
          </div>
        </div>
      </div>

      {/* 상담 이력 */}
      <div className="mt-6 bg-white rounded-xl shadow-sm p-6">
        <h2 className="text-lg font-semibold text-slate-700 mb-4">상담 이력</h2>

        {/* 새 상담 추가 */}
        <div className="flex gap-3 mb-4">
          <select
            value={interactionType}
            onChange={(e) => setInteractionType(e.target.value)}
            className="px-3 py-2 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 text-sm"
          >
            <option value="전화 상담">전화 상담</option>
            <option value="이메일">이메일</option>
            <option value="방문">방문</option>
            <option value="온라인 미팅">온라인 미팅</option>
          </select>
          <input
            type="text"
            value={newInteraction}
            onChange={(e) => setNewInteraction(e.target.value)}
            placeholder="상담 내용을 입력하세요..."
            className="flex-1 px-4 py-2 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
            onKeyDown={(e) => e.key === "Enter" && handleAddInteraction()}
          />
          <button
            onClick={handleAddInteraction}
            className="px-4 py-2 bg-slate-700 text-white rounded-lg hover:bg-slate-800 text-sm font-medium"
          >
            추가
          </button>
        </div>

        {/* 이력 목록 */}
        <div className="space-y-3">
          {interactions.length === 0 && (
            <p className="text-slate-400 text-sm py-4">상담 이력이 없습니다.</p>
          )}
          {interactions.map((i) => (
            <div key={i.id} className="flex gap-3 p-3 bg-slate-50 rounded-lg">
              <div className="flex-shrink-0">
                <span className="px-2 py-1 bg-blue-100 text-blue-700 rounded text-xs font-medium">
                  {i.type}
                </span>
              </div>
              <div className="flex-1">
                <p className="text-slate-700 text-sm">{i.content}</p>
                <p className="text-xs text-slate-400 mt-1">{i.created_at?.slice(0, 16) || ""}</p>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function InfoItem({ label, value, color }: { label: string; value: string; color?: string }) {
  return (
    <div>
      <p className="text-xs text-slate-400">{label}</p>
      <p className={`font-medium mt-1 ${color || "text-slate-700"}`}>{value}</p>
    </div>
  );
}
