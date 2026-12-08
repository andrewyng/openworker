import React, { useEffect, useState } from "react";
import { api, Customer, PredictionResult } from "../api";

interface AlertsViewProps {
  onSelectCustomer: (c: Customer) => void;
}

interface PredictionWithCustomer extends PredictionResult {
  customerId: number;
}

export default function AlertsView({ onSelectCustomer }: AlertsViewProps) {
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [predictions, setPredictions] = useState<PredictionWithCustomer[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    Promise.all([
      api.customers.getAll().catch(() => []),
      api.predict.all().catch(() => []),
    ])
      .then(([cs, preds]) => {
        setCustomers(cs);
        setPredictions(preds);
      })
      .catch((e) => setError(String(e)))
      .finally(() => setLoading(false));
  }, []);

  // Python 서버가 없을 경우, 휴리스틱으로 대체
  const computeRisk = (c: Customer): number => {
    let risk = 0.3;
    risk += c.payment_delays * 0.08 + c.support_tickets * 0.05;
    if (c.activity_trend < 0) risk += Math.abs(c.activity_trend) * 0.003;
    risk += c.last_login_days * 0.01;
    risk -= c.login_frequency * 0.02;
    return Math.max(0, Math.min(1, risk));
  };

  const getRiskLevel = (prob: number): string => {
    if (prob >= 0.7) return "매우 높음";
    if (prob >= 0.4) return "높음";
    if (prob >= 0.2) return "중간";
    return "낮음";
  };

  // 고객 + 예측 데이터 결합
  const enriched = customers.map((c) => {
    const pred = predictions.find((p) => p.customerId === c.id);
    const riskScore = pred ? pred.risk_score : computeRisk(c) * 100;
    const riskLevel = pred ? pred.risk_level : getRiskLevel(computeRisk(c));
    const factors = pred ? pred.key_factors : [];
    return { customer: c, riskScore, riskLevel, factors };
  });

  // 위험도 높은 순 정렬
  const sorted = enriched.sort((a, b) => b.riskScore - a.riskScore);
  const highRisk = sorted.filter((e) => e.riskLevel === "매우 높음" || e.riskLevel === "높음");

  const actionPlans: Record<string, string[]> = {
    "매우 높음": [
      " 즉각적인 고객 성공 매니저 배정",
      " 할인 혜택 또는 요금제 조정 제안",
      " 정기 체크인 미팅 스케줄링 (주 1회)",
      " VIP 지원 채널 제공",
    ],
    "높음": [
      " 담당자 직접 전화 상담 진행",
      " 서비스 사용 현황 리뷰 및 개선 제안",
      " 격주 체크인 이메일 발송",
    ],
    "중간": [
      " 정기 뉴스레터 및 팁 발송",
      " 월 1회 만족도 조사",
    ],
    "낮음": [
      " 정기 모니터링 유지",
      " 업셀링 기회 탐색",
    ],
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center h-full">
        <div className="text-slate-400 text-lg">이탈 위험 분석 중...</div>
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
      <h1 className="text-2xl font-bold text-slate-800 mb-1">이탈 알림</h1>
      <p className="text-slate-500 mb-6">
        고위험 고객 {highRisk.length}명이 즉각적인 조치가 필요합니다.
      </p>

      {/* 위험도별 요약 */}
      <div className="grid grid-cols-4 gap-4 mb-6">
        {["매우 높음", "높음", "중간", "낮음"].map((level) => {
          const count = sorted.filter((e) => e.riskLevel === level).length;
          const color =
            level === "매우 높음" ? "bg-red-500" :
            level === "높음" ? "bg-orange-500" :
            level === "중간" ? "bg-amber-500" :
            "bg-green-500";
          return (
            <div key={level} className="bg-white rounded-xl shadow-sm p-5">
              <div className={`w-3 h-3 rounded-full ${color} mb-2`} />
              <p className="text-sm text-slate-500">{level}</p>
              <p className="text-2xl font-bold text-slate-800 mt-1">{count}명</p>
            </div>
          );
        })}
      </div>

      {/* 고위험 고객 카드 목록 */}
      <div className="space-y-4">
        {sorted.map(({ customer: c, riskScore, riskLevel, factors }) => {
          const levelColor =
            riskLevel === "매우 높음" ? "border-red-400 bg-red-50" :
            riskLevel === "높음" ? "border-orange-400 bg-orange-50" :
            riskLevel === "중간" ? "border-amber-300 bg-amber-50" :
            "border-green-300 bg-green-50";

          const badgeColor =
            riskLevel === "매우 높음" ? "bg-red-500" :
            riskLevel === "높음" ? "bg-orange-500" :
            riskLevel === "중간" ? "bg-amber-500" :
            "bg-green-500";

          return (
            <div
              key={c.id}
              className={`rounded-xl shadow-sm border-2 ${levelColor} p-5`}
            >
              <div className="flex items-start justify-between">
                <div className="flex-1">
                  <div className="flex items-center gap-3">
                    <h3 className="font-bold text-slate-800">{c.name}</h3>
                    <span className={`px-2 py-0.5 rounded text-xs text-white font-medium ${badgeColor}`}>
                      {riskLevel}
                    </span>
                    <span className="text-sm text-slate-500">{c.company}</span>
                    <span className="text-sm text-slate-400">· {c.plan}</span>
                  </div>
                  <p className="text-2xl font-bold mt-2" style={{ color: badgeColor.includes("red") ? "#ef4444" : badgeColor.includes("orange") ? "#f97316" : badgeColor.includes("amber") ? "#f59e0b" : "#10b981" }}>
                    이탈 확률 {riskScore.toFixed(1)}%
                  </p>
                  {/* 위험 요인 */}
                  {factors.length > 0 && (
                    <div className="mt-3 flex flex-wrap gap-2">
                      {factors.map((f, i) => (
                        <span key={i} className="px-2 py-1 bg-white/70 rounded text-xs text-slate-600">
                          {f}
                        </span>
                      ))}
                    </div>
                  )}
                </div>

                {/* 권장 액션 */}
                <div className="ml-6 flex-shrink-0 w-64">
                  <h4 className="text-xs font-semibold text-slate-600 mb-2">권장 액션 플랜</h4>
                  <ul className="space-y-1">
                    {(actionPlans[riskLevel] || []).map((action, i) => (
                      <li key={i} className="text-xs text-slate-600 flex items-start gap-1">
                        <span className="text-blue-500 mt-0.5">✓</span>
                        <span>{action}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              </div>

              <button
                onClick={() => onSelectCustomer(c)}
                className="mt-4 text-sm text-blue-600 hover:text-blue-800 font-medium"
              >
                상세 정보 보기 →
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
