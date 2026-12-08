// Electron preload를 통해 노출된 API 타입
// 개발 모드(Vite 개발 서버)에서는 window.api가 없으므로 fallback 제공

export interface Customer {
  id: number;
  name: string;
  company: string;
  email: string;
  phone: string;
  plan: string;
  monthly_revenue: number;
  contract_months: number;
  login_frequency: number;
  support_tickets: number;
  payment_delays: number;
  activity_trend: number;
  last_login_days: number;
  status: string;
  memo: string;
  created_at: string;
}

export interface Interaction {
  id: number;
  customer_id: number;
  type: string;
  content: string;
  created_at: string;
}

export interface PredictionResult {
  churn_probability: number;
  risk_level: string;
  risk_score: number;
  key_factors: string[];
}

export interface DashboardStats {
  totalCustomers: number;
  avgChurnRisk: number;
  highRiskCount: number;
  mediumRiskCount: number;
  lowRiskCount: number;
  avgContractMonths: number;
  avgRevenue: number;
  riskDistribution: { name: string; value: number }[];
  monthlyActivity: { month: string; active: number; churned: number }[];
}

// API 호출 래퍼 — Electron 환경이면 preload API 사용, 아니면 에러
const electronAPI = (window as any).api;

export const api = {
  customers: {
    getAll: (): Promise<Customer[]> =>
      electronAPI ? electronAPI.customers.getAll() : Promise.reject("Electron API 없음"),
    getById: (id: number): Promise<Customer | null> =>
      electronAPI ? electronAPI.customers.getById(id) : Promise.reject("Electron API 없음"),
    updateMemo: (id: number, memo: string): Promise<void> =>
      electronAPI ? electronAPI.customers.updateMemo(id, memo) : Promise.reject("Electron API 없음"),
  },
  interactions: {
    getByCustomer: (customerId: number): Promise<Interaction[]> =>
      electronAPI ? electronAPI.interactions.getByCustomer(customerId) : Promise.reject("Electron API 없음"),
    add: (customerId: number, type: string, content: string): Promise<void> =>
      electronAPI ? electronAPI.interactions.add(customerId, type, content) : Promise.reject("Electron API 없음"),
  },
  predict: {
    churn: (customerId: number): Promise<PredictionResult | null> =>
      electronAPI ? electronAPI.predict.churn(customerId) : Promise.reject("Electron API 없음"),
    all: (): Promise<any[]> =>
      electronAPI ? electronAPI.predict.all() : Promise.reject("Electron API 없음"),
  },
  stats: {
    dashboard: (): Promise<DashboardStats> =>
      electronAPI ? electronAPI.stats.dashboard() : Promise.reject("Electron API 없음"),
  },
};
