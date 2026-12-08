import { contextBridge, ipcRenderer } from "electron";

const api = {
  customers: {
    getAll: () => ipcRenderer.invoke("customers:getAll"),
    getById: (id: number) => ipcRenderer.invoke("customers:getById", id),
    updateMemo: (id: number, memo: string) =>
      ipcRenderer.invoke("customers:updateMemo", id, memo),
  },
  interactions: {
    getByCustomer: (customerId: number) =>
      ipcRenderer.invoke("interactions:getByCustomer", customerId),
    add: (customerId: number, type: string, content: string) =>
      ipcRenderer.invoke("interactions:add", customerId, type, content),
  },
  predict: {
    churn: (customerId: number) => ipcRenderer.invoke("predict:churn", customerId),
    all: () => ipcRenderer.invoke("predict:all"),
  },
  stats: {
    dashboard: () => ipcRenderer.invoke("stats:dashboard"),
  },
};

contextBridge.exposeInMainWorld("api", api);

export type ChurnAPI = typeof api;
