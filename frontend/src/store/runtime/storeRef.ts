import type { StoreApi } from 'zustand';
import type { WorkbenchState } from '../types';

type WorkbenchStore = StoreApi<WorkbenchState>;
let workbenchStore: WorkbenchStore;

export function bindWorkbenchStore(store: WorkbenchStore): void {
  workbenchStore = store;
}

export function getWorkbenchStore(): WorkbenchStore {
  return workbenchStore;
}
