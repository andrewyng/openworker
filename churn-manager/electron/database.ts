import Database from "better-sqlite3";
import * as path from "path";
import { seedCustomers } from "./seed-data";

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
  activity_trend: number; // -100 ~ 100, 음수면 감소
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

export class DatabaseService {
  private db: Database.Database;

  constructor(dbPath: string) {
    this.db = new Database(dbPath);
    this.db.pragma("journal_mode = WAL");
  }

  async init(): Promise<void> {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS customers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        company TEXT NOT NULL,
        email TEXT NOT NULL,
        phone TEXT,
        plan TEXT NOT NULL,
        monthly_revenue REAL NOT NULL,
        contract_months INTEGER NOT NULL,
        login_frequency INTEGER NOT NULL,
        support_tickets INTEGER NOT NULL,
        payment_delays INTEGER NOT NULL,
        activity_trend REAL NOT NULL,
        last_login_days INTEGER NOT NULL,
        status TEXT DEFAULT 'active',
        memo TEXT DEFAULT '',
        created_at TEXT DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS interactions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_id INTEGER NOT NULL,
        type TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at TEXT DEFAULT (datetime('now')),
        FOREIGN KEY (customer_id) REFERENCES customers(id)
      );
    `);

    // 더미 데이터가 없으면 시드
    const count = this.db.prepare("SELECT COUNT(*) as c FROM customers").get() as { c: number };
    if (count.c === 0) {
      this.seed();
    }
  }

  private seed(): void {
    const insert = this.db.prepare(`
      INSERT INTO customers (name, company, email, phone, plan, monthly_revenue, contract_months,
        login_frequency, support_tickets, payment_delays, activity_trend, last_login_days, status)
      VALUES (@name, @company, @email, @phone, @plan, @monthly_revenue, @contract_months,
        @login_frequency, @support_tickets, @payment_delays, @activity_trend, @last_login_days, @status)
    `);

    const insertInteraction = this.db.prepare(`
      INSERT INTO interactions (customer_id, type, content)
      VALUES (@customer_id, @type, @content)
    `);

    const tx = this.db.transaction(() => {
      const data = seedCustomers();
      data.forEach((c, idx) => {
        insert.run(c);
        // 일부 고객에게 상담 이력 추가
        if (idx % 5 === 0) {
          insertInteraction.run({
            customer_id: idx + 1,
            type: "전화 상담",
            content: "서비스 사용 관련 문의 응대 — 만족도 양호",
          });
        }
        if (idx % 7 === 0) {
          insertInteraction.run({
            customer_id: idx + 1,
            type: "이메일",
            content: "요금제 변경 안내 발송 — 응답 없음",
          });
        }
      });
    });
    tx();
  }

  getAllCustomers(): Customer[] {
    return this.db.prepare("SELECT * FROM customers ORDER BY id").all() as Customer[];
  }

  getCustomerById(id: number): Customer | null {
    return (this.db.prepare("SELECT * FROM customers WHERE id = ?").get(id) as Customer) ?? null;
  }

  updateCustomerMemo(id: number, memo: string): void {
    this.db.prepare("UPDATE customers SET memo = ? WHERE id = ?").run(memo, id);
  }

  getInteractionsByCustomer(customerId: number): Interaction[] {
    return this.db
      .prepare("SELECT * FROM interactions WHERE customer_id = ? ORDER BY created_at DESC")
      .all(customerId) as Interaction[];
  }

  addInteraction(customerId: number, type: string, content: string): void {
    this.db
      .prepare("INSERT INTO interactions (customer_id, type, content) VALUES (?, ?, ?)")
      .run(customerId, type, content);
  }

  getDashboardStats(): DashboardStats {
    const customers = this.getAllCustomers();
    const total = customers.length;

    // 간단한 휴리스틱 기반 위험 분포 (Python 모델이 없을 때 사용)
    const risks = customers.map((c) => this.estimateRisk(c));
    const highRiskCount = risks.filter((r) => r >= 0.7).length;
    const mediumRiskCount = risks.filter((r) => r >= 0.4 && r < 0.7).length;
    const lowRiskCount = risks.filter((r) => r < 0.4).length;

    const avgChurnRisk = total > 0 ? risks.reduce((a, b) => a + b, 0) / total : 0;
    const avgContractMonths =
      total > 0 ? customers.reduce((a, c) => a + c.contract_months, 0) / total : 0;
    const avgRevenue =
      total > 0 ? customers.reduce((a, c) => a + c.monthly_revenue, 0) / total : 0;

    return {
      totalCustomers: total,
      avgChurnRisk: Math.round(avgChurnRisk * 100) / 100,
      highRiskCount,
      mediumRiskCount,
      lowRiskCount,
      avgContractMonths: Math.round(avgContractMonths),
      avgRevenue: Math.round(avgRevenue),
      riskDistribution: [
        { name: "높음", value: highRiskCount },
        { name: "중간", value: mediumRiskCount },
        { name: "낮음", value: lowRiskCount },
      ],
      monthlyActivity: this.generateMonthlyActivity(customers),
    };
  }

  private estimateRisk(c: Customer): number {
    let risk = 0.3;
    risk += c.payment_delays * 0.08;
    risk += c.support_tickets * 0.05;
    risk -= c.login_frequency * 0.02;
    risk -= c.contract_months * 0.005;
    if (c.activity_trend < 0) risk += Math.abs(c.activity_trend) * 0.003;
    risk += c.last_login_days * 0.01;
    return Math.max(0, Math.min(1, risk));
  }

  private generateMonthlyActivity(customers: Customer[]) {
    const months = ["7월", "8월", "9월", "10월", "11월", "12월"];
    return months.map((m, i) => ({
      month: m,
      active: Math.round(customers.length * (0.95 - i * 0.02)),
      churned: Math.round(customers.length * (0.02 + i * 0.01)),
    }));
  }

  close(): void {
    this.db.close();
  }
}
