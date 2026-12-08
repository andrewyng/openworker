import { spawn, ChildProcess } from "child_process";
import * as path from "path";
import * as http from "http";

const SERVER_PORT = 18756;
const SERVER_URL = `http://127.0.0.1:${SERVER_PORT}`;

interface CustomerData {
  id: number;
  contract_months: number;
  login_frequency: number;
  support_tickets: number;
  payment_delays: number;
  activity_trend: number;
  last_login_days: number;
}

interface PredictionResult {
  churn_probability: number;
  risk_level: string;
  risk_score: number;
  key_factors: string[];
}

export class PythonServer {
  private process: ChildProcess | null = null;
  private pythonDir: string;

  constructor(pythonDir: string) {
    this.pythonDir = pythonDir;
  }

  async start(): Promise<void> {
    const scriptPath = path.join(this.pythonDir, "server.py");
    const modelScriptPath = path.join(this.pythonDir, "train_model.py");

    // 먼저 모델 학습 (없을 경우)
    try {
      const trainProc = spawn("python", [modelScriptPath], {
        cwd: this.pythonDir,
        stdio: "pipe",
      });
      await new Promise<void>((resolve) => {
        trainProc.on("close", () => resolve());
      });
    } catch {
      // 모델 학습 실패 시 무시하고 진행
    }

    // FastAPI 서버 시작
    this.process = spawn("python", [scriptPath, "--port", String(SERVER_PORT)], {
      cwd: this.pythonDir,
      stdio: "pipe",
    });

    this.process.stdout?.on("data", (data) => {
      console.log(`[Python] ${data}`);
    });
    this.process.stderr?.on("data", (data) => {
      console.error(`[Python Error] ${data}`);
    });

    // 서버 준비 대기
    await this.waitForServer(15000);
    console.log("[Python] 서버가 준비되었습니다.");
  }

  private waitForServer(timeoutMs: number): Promise<void> {
    const start = Date.now();
    return new Promise((resolve, reject) => {
      const check = () => {
        const req = http.get(`${SERVER_URL}/health`, (res) => {
          if (res.statusCode === 200) {
            resolve();
          } else if (Date.now() - start > timeoutMs) {
            reject(new Error("Python 서버 시작 시간 초과"));
          } else {
            setTimeout(check, 500);
          }
        });
        req.on("error", () => {
          if (Date.now() - start > timeoutMs) {
            reject(new Error("Python 서버 연결 실패"));
          } else {
            setTimeout(check, 500);
          }
        });
      };
      check();
    });
  }

  async predict(customer: CustomerData): Promise<PredictionResult | null> {
    try {
      const response = await fetch(`${SERVER_URL}/predict`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contract_months: customer.contract_months,
          login_frequency: customer.login_frequency,
          support_tickets: customer.support_tickets,
          payment_delays: customer.payment_delays,
          activity_trend: customer.activity_trend,
          last_login_days: customer.last_login_days,
        }),
      });
      if (!response.ok) return null;
      return (await response.json()) as PredictionResult;
    } catch {
      return null;
    }
  }

  stop(): void {
    if (this.process) {
      this.process.kill();
      this.process = null;
    }
  }
}
