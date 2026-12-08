import * as seedData from "./seed-data";

export function seedCustomers(): Omit<
  {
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
  },
  "id" | "memo" | "created_at"
>[] {
  const names = [
    "김민준", "이서연", "박지호", "최수아", "정도윤", "강하은", "윤준서", "조예린",
    "임시우", "한지민", "신영준", "서하윤", "권민재", "배수진", "오준혁", "안소희",
    "고성민", "남유진", "황지원", "봉준호", "이영희", "김철수", "박보검", "송혜교",
    "정우성", "한가인", "이병헌", "김태리", "주지훈", "수지", "박서준", "김지원",
    "차은우", "이성경", "서강준", "아이유", "박보영", "김수현", "전지현", "손석구",
    "김고은", "이도현", "문가영", "김영대", "박은빈", "류준열", "김혜수", "이정재",
    "박해수", "위하준",
  ];

  const companies = [
    "테크노바", "글로벌소프트", "비즈솔루션", "넥스트이노베이션", "데이터플로우",
    "스마트시스템즈", "클라우드코리아", "디지털에이전시", "엔터프라이즈허브", "퓨처텍",
    "에이아이랩스", "그로스파트너스", "오토메이션프로", "시큐어텍", "모바일퍼스트",
  ];

  const plans = ["Starter", "Pro", "Business", "Enterprise"];
  const statuses = ["active", "active", "active", "active", "warning", "inactive"];

  return names.map((name, i) => {
    const company = companies[i % companies.length];
    const plan = plans[i % plans.length];
    const contractMonths = Math.floor(Math.random() * 36) + 1;
    const loginFreq = Math.floor(Math.random() * 30) + 1;
    const supportTickets = Math.floor(Math.random() * 8);
    const paymentDelays = Math.floor(Math.random() * 5);
    const activityTrend = Math.floor(Math.random() * 200) - 100;
    const lastLoginDays = Math.floor(Math.random() * 45) + 1;
    const monthlyRevenue =
      plan === "Starter" ? 99000 :
      plan === "Pro" ? 299000 :
      plan === "Business" ? 599000 :
      1290000;

    // 위험도와 반비례하여 상태 결정
    let risk = 0.3;
    risk += paymentDelays * 0.08 + supportTickets * 0.05;
    risk += activityTrend < 0 ? Math.abs(activityTrend) * 0.003 : 0;
    risk += lastLoginDays * 0.01;
    const status = risk > 0.6 ? "warning" : risk > 0.8 ? "inactive" : "active";

    return {
      name,
      company,
      email: `${name.replace(/\s/g, "")}@${company.replace(/[^a-zA-Z]/g, "").toLowerCase()}.com`,
      phone: `010-${String(1000 + i).slice(-4)}-${String(10000 + i * 137).slice(-4)}`,
      plan,
      monthly_revenue: monthlyRevenue,
      contract_months: contractMonths,
      login_frequency: loginFreq,
      support_tickets: supportTickets,
      payment_delays: paymentDelays,
      activity_trend: activityTrend,
      last_login_days: lastLoginDays,
      status: statuses[Math.floor(Math.random() * statuses.length)],
    };
  });
}
