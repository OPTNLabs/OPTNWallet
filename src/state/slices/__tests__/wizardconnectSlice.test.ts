import { describe, expect, it, vi } from 'vitest';
import { configureStore } from '@reduxjs/toolkit';
import type {
  PendingSignRequest,
  RelayConnectionState,
  WalletConnectionManager,
} from '@wizardconnect/wallet';
import type { AppDispatch } from '../../store';
import { initialState } from '../../../redux/wizardconnect/types';
import reducer, {
  initializeWizardConnect,
  registerWizardListeners,
  rejectWizardSignRequest,
} from '../wizardconnectSlice';

vi.mock('../../../apis/WalletManager/WalletManager', () => ({
  default: () => ({
    getWalletMetadata: async () => ({ walletType: 'software' }),
  }),
}));

vi.mock('../../../services/wizardconnect/OptnWizardWalletAdapter', () => ({
  OptnWizardWalletAdapter: class {
    static async create(walletId: number) {
      if (walletId === 2) throw new Error('cannot decrypt wallet');
      return new this();
    }
  },
}));

function connection(status: RelayConnectionState['status']['status']) {
  return {
    id: 'connection-1',
    uri: 'wiz://?p=test&s=test',
    status: { status },
    label: 'Test dApp',
    dappName: 'Test dApp',
    dappIcon: null,
    connectedAt: 0,
  } as RelayConnectionState;
}

const pending = {
  connectionId: 'connection-1',
  request: { sequence: 7, time: 1 },
} as unknown as PendingSignRequest;

function fakeManager(connections: Record<string, RelayConnectionState>) {
  let current = connections;
  const handlers = new Map<string, (...args: unknown[]) => void>();
  const manager = {
    on: (event: string, handler: (...args: unknown[]) => void) => {
      handlers.set(event, handler);
    },
    off: (event: string, handler: (...args: unknown[]) => void) => {
      if (handlers.get(event) === handler) handlers.delete(event);
    },
    getConnections: () => current,
  } as unknown as WalletConnectionManager;
  return {
    manager,
    setConnections(next: Record<string, RelayConnectionState>) {
      current = next;
    },
    emit(event: string, ...args: unknown[]) {
      handlers.get(event)?.(...args);
    },
  };
}

function reduce(actions: Array<{ payload?: unknown; type: string }>) {
  return actions.reduce((state, action) => reducer(state, action as never), {
    ...initialState,
    pendingSignRequest: pending,
  });
}

describe('WizardConnect pending approval lifecycle', () => {
  it('keeps a pending approval through a temporary relay disconnect', () => {
    const fake = fakeManager({ 'connection-1': connection('connected') });
    const dispatch = vi.fn() as unknown as AppDispatch;
    registerWizardListeners(fake.manager, dispatch);

    fake.setConnections({ 'connection-1': connection('disconnected') });
    fake.emit('connectionStatusChanged');
    fake.setConnections({ 'connection-1': connection('reconnecting') });
    fake.emit('connectionStatusChanged');

    const actions = dispatch.mock.calls.map(([action]) => action);
    expect(actions.map((action) => action.type)).not.toContain(
      'wizardconnect/clearPendingSignRequestForConnection'
    );
    expect(reduce(actions).pendingSignRequest).toEqual(pending);
  });

  it('detaches a retired manager so its events cannot clear a newer approval', () => {
    const retired = fakeManager({});
    const dispatch = vi.fn() as unknown as AppDispatch;
    const detach = registerWizardListeners(retired.manager, dispatch);

    detach();
    retired.emit('connectionsChanged');
    retired.emit('connectionStatusChanged');
    retired.emit('pendingSignRequest', pending);

    expect(dispatch).not.toHaveBeenCalled();
  });

  it('leaves no manager when a wallet switch fails to build its adapter', async () => {
    const dispatch = vi.fn() as unknown as AppDispatch;
    const first = await initializeWizardConnect(1, dispatch);
    expect(first.manager).not.toBeNull();

    dispatch.mockClear();
    await expect(initializeWizardConnect(2, dispatch)).rejects.toThrow(
      'cannot decrypt wallet'
    );
    expect(dispatch.mock.calls.map(([action]) => action.type)).toContain(
      'wizardconnect/clearWizardManager'
    );

    const retry = await initializeWizardConnect(1, dispatch);
    expect(retry.manager).not.toBeNull();
    expect(retry.manager).not.toBe(first.manager);
  });

  it('closes a rejected approval without waiting for relay delivery', async () => {
    const fake = fakeManager({ 'connection-1': connection('connected') });
    const sendSignError = vi.fn(() => new Promise<void>(() => {}));
    (
      fake.manager as unknown as { sendSignError: typeof sendSignError }
    ).sendSignError = sendSignError;
    const store = configureStore({
      reducer: { wizardconnect: reducer },
      preloadedState: {
        wizardconnect: {
          ...initialState,
          manager: fake.manager,
          pendingSignRequest: pending,
        },
      },
    });

    const resultPromise = store.dispatch(rejectWizardSignRequest());
    expect(store.getState().wizardconnect.pendingSignRequest).toBeNull();

    const result = await resultPromise;
    expect(result.type).toBe('wizardconnect/rejectSignRequest/fulfilled');
    expect(sendSignError).toHaveBeenCalledWith(
      'connection-1',
      7,
      'User rejected transaction signing'
    );
    expect(store.getState().wizardconnect.pendingSignRequest).toBeNull();
  });

  it('clears a pending approval once the connection is removed', () => {
    const fake = fakeManager({ 'connection-1': connection('connected') });
    const dispatch = vi.fn() as unknown as AppDispatch;
    registerWizardListeners(fake.manager, dispatch);

    fake.emit('connectionsChanged');
    const present = dispatch.mock.calls.map(([action]) => action);
    expect(reduce(present).pendingSignRequest).toEqual(pending);

    dispatch.mockClear();
    fake.setConnections({});
    fake.emit('connectionsChanged');
    const removed = dispatch.mock.calls.map(([action]) => action);
    expect(removed.map((action) => action.type)).toContain(
      'wizardconnect/clearPendingSignRequestForMissingConnections'
    );
    expect(reduce(removed).pendingSignRequest).toBeNull();
  });
});
