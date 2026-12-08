import { app, BrowserWindow, ipcMain } from "electron";
import * as path from "path";
import { DatabaseService } from "./database";
import { PythonServer } from "./python-server";

let mainWindow: BrowserWindow | null = null;
let db: DatabaseService | null = null;
let pythonServer: PythonServer | null = null;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1024,
    minHeight: 700,
    title: "이탈 예상 고객 관리 플랫폼",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  // 개발 모드: Vite 개발 서버, 프로덕션: 빌드된 파일
  const isDev = process.env.NODE_ENV === "development";
  if (isDev) {
    mainWindow.loadURL("http://localhost:5173");
    mainWindow.webContents.openDevTools();
  } else {
    mainWindow.loadFile(path.join(__dirname, "../dist/index.html"));
  }

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

app.whenReady().then(async () => {
  // 데이터베이스 초기화
  const dbPath = path.join(app.getPath("userData"), "churn-manager.db");
  db = new DatabaseService(dbPath);
  await db.init();

  // Python 서버 시작 (개발 모드에서만)
  const pythonDir = path.join(__dirname, "..", "python");
  pythonServer = new PythonServer(pythonDir);
  if (isDev()) {
    await pythonServer.start();
  }

  registerIpcHandlers();
  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

function isDev(): boolean {
  return process.env.NODE_ENV === "development";
}

function registerIpcHandlers() {
  // 고객 목록 조회
  ipcMain.handle("customers:getAll", async () => {
    return db?.getAllCustomers() ?? [];
  });

  // 단일 고객 조회
  ipcMain.handle("customers:getById", async (_e, id: number) => {
    return db?.getCustomerById(id) ?? null;
  });

  // 고객 메모 업데이트
  ipcMain.handle("customers:updateMemo", async (_e, id: number, memo: string) => {
    return db?.updateCustomerMemo(id, memo);
  });

  // 상담 이력 조회
  ipcMain.handle("interactions:getByCustomer", async (_e, customerId: number) => {
    return db?.getInteractionsByCustomer(customerId) ?? [];
  });

  // 상담 이력 추가
  ipcMain.handle("interactions:add", async (_e, customerId: number, type: string, content: string) => {
    return db?.addInteraction(customerId, type, content);
  });

  // 이탈 예측 (Python 서버 호출)
  ipcMain.handle("predict:churn", async (_e, customerId: number) => {
    const customer = db?.getCustomerById(customerId);
    if (!customer) return null;
    return pythonServer?.predict(customer) ?? null;
  });

  // 전체 고객 이탈 예측
  ipcMain.handle("predict:all", async () => {
    const customers = db?.getAllCustomers() ?? [];
    const predictions: any[] = [];
    for (const c of customers) {
      const pred = pythonServer ? await pythonServer.predict(c) : null;
      if (pred) predictions.push({ customerId: c.id, ...pred });
    }
    return predictions;
  });

  // 대시보드 통계
  ipcMain.handle("stats:dashboard", async () => {
    return db?.getDashboardStats() ?? null;
  });
}

app.on("window-all-closed", () => {
  pythonServer?.stop();
  db?.close();
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", () => {
  pythonServer?.stop();
  db?.close();
});
